"""Modelos, validación temporal y búsqueda de hiperparámetros en paralelo (Optuna).

Lo escribe el notebook del modelo de riesgo; los procesos de la búsqueda lo importan.
Cada proceso usa un solo hilo, así que la búsqueda corre tantas pruebas a la vez como núcleos haya.
"""
import os
import math
import time
import warnings
import multiprocessing as mp
from pathlib import Path

import numpy as np
import pandas as pd
import sklearn
from sklearn.pipeline import Pipeline
from sklearn.impute import SimpleImputer
from sklearn.preprocessing import StandardScaler
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import average_precision_score

warnings.filterwarnings("ignore")

try:
    from lightgbm import LGBMClassifier
    LGBM_OK = True
except ImportError:
    LGBM_OK = False
try:
    from xgboost import XGBClassifier
    XGB_OK = True
except ImportError:
    XGB_OK = False
try:
    from catboost import CatBoostClassifier
    CAT_OK = True
except ImportError:
    CAT_OK = False
try:
    import torch
    import torch.nn as nn
    import torch.nn.functional as F
    TORCH_OK = True
except ImportError:
    TORCH_OK = False

PCT_ALERTA = 0.20
_SKLEARN_NUEVO = tuple(int(x) for x in sklearn.__version__.split(".")[:2]) >= (1, 8)


# ----------------------------------------------------------------- métricas y folds
def recall_top(y, p, pct=PCT_ALERTA):
    y, p = np.asarray(y), np.asarray(p)
    n = int(np.ceil(pct * len(y)))
    top = np.argsort(-p, kind="stable")[:n]
    return y[top].sum() / max(y.sum(), 1)


def folds_busqueda(cortes, gap_dias=21):
    """Para validar el corte v se entrena solo con cortes c <= v - gap: los que ya tenían su etiqueta
    conocida en v (horizonte de 14 días + 7 de umbral), igual que en la predicción final."""
    cortes = list(cortes)
    folds = []
    for v in cortes:
        tr = [c for c in cortes if c <= v - pd.Timedelta(days=gap_dias)]
        if tr:
            folds.append((tr, v))
    return folds


# ----------------------------------------------------------------- redes (PyTorch)
if TORCH_OK:
    class CapaKANBSpline(nn.Module):
        """Capa KAN: cada arista entrada→salida es una curva B-spline más una rama base SiLU."""
        def __init__(self, n_in, n_out, grilla=5, orden=3):
            super().__init__()
            h = 2.0 / grilla
            nodos = torch.arange(-orden, grilla + orden + 1, dtype=torch.float32) * h - 1.0
            self.register_buffer("nodos", nodos)
            self.register_buffer("mascara", torch.ones(n_out, n_in))    # poda: 0 apaga la arista
            self.orden = orden
            self.base = nn.Linear(n_in, n_out)
            self.coef = nn.Parameter(torch.randn(n_out, n_in, grilla + orden) * 0.1)

        def _mapear(self, z):
            return torch.clamp(z / 3.0, -1.0, 1.0)          # z estandarizada -> [-1, 1]

        def bases(self, x):
            g, x = self.nodos, x.unsqueeze(-1)
            B = ((x >= g[:-1]) & (x < g[1:])).to(x.dtype)
            for p in range(1, self.orden + 1):
                B = ((x - g[:-(p + 1)]) / (g[p:-1] - g[:-(p + 1)]) * B[..., :-1]
                     + (g[p + 1:] - x) / (g[p + 1:] - g[1:-p]) * B[..., 1:])
            return B

        def forward(self, z):
            x = self._mapear(z)
            base = F.linear(F.silu(x), self.base.weight * self.mascara, self.base.bias)
            return base + torch.einsum("bik,oik->bo", self.bases(x), self.coef * self.mascara.unsqueeze(-1))

        def phi(self, z_i, i, o=0):
            """Curva aprendida en la arista i -> o, evaluada en z_i (sin sesgo)."""
            x = self._mapear(z_i)
            B = self.bases(x.view(-1, 1))[:, 0, :]
            return self.mascara[o, i] * (self.base.weight[o, i] * F.silu(x) + B @ self.coef[o, i])

        def suavidad(self):
            d2 = self.coef[..., 2:] - 2 * self.coef[..., 1:-1] + self.coef[..., :-2]
            return (d2 ** 2).mean()

        def l1(self):
            return self.coef.abs().mean() + self.base.weight.abs().mean()

    class CapaKANChebyshev(nn.Module):
        """Capa KAN: cada arista es una suma de polinomios de Chebyshev sobre tanh(z)."""
        def __init__(self, n_in, n_out, grado=4):
            super().__init__()
            self.grado = grado
            self.coef = nn.Parameter(torch.randn(n_in, n_out, grado + 1) / math.sqrt(n_in * (grado + 1)))
            self.sesgo = nn.Parameter(torch.zeros(n_out))
            self.register_buffer("mascara", torch.ones(n_out, n_in))

        def bases(self, z):
            x = torch.tanh(z)
            T = [torch.ones_like(x), x]
            for _ in range(2, self.grado + 1):
                T.append(2 * x * T[-1] - T[-2])
            return torch.stack(T[: self.grado + 1], dim=-1)

        def forward(self, z):
            return torch.einsum("bid,iod->bo", self.bases(z), self.coef * self.mascara.t().unsqueeze(-1)) + self.sesgo

        def phi(self, z_i, i, o=0):
            return self.mascara[o, i] * (self.bases(z_i.view(-1, 1))[:, 0, :] @ self.coef[i, o])

        def suavidad(self):
            k = torch.arange(self.grado + 1, dtype=torch.float32)
            return ((k ** 2) * self.coef ** 2).mean()        # castiga los polinomios de grado alto

        def l1(self):
            return self.coef.abs().mean()

    def capa_kan(base, n_in, n_out, grilla=5, orden=3, grado=4):
        if base == "bspline":
            return CapaKANBSpline(n_in, n_out, grilla=grilla, orden=orden)
        return CapaKANChebyshev(n_in, n_out, grado=grado)

    _CERO = torch.tensor(0.0)

    class KANAditiva(nn.Module):
        """Una curva por variable; el logit es la suma de las curvas (explicable)."""
        def __init__(self, n_in, base="bspline", grilla=5, orden=3, grado=4):
            super().__init__()
            self.kan = capa_kan(base, n_in, 1, grilla, orden, grado)

        def forward(self, z):
            return self.kan(z).squeeze(-1)

        def penal(self):
            return self.kan.suavidad(), self.kan.l1()

    class KAN2Capas(nn.Module):
        """KAN [n, h, 1]: la primera capa combina variables; con poda muestra qué aristas importan."""
        def __init__(self, n_in, ocultas=4, base="bspline", grilla=5, orden=3, grado=4):
            super().__init__()
            self.c1 = capa_kan(base, n_in, ocultas, grilla, orden, grado)
            self.norm = nn.BatchNorm1d(ocultas, affine=False)
            self.c2 = capa_kan(base, ocultas, 1, grilla, orden, grado)

        def oculta(self, z):
            return self.norm(self.c1(z))

        def forward(self, z):
            return self.c2(self.oculta(z)).squeeze(-1)

        def penal(self):
            return self.c1.suavidad() + self.c2.suavidad(), self.c1.l1() + self.c2.l1()

    class MLP(nn.Module):
        """MLP simple (cabeza lineal) o MLP con cabeza KAN (la última capa es una capa KAN)."""
        def __init__(self, n_in, ocultas=(32, 16), activacion="silu", dropout=0.1,
                     cabeza="lineal", base="bspline", grilla=5, orden=3, grado=4):
            super().__init__()
            act = nn.SiLU if activacion == "silu" else nn.ReLU
            capas, d = [], n_in
            for h in ocultas:
                capas += [nn.Linear(d, h), act(), nn.Dropout(dropout)]
                d = h
            if cabeza == "kan":
                self.cuerpo = nn.Sequential(*capas, nn.LayerNorm(d))
                self.cabeza = capa_kan(base, d, 1, grilla, orden, grado)
            else:
                self.cuerpo = nn.Sequential(*capas)
                self.cabeza = nn.Linear(d, 1)

        def forward(self, z):
            return self.cabeza(self.cuerpo(z)).squeeze(-1)

        def penal(self):
            if isinstance(self.cabeza, nn.Linear):
                return _CERO, _CERO
            return self.cabeza.suavidad(), self.cabeza.l1()

    def construir_red(arquitectura, n_in, p):
        if arquitectura == "kan_aditiva":
            return KANAditiva(n_in, **p)
        if arquitectura == "kan_2capas":
            return KAN2Capas(n_in, **p)
        return MLP(n_in, **p)

    class ClasificadorTorch:
        """fit / predict_proba como sklearn. Con n_semillas > 1 promedia el logit de varias redes."""
        def __init__(self, arquitectura, params_red=None, n_semillas=1, epocas=800, lr=0.01, l2=1e-4,
                     lam_suave=0.0, lam_l1=0.0, paciencia=80, semilla=42):
            self.arquitectura, self.params_red = arquitectura, dict(params_red or {})
            self.n_semillas, self.epocas, self.lr, self.l2 = n_semillas, epocas, lr, l2
            self.lam_suave, self.lam_l1, self.paciencia, self.semilla = lam_suave, lam_l1, paciencia, semilla

        def _z(self, X, ajustar=False):
            if ajustar:
                self.imp = SimpleImputer(strategy="median").fit(X)
                self.esc = StandardScaler().fit(self.imp.transform(X))
            Z = np.clip(self.esc.transform(self.imp.transform(X)), -5, 5)
            return torch.tensor(Z, dtype=torch.float32)

        def _entrenar_una(self, Z, y, semilla):
            torch.manual_seed(semilla)
            rng = np.random.default_rng(semilla)
            idx = rng.permutation(len(Z))
            n_va = max(int(0.2 * len(Z)), 1)
            va, tr = idx[:n_va], idx[n_va:]
            red = construir_red(self.arquitectura, Z.shape[1], self.params_red)
            opt = torch.optim.Adam(red.parameters(), lr=self.lr, weight_decay=self.l2)
            perdida = nn.BCEWithLogitsLoss()
            mejor, estado, sin_mejora = np.inf, None, 0
            for _ in range(self.epocas):
                red.train(); opt.zero_grad()
                suave, l1 = red.penal()
                (perdida(red(Z[tr]), y[tr]) + self.lam_suave * suave + self.lam_l1 * l1).backward()
                opt.step()
                red.eval()
                with torch.no_grad():
                    lv = perdida(red(Z[va]), y[va]).item()
                if lv < mejor - 1e-4:
                    mejor, sin_mejora = lv, 0
                    estado = {k: v.clone() for k, v in red.state_dict().items()}
                else:
                    sin_mejora += 1
                    if sin_mejora >= self.paciencia:
                        break
            if estado is not None:
                red.load_state_dict(estado)
            red.eval()
            return red

        def fit(self, X, y):
            hilos = torch.get_num_threads()
            torch.set_num_threads(1)              # un hilo: mismo resultado en cualquier máquina
            try:
                self.columnas = list(X.columns)
                Z = self._z(X, ajustar=True)
                yt = torch.tensor(np.asarray(y), dtype=torch.float32)
                self.redes = [self._entrenar_una(Z, yt, self.semilla + 1000 * k) for k in range(self.n_semillas)]
            finally:
                torch.set_num_threads(hilos)
            return self

        def logit(self, X):
            Z = self._z(X)
            with torch.no_grad():
                return torch.stack([r(Z) for r in self.redes]).mean(0).numpy()

        def predict_proba(self, X):
            p = 1.0 / (1.0 + np.exp(-self.logit(X)))
            return np.column_stack([1 - p, p])

        # ---- explicabilidad ----
        def curva(self, i, z):
            """Curva φ_i promedio de las redes (solo KAN aditiva), en la escala estandarizada z."""
            with torch.no_grad():
                return torch.stack([r.kan.phi(z, i) for r in self.redes]).mean(0).numpy()

        def contribuciones(self, X):
            """KAN aditiva: la contribución de cada variable es su curva evaluada en el valor (exacta)."""
            if self.arquitectura != "kan_aditiva":
                return None
            Z = self._z(X)
            C = np.column_stack([self.curva(i, Z[:, i]) for i in range(Z.shape[1])])
            return pd.DataFrame(C, index=X.index, columns=self.columnas)

        def importancia_aristas(self, X):
            """KAN 2 capas: desviación de cada curva sobre los datos (promedio de las redes)."""
            if self.arquitectura != "kan_2capas":
                return None
            Z = self._z(X)
            h = self.params_red.get("ocultas", 4)
            A1, A2 = np.zeros((len(self.columnas), h)), np.zeros(h)
            with torch.no_grad():
                for r in self.redes:
                    H = r.oculta(Z)
                    for i in range(len(self.columnas)):
                        for j in range(h):
                            A1[i, j] += r.c1.phi(Z[:, i], i, j).std().item() / len(self.redes)
                    for j in range(h):
                        A2[j] += r.c2.phi(H[:, j], j, 0).std().item() / len(self.redes)
            return pd.DataFrame(A1, index=self.columnas, columns=[f"n{j}" for j in range(h)]), pd.Series(A2, index=[f"n{j}" for j in range(h)])

        def podar(self, X, umbral=0.05):
            """Apaga las aristas con importancia < umbral × máxima de su capa. Devuelve las que quedan."""
            A1, A2 = self.importancia_aristas(X)
            keep2 = A2 >= umbral * A2.max()
            keep1 = (A1 >= umbral * A1.values.max()) & keep2.values[None, :]
            for r in self.redes:
                r.c1.mascara.copy_(torch.tensor(keep1.values.T, dtype=torch.float32))
                r.c2.mascara.copy_(torch.tensor(keep2.values[None, :], dtype=torch.float32))
            return keep1, keep2


# ----------------------------------------------------------------- catálogo de modelos
NOMBRES_MODELO = {
    "logistica": "Logística",
    "lightgbm": "LightGBM",
    "xgboost": "XGBoost",
    "catboost": "CatBoost",
    "mlp": "MLP simple",
    "mlp_kan": "MLP + cabeza KAN",
    "kan_aditiva_bspline": "KAN aditiva · B-spline",
    "kan_aditiva_chebyshev": "KAN aditiva · Chebyshev",
    "kan_2capas": "KAN 2 capas",
}
# 1 = se lee directo (curva o coeficiente por variable) · 4 = caja negra
EXPLICABILIDAD = {"logistica": 1, "kan_aditiva_bspline": 1, "kan_aditiva_chebyshev": 1, "kan_2capas": 2,
                  "lightgbm": 3, "xgboost": 3, "catboost": 3, "mlp_kan": 4, "mlp": 4}
PESO_TIEMPO = {"logistica": 0.5, "lightgbm": 1.0, "xgboost": 1.0, "catboost": 1.0, "mlp": 1.5,
               "mlp_kan": 1.5, "kan_aditiva_bspline": 1.5, "kan_aditiva_chebyshev": 1.5, "kan_2capas": 2.0}


# La logística y las KAN solo usan sets con control de multicolinealidad (VIF): sus coeficientes y curvas
# se leen variable por variable. Árboles y MLP pueden usar además el set sin VIF.
SOLO_CON_VIF = {"logistica", "kan_aditiva_bspline", "kan_aditiva_chebyshev", "kan_2capas"}


def sets_permitidos(nombre, sets, permitir_sin_vif=True):
    con_vif = [k for k in sets if "vif" in k and "sin_vif" not in k]
    if nombre in SOLO_CON_VIF or not permitir_sin_vif:
        return con_vif or list(sets)
    return list(sets)


def disponibles():
    ok = {"logistica": True, "lightgbm": LGBM_OK, "xgboost": XGB_OK, "catboost": CAT_OK}
    for m in ("mlp", "mlp_kan", "kan_aditiva_bspline", "kan_aditiva_chebyshev", "kan_2capas"):
        ok[m] = TORCH_OK
    return [m for m in NOMBRES_MODELO if ok[m]]


def crear_logit(C=0.5, l1_ratio=0.0):
    if l1_ratio > 0:
        kw = dict(l1_ratio=l1_ratio, solver="saga") if _SKLEARN_NUEVO else dict(penalty="elasticnet", l1_ratio=l1_ratio, solver="saga")
    else:
        kw = {}
    return Pipeline([
        ("imputar", SimpleImputer(strategy="median", add_indicator=True)),
        ("escalar", StandardScaler()),
        ("modelo", LogisticRegression(C=C, max_iter=5000, random_state=0, **kw)),
    ])


def crear_modelo(nombre, params, semilla=42, n_semillas=1):
    """Construye un modelo sin entrenar a partir de los hiperparámetros (sin la clave 'set')."""
    p = {k: v for k, v in params.items() if k != "set"}
    if nombre == "logistica":
        return crear_logit(C=p.get("C", 0.5), l1_ratio=p.get("l1_ratio", 0.0))
    if nombre == "lightgbm":
        return LGBMClassifier(subsample_freq=1, random_state=semilla, n_jobs=1, verbose=-1, **p)
    if nombre == "xgboost":
        return XGBClassifier(tree_method="hist", eval_metric="logloss", random_state=semilla, n_jobs=1, **p)
    if nombre == "catboost":
        return CatBoostClassifier(random_seed=semilla, thread_count=1, verbose=0, allow_writing_files=False, **p)
    comunes = dict(lr=p.pop("lr"), l2=p.pop("l2"), lam_suave=p.pop("lam_suave", 0.0), lam_l1=p.pop("lam_l1", 0.0),
                   n_semillas=n_semillas, semilla=semilla)
    if nombre in ("mlp", "mlp_kan"):
        ancho, n_capas = p.pop("ancho"), p.pop("n_capas")
        ocultas = tuple(max(4, ancho // (2 ** k)) for k in range(n_capas))      # embudo: 64, 32, 16...
        red = dict(ocultas=ocultas, activacion=p.pop("activacion"), dropout=p.pop("dropout"),
                   cabeza="kan" if nombre == "mlp_kan" else "lineal", **p)
        return ClasificadorTorch("mlp", red, **comunes)
    if nombre.startswith("kan_aditiva"):
        base = "bspline" if nombre.endswith("bspline") else "chebyshev"
        return ClasificadorTorch("kan_aditiva", dict(base=base, **p), **comunes)
    if nombre == "kan_2capas":
        return ClasificadorTorch("kan_2capas", p, **comunes)
    raise ValueError(nombre)


def ajustar_modelo(nombre, params, feats, X, y, semilla=42, n_semillas=1):
    return crear_modelo(nombre, params, semilla, n_semillas).fit(X[feats], y)


def espacio(trial, nombre, sets):
    """Espacio de búsqueda de cada modelo. 'set' elige el conjunto de variables."""
    s = trial.suggest_categorical
    f = trial.suggest_float
    i = trial.suggest_int
    p = {"set": s("set", sets)}
    if nombre == "logistica":
        p.update(C=f("C", 1e-3, 10, log=True), l1_ratio=f("l1_ratio", 0.0, 1.0))
    elif nombre == "lightgbm":
        p.update(learning_rate=f("learning_rate", 0.005, 0.2, log=True),
                 n_estimators=i("n_estimators", 100, 1500, step=50),
                 num_leaves=i("num_leaves", 3, 63), max_depth=s("max_depth", [-1, 3, 4, 5, 6, 8]),
                 min_child_samples=i("min_child_samples", 5, 150, log=True),
                 subsample=f("subsample", 0.5, 1.0), colsample_bytree=f("colsample_bytree", 0.3, 1.0),
                 reg_alpha=f("reg_alpha", 1e-3, 10, log=True), reg_lambda=f("reg_lambda", 1e-3, 10, log=True),
                 min_split_gain=f("min_split_gain", 0.0, 1.0))
    elif nombre == "xgboost":
        p.update(learning_rate=f("learning_rate", 0.005, 0.2, log=True),
                 n_estimators=i("n_estimators", 100, 1500, step=50), max_depth=i("max_depth", 2, 8),
                 min_child_weight=f("min_child_weight", 0.5, 50, log=True),
                 subsample=f("subsample", 0.5, 1.0), colsample_bytree=f("colsample_bytree", 0.3, 1.0),
                 gamma=f("gamma", 0.0, 5.0), reg_alpha=f("reg_alpha", 1e-3, 10, log=True),
                 reg_lambda=f("reg_lambda", 1e-3, 10, log=True))
    elif nombre == "catboost":
        p.update(learning_rate=f("learning_rate", 0.01, 0.2, log=True),
                 iterations=i("iterations", 200, 1200, step=100), depth=i("depth", 3, 8),
                 l2_leaf_reg=f("l2_leaf_reg", 1.0, 30.0, log=True), random_strength=f("random_strength", 0.0, 5.0),
                 bagging_temperature=f("bagging_temperature", 0.0, 1.0))
    else:
        p.update(lr=f("lr", 1e-4, 3e-2, log=True), l2=f("l2", 1e-6, 1e-1, log=True))
        if nombre in ("mlp", "mlp_kan"):
            p.update(n_capas=i("n_capas", 1, 3), ancho=i("ancho", 8, 128, log=True),
                     activacion=s("activacion", ["silu", "relu"]), dropout=f("dropout", 0.0, 0.5))
        if nombre in ("mlp_kan", "kan_2capas"):
            p["base"] = s("base", ["bspline", "chebyshev"])
        if nombre == "kan_2capas":
            p.update(ocultas=i("ocultas", 2, 8), lam_l1=f("lam_l1", 1e-5, 1e-1, log=True))
        if nombre != "mlp":
            p["lam_suave"] = f("lam_suave", 1e-6, 1.0, log=True)
            base = p.get("base", "bspline" if nombre.endswith("bspline") else "chebyshev")
            if base == "bspline":
                p.update(grilla=i("grilla", 3, 15), orden=i("orden", 1, 4))
            else:
                p["grado"] = i("grado", 2, 10)
    return p


def evaluar_params(nombre, params, paq, n_semillas=1):
    feats = paq["sets"][params["set"]]
    d = paq["datos"]
    rs, aps = [], []
    for cortes_tr, corte_va in paq["folds"]:
        tr, va = d[d["fecha_corte"].isin(cortes_tr)], d[d["fecha_corte"] == corte_va]
        m = crear_modelo(nombre, params, semilla=paq["semilla"], n_semillas=n_semillas).fit(tr[feats], tr["y"])
        p = m.predict_proba(va[feats])[:, 1]
        rs.append(recall_top(va["y"], p))
        aps.append(average_precision_score(va["y"], p))
    return float(np.mean(rs)), float(np.mean(aps)), rs


def _objetivo(trial, nombre, paq, n_semillas):
    params = espacio(trial, nombre, sets_permitidos(nombre, list(paq["sets"]), paq.get("permitir_sin_vif", True)))
    recall, pr_auc, rs = evaluar_params(nombre, params, paq, n_semillas)
    trial.set_user_attr("recall_top20", recall)
    trial.set_user_attr("pr_auc", pr_auc)
    trial.set_user_attr("recall_por_fold", [round(float(r), 4) for r in rs])
    return recall + 0.1 * pr_auc          # recall manda; la PR-AUC desempata


def _storage(ruta):
    import optuna
    try:
        backend = optuna.storages.journal.JournalFileBackend(str(ruta))
    except AttributeError:
        backend = optuna.storages.JournalFileStorage(str(ruta))
    return optuna.storages.JournalStorage(backend)


def _trabajador(nombre, ruta_paq, ruta_journal, estudio, fin, semilla, n_semillas, n_inicio):
    import optuna
    from threadpoolctl import threadpool_limits
    optuna.logging.set_verbosity(optuna.logging.WARNING)
    if TORCH_OK:
        torch.set_num_threads(1)
    paq = pd.read_pickle(ruta_paq)
    sampler = optuna.samplers.TPESampler(seed=semilla, multivariate=True, group=True,
                                         constant_liar=True, n_startup_trials=n_inicio)
    st = optuna.load_study(study_name=estudio, storage=_storage(ruta_journal), sampler=sampler)
    with threadpool_limits(1):
        # El plazo es común a todos los procesos y ya descuenta el tiempo de arranque
        st.optimize(lambda t: _objetivo(t, nombre, paq, n_semillas), timeout=max(fin - time.time(), 1.0),
                    catch=(Exception,), gc_after_trial=True)


def buscar(nombre, paq, minutos, n_procesos, carpeta, etiqueta, n_semillas=1):
    """Corre una búsqueda Optuna con n_procesos en paralelo durante 'minutos'. Devuelve el estudio."""
    import optuna
    optuna.logging.set_verbosity(optuna.logging.WARNING)
    carpeta = Path(carpeta); carpeta.mkdir(parents=True, exist_ok=True)
    sello = time.strftime("%H%M%S")
    ruta_paq = carpeta / f"{etiqueta}_{nombre}_{sello}.pkl"
    ruta_journal = carpeta / f"{etiqueta}_{nombre}_{sello}.log"
    pd.to_pickle(paq, ruta_paq)
    estudio = f"{etiqueta}_{nombre}"
    optuna.create_study(study_name=estudio, storage=_storage(ruta_journal), direction="maximize")
    for var in ("OMP_NUM_THREADS", "MKL_NUM_THREADS", "OPENBLAS_NUM_THREADS"):
        os.environ[var] = "1"
    ctx = mp.get_context("spawn")
    n_inicio = max(10, n_procesos)
    fin = time.time() + minutos * 60
    procs = [ctx.Process(target=_trabajador,
                         args=(nombre, str(ruta_paq), str(ruta_journal), estudio, fin,
                               paq["semilla"] + k, n_semillas, n_inicio))
             for k in range(n_procesos)]
    for p in procs:
        p.start()
    for p in procs:
        p.join()
    return optuna.load_study(study_name=estudio, storage=_storage(ruta_journal))


def resumen_estudio(st):
    """Mejor prueba completa del estudio: parámetros, recall y PR-AUC de validación."""
    import optuna
    ok = [t for t in st.trials if t.state == optuna.trial.TrialState.COMPLETE]
    if not ok:
        return None
    mejor = max(ok, key=lambda t: t.value)
    por_set = {}
    for k in sorted({t.params.get("set") for t in ok}):
        del_set = [t for t in ok if t.params.get("set") == k]
        b = max(del_set, key=lambda t: t.value)
        por_set[k] = {"params": dict(b.params), "recall_cv": b.user_attrs["recall_top20"],
                      "pr_auc_cv": b.user_attrs["pr_auc"], "recall_por_fold": b.user_attrs["recall_por_fold"],
                      "pruebas": len(del_set)}
    return {"params": dict(mejor.params), "recall_cv": mejor.user_attrs["recall_top20"],
            "pr_auc_cv": mejor.user_attrs["pr_auc"], "recall_por_fold": mejor.user_attrs["recall_por_fold"],
            "pruebas": len(ok), "fallidas": len(st.trials) - len(ok), "por_set": por_set}
