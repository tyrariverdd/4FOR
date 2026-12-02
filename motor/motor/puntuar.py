"""Puntuación semanal con los modelos entrenados en el notebook y el protocolo de cobranza del equipo.

Salida por nivel (contrato y cuota):
- senales_*.parquet: las columnas que el convertidor del backend (perfil notebook) usa para indicadores y evidencias;
- predicciones_*.csv: probabilidad por contrato o por cuota;
- protocolo_*.parquet: caso, acción y responsable del protocolo, más dos indicadores que el convertidor deja vacíos
  (días sin movimiento y variación del día de pago).
Ninguna variable usa datos posteriores a su corte: lo garantizan las funciones del notebook y lo prueba
tests/test_fuga.py cambiando los datos futuros.
"""

from __future__ import annotations

from pathlib import Path

import joblib
import numpy as np
import pandas as pd

from . import funciones_notebook as fn
from . import monitoreo
from . import variables as V

PAGOS_NB = ["antiguedad_cuotas", "atraso_actual", "n_cuotas_abiertas", "atraso_ultima", "atraso_prom_4",
            "pct_atraso_u_hist", "pct_atraso_1_hist", "racha_puntual"]
GPS_NB_CONTRATO = ["km_dia_7", "km_dia_prev", "dias_trab_7", "pct_senal_7", "ratio_km_7_vs_prev"]
GPS_NB_CUOTA = ["gps_dias", "gps_dias_con_senal", "gps_km_dia", "gps_silencio_max_h"]


def cargar_modelos(carpeta: Path) -> dict:
    import sys
    sys.path.insert(0, str(Path(__file__).resolve().parent))  # busqueda_modelos para las redes (KAN, MLP)
    return {n: joblib.load(carpeta / f"modelo_{n}.joblib") for n in ("contrato", "cuota")}


def _probabilidad(m: dict, X: pd.DataFrame) -> np.ndarray:
    return m["modelo"].predict_proba(X[m["variables"]])[:, 1]


def _dias_sin_movimiento(code, desde: pd.Timestamp, hasta: pd.Timestamp) -> int | None:
    """Días con señal y menos de KM_DETENIDO km entre desde y hasta (inclusive)."""
    if not fn.USAR_GPS:
        return None
    d = fn.vd[(fn.vd["code"] == code) & fn.vd["fecha"].between(desde, hasta)]
    if d.empty:
        return None
    return int(((d["horas_senal"] > 0) & (d["km"].fillna(0) < fn.KM_DETENIDO)).sum())


def _protocolo(X: pd.DataFrame, gps=None) -> pd.DataFrame:
    filas = []
    for i in X.index:
        g = gps[i] if gps is not None else None
        caso, accion, responsable = fn.protocolo_cobranza(X.loc[i], g)
        filas.append({"caso": caso, "accion_sugerida": accion, "responsable": responsable})
    return pd.DataFrame(filas, index=X.index)


def puntuar(foto: V.Foto, modelos: dict, ficha: dict, salida: Path, pct_alerta: float) -> dict:
    salida.mkdir(parents=True, exist_ok=True)
    resumen = {}

    # ---------- contrato ----------
    Xc = V.contratos(foto)
    pc = _probabilidad(modelos["contrato"], Xc)
    senales = Xc[["id_contrato"] + PAGOS_NB + [c for c in GPS_NB_CONTRATO if c in Xc]].copy()
    senales["fecha_corte"] = foto.corte_contrato
    senales.to_parquet(salida / "senales_contrato.parquet", index=False)
    pd.DataFrame({"id_contrato": Xc["id_contrato"], "probabilidad": pc.round(6)}).to_csv(salida / "predicciones_contrato.csv", index=False)
    prot = _protocolo(Xc)
    prot.insert(0, "id_contrato", Xc["id_contrato"].to_numpy())
    prot["dias_sin_movimiento"] = [_dias_sin_movimiento(cd, foto.corte_contrato - pd.Timedelta(days=6), foto.corte_contrato) for cd in Xc["code"]]
    prot["variacion_dias_pago"] = Xc["atraso_std_4"].round(2).to_numpy()
    prot.to_parquet(salida / "protocolo_contrato.parquet", index=False)
    resumen["contrato"] = {"filas": int(len(Xc)), "fecha_corte": str(foto.corte_contrato.date()),
                           "deriva": monitoreo.deriva(ficha["contrato"], Xc, pc),
                           "casos_en_alerta": _casos_alerta(prot, pc, pct_alerta)}

    # ---------- cuota ----------
    Xq = V.cuotas(foto)
    pq = _probabilidad(modelos["cuota"], Xq)
    gps = {i: fn.gps_antes_de_vencer(Xq.at[i, "code"], Xq.at[i, "fecha_venc"]) for i in Xq.index}
    senales = Xq[["id_contrato", "n_cuota", "fecha_venc"] + PAGOS_NB].copy()
    for col in GPS_NB_CUOTA:
        senales[col] = [gps[i].get(col, np.nan) if gps[i] else np.nan for i in Xq.index]
    senales["fecha_corte"] = foto.corte_cuota
    senales.to_parquet(salida / "senales_cuota.parquet", index=False)
    pd.DataFrame({"id_contrato": Xq["id_contrato"], "n_cuota": Xq["n_cuota"], "fecha_vencimiento": Xq["fecha_venc"].dt.date,
                  "probabilidad": pq.round(6)}).to_csv(salida / "predicciones_cuota.csv", index=False)
    prot = _protocolo(Xq, gps)
    prot.insert(0, "id_contrato", Xq["id_contrato"].to_numpy())
    prot.insert(1, "n_cuota", Xq["n_cuota"].to_numpy())
    prot["dias_sin_movimiento"] = [
        _dias_sin_movimiento(cd, foto.corte_cuota + pd.Timedelta(days=1), min(fv - pd.Timedelta(days=1), foto.gps_hasta))
        for cd, fv in zip(Xq["code"], Xq["fecha_venc"])]
    prot["variacion_dias_pago"] = Xq["atraso_std_4"].round(2).to_numpy()
    prot.to_parquet(salida / "protocolo_cuota.parquet", index=False)
    resumen["cuota"] = {"filas": int(len(Xq)), "fecha_corte_pagos": str(foto.corte_cuota.date()), "gps_hasta": str(foto.gps_hasta.date()),
                        "deriva": monitoreo.deriva(ficha["cuota"], Xq, pq),
                        "casos_en_alerta": _casos_alerta(prot, pq, pct_alerta)}
    return resumen


def _casos_alerta(prot: pd.DataFrame, p: np.ndarray, pct: float) -> dict:
    n = int(np.ceil(pct * len(p)))
    top = np.argsort(-p, kind="stable")[:n]
    return prot.iloc[top]["caso"].value_counts().to_dict()


def desempeno_pasado(foto: V.Foto, modelos: dict, pct_alerta: float, gap_dias: int = 21) -> dict:
    """Recall y PR-AUC del corte cuya etiqueta ya se conoce (hace gap_dias días), con la foto actual."""
    out = {}
    corte = foto.corte_contrato - pd.Timedelta(days=gap_dias)
    try:
        X = V.contratos(foto, con_etiqueta=True, corte=corte)
        X = X[X["y"].notna()]
        out["contrato"] = {"fecha_corte": str(corte.date()), **monitoreo.desempeno(X["y"], _probabilidad(modelos["contrato"], X), pct_alerta)}
    except ValueError as e:
        out["contrato"] = {"fecha_corte": str(corte.date()), "sin_etiqueta": str(e)}
    corte = foto.corte_cuota - pd.Timedelta(days=gap_dias)
    try:
        X = V.cuotas(foto, con_etiqueta=True, corte=corte)
        out["cuota"] = {"fecha_corte": str(corte.date()), **monitoreo.desempeno(X["y"], _probabilidad(modelos["cuota"], X), pct_alerta)}
    except ValueError as e:
        out["cuota"] = {"fecha_corte": str(corte.date()), "sin_etiqueta": str(e)}
    return out
