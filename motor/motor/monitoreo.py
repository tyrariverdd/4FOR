"""Vigilancia del modelo en producción: deriva de las variables y desempeño cuando llegan las etiquetas.

- Deriva (PSI): cada variable del modelo y la probabilidad, frente a los deciles guardados en la ficha del
  entrenamiento. PSI < 0,1 sin cambio; 0,1 a 0,25 cambio moderado; > 0,25 cambio fuerte (revisar o reentrenar).
- Desempeño: la etiqueta de un corte se conoce 21 días después (14 de horizonte + 7 de umbral). En cada corrida
  se puntúa el corte de hace 21 días con la foto actual (las funciones cortan cada dato en su fecha) y se mide
  el recall en el 20 % de mayor riesgo y el PR-AUC frente a lo que realmente pasó.
"""

from __future__ import annotations

import numpy as np
import pandas as pd
from sklearn.metrics import average_precision_score

UMBRALES_PSI = (0.10, 0.25)


def psi(referencia: dict | list | None, actual: pd.Series) -> float | None:
    """PSI contra deciles de referencia; los faltantes son un tramo más. None si no hay con qué comparar."""
    if referencia is None:
        return None
    deciles = referencia["deciles"] if isinstance(referencia, dict) else referencia
    falt_ref = referencia.get("faltantes", 0.0) if isinstance(referencia, dict) else 0.0
    if deciles is None:
        return None
    x = pd.to_numeric(actual, errors="coerce")
    bordes = np.unique(np.asarray(deciles, dtype=float))
    if len(bordes) < 2:  # variable casi constante: compara la proporción en ese valor
        p_ref = np.array([1 - falt_ref, falt_ref])
        p_act = np.array([(x == bordes[0]).mean(), x.isna().mean()])
        p_act = np.append(p_act, 1 - p_act.sum())
        p_ref = np.append(p_ref, 0.0)
    else:
        cortes = np.concatenate([[-np.inf], bordes[1:-1], [np.inf]])
        # proporción de referencia por tramo: deciles -> 10 % por decil, agrupados si hay empates
        d = np.sort(np.asarray(deciles, dtype=float))
        q = np.linspace(0, 1, len(d))
        cdf_ref = np.array([q[np.searchsorted(d, e, side="right") - 1] for e in bordes[1:-1]])  # P(x <= e) en la referencia
        p_val = np.diff(np.concatenate([[0], cdf_ref, [1]]))
        p_ref = np.append(p_val * (1 - falt_ref), falt_ref)
        cuenta = pd.cut(x.dropna(), cortes, right=True).value_counts(sort=False).to_numpy() / max(len(x), 1)
        p_act = np.append(cuenta, x.isna().mean())
    p_ref = np.clip(p_ref, 1e-4, None)
    p_act = np.clip(p_act, 1e-4, None)
    return round(float(np.sum((p_act - p_ref) * np.log(p_act / p_ref))), 4)


def nivel_psi(v: float | None) -> str:
    if v is None:
        return "sin_referencia"
    return "estable" if v < UMBRALES_PSI[0] else "moderado" if v < UMBRALES_PSI[1] else "fuerte"


def _deriva_contra(ref: dict, variables: list, X: pd.DataFrame, p: np.ndarray) -> dict:
    psi_v = {v: psi(ref["variables"].get(v), X[v]) for v in variables}
    valores = [v for v in psi_v.values() if v is not None]
    return {
        "psi_probabilidad": psi(ref["probabilidad"], pd.Series(p)),
        "psi_variables": psi_v,
        "psi_max": max(valores) if valores else None,
        "variables_con_cambio_fuerte": sorted(k for k, v in psi_v.items() if v is not None and v >= UMBRALES_PSI[1]),
        "variables_con_cambio_moderado": sorted(k for k, v in psi_v.items() if v is not None and UMBRALES_PSI[0] <= v < UMBRALES_PSI[1]),
    }


def deriva(ficha_nivel: dict, X: pd.DataFrame, p: np.ndarray) -> dict:
    """PSI frente al último corte real puntuado (1 nov) y frente a los cortes de entrenamiento.

    La referencia principal es el corte de la predicción: los cortes de entrenamiento empiezan con 1 a 6 semanas
    de historia y el corte de la predicción tiene 9, así que las variables que dependen del largo de la historia
    (tendencia, variabilidad, rachas) ya se ven distintas en los datos reales del 1 nov. Comparar contra el
    entrenamiento marcaría ese cambio todas las semanas."""
    vars_ = ficha_nivel["variables"]
    out = {"frente_entrenamiento": _deriva_contra(ficha_nivel["referencia"], vars_, X, p)}
    if "referencia_prediccion" in ficha_nivel:
        out["frente_corte_real"] = _deriva_contra(ficha_nivel["referencia_prediccion"], vars_, X, p)
    principal = out.get("frente_corte_real", out["frente_entrenamiento"])
    return {"referencia_principal": "frente_corte_real" if "frente_corte_real" in out else "frente_entrenamiento",
            **{k: principal[k] for k in ("psi_probabilidad", "psi_max", "variables_con_cambio_fuerte", "variables_con_cambio_moderado")},
            "detalle": out}


def desempeno(y: pd.Series, p: np.ndarray, pct_alerta: float) -> dict:
    y, p = np.asarray(y, dtype=int), np.asarray(p, dtype=float)
    if len(y) == 0 or y.sum() == 0:
        return {"filas": int(len(y)), "positivos": int(y.sum())}
    n = int(np.ceil(pct_alerta * len(y)))
    top = np.argsort(-p, kind="stable")[:n]
    return {
        "filas": int(len(y)), "positivos": int(y.sum()), "tasa": round(float(y.mean()), 4),
        "recall_top20": round(float(y[top].sum() / y.sum()), 4),
        "precision_top20": round(float(y[top].mean()), 4),
        "recall_maximo_posible": round(float(min(1.0, n / y.sum())), 4),
        "pr_auc": round(float(average_precision_score(y, p)), 4),
    }
