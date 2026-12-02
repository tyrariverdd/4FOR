"""Estadísticas agregadas de los datos reales para calibrar el generador sintético.

Corre solo donde están los datos reales (nunca en la nube). Escribe artefactos/calibracion.json, que contiene
únicamente cuantiles, proporciones y correlaciones de la población: ninguna fila, código ni fecha de un cliente.
Cada cuantil se calcula sobre cientos de contratos o miles de cuotas.

Uso: python -m motor calibrar --cuotas RUTA.xlsx --gps RUTA/gps_diario.parquet --fecha-datos 2026-11-01
"""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pandas as pd
from scipy.stats import norm, spearmanr

from . import funciones_notebook as fn

Q101 = np.linspace(0, 1, 101)
MIN_GRUPO = 30  # ningún cuantil se calcula con menos de 30 contratos o cuotas
ABIERTA = 999.0  # código de cuota que no se completa dentro de la ventana observada


def _cuantiles(x, q=Q101) -> list:
    x = pd.Series(x, dtype=float).dropna()
    if len(x) < MIN_GRUPO:
        raise ValueError("Grupo demasiado pequeño para publicar cuantiles")
    # Los extremos se recortan al 1 % y 99 %: el mínimo y el máximo serían el valor de una sola persona
    return [round(float(v), 4) for v in np.quantile(x, np.clip(q, 0.01, 0.99))]


def _rho_pearson(x, y) -> float:
    """Spearman convertido a la correlación de la cópula gaussiana."""
    ok = pd.notna(x) & pd.notna(y)
    if ok.sum() < MIN_GRUPO:
        return 0.0
    r = spearmanr(np.asarray(x)[ok], np.asarray(y)[ok]).statistic
    return round(float(2 * np.sin(np.pi * r / 6)), 4)


def _puntaje_normal(x: pd.Series) -> pd.Series:
    """Rango medio -> cuantil normal (empates con el mismo puntaje)."""
    r = x.rank(method="average", pct=True) - 0.5 / x.notna().sum()
    return pd.Series(norm.ppf(r.clip(1e-4, 1 - 1e-4)), index=x.index)


def calibrar(ruta_cuotas: Path, ruta_gps: Path, fecha_datos: pd.Timestamp) -> dict:
    c = fn.preparar_cuotas(fn.cargar_cuotas(ruta_cuotas)) if str(ruta_cuotas).endswith(".xlsx") \
        else fn.preparar_cuotas(pd.read_parquet(ruta_cuotas))
    fn.INICIO_GPS, fn.GPS_E2_FIN = pd.Timestamp("2000-01-01"), pd.Timestamp("2100-01-01")
    vd = fn.cargar_vehiculo_dia(ruta_gps)

    # ---------- Pagos ----------
    primera = c.groupby("id_contrato")["fecha_venc"].transform("min")
    c["semana"] = ((c["fecha_venc"] - primera).dt.days // 7).astype(int)
    resuelta = c["fecha_venc"] <= fecha_datos - pd.Timedelta(days=21)        # 21 días para ver el desenlace
    refin = c["comentario"].eq("Refinanciada")
    r = c[resuelta & ~refin].copy()
    completa = r["fecha_completa"].notna() & (r["fecha_completa"] <= fecha_datos)
    r["atraso"] = np.where(completa, (r["fecha_completa"] - r["fecha_venc"]).dt.days, ABIERTA)
    r["z"] = _puntaje_normal(r["atraso"])
    r["parcial"] = r["n_pagos"] >= 2
    r["brecha"] = (r["fecha_completa"] - r["fecha_primer_pago"]).dt.days
    abiertas = r[r["atraso"] == ABIERTA]

    # Dependencia: parte del contrato (persistente) y autocorrelación semana a semana dentro del contrato
    media_z = r.groupby("id_contrato")["z"].transform("mean")
    icc = float(r.groupby("id_contrato")["z"].mean().var() / r["z"].var())
    r["dev"] = r["z"] - media_z
    r = r.sort_values(["id_contrato", "fecha_venc"])
    r["dev_ant"] = r.groupby("id_contrato")["dev"].shift(1)
    ar1 = float(r[["dev", "dev_ant"]].dropna().corr().iloc[0, 1])

    # Atraso -> pagos parciales y días entre el primer pago y el cierre
    tramos = [-np.inf, 0, 3, 7, 14, ABIERTA - 1, np.inf]
    r["tramo"] = pd.cut(r["atraso"], tramos, labels=False)
    p_parcial = r.groupby("tramo")["parcial"].mean().reindex(range(len(tramos) - 1)).fillna(0).round(4).tolist()
    brecha = r.loc[r["parcial"] & completa.reindex(r.index), "brecha"]

    # ---------- GPS ----------
    vd = vd[vd["fecha"] <= fecha_datos].copy()
    vd["completo"] = vd["horas_senal"] >= fn.MIN_HORAS_SENAL_DIA
    vd["sin_senal"] = vd["horas_senal"] <= 0
    vd["parcial"] = ~vd["completo"] & ~vd["sin_senal"]
    comp = vd[vd["completo"]].copy()
    comp["trab"] = comp["km"] >= fn.UMBRAL_DIA_TRABAJADO_KM
    trab = comp[comp["trab"]].copy()
    por_u = pd.DataFrame({
        "km_medio": trab.groupby("code")["km"].mean(),
        "pct_no_trab": 1 - comp.groupby("code")["trab"].mean(),
        "pct_sin_senal": vd.groupby("code")["sin_senal"].mean(),
        "pct_parcial": vd.groupby("code")["parcial"].mean(),
        "vel": trab.groupby("code")["vel_media_mov"].median(),
        "noche": trab.groupby("code")["km_noche"].sum() / trab.groupby("code")["km"].sum(),
        "viajes_km": trab.groupby("code")["n_viajes"].sum() / trab.groupby("code")["km"].sum(),
        "excesos_km": trab.groupby("code")["n_excesos"].sum() / trab.groupby("code")["km"].sum(),
        "bruscos_km": trab.groupby("code")["n_bruscos"].sum() / trab.groupby("code")["km"].sum(),
        "descon_dia": vd.groupby("code")["n_desconexion"].mean(),
        "pct_dias_silencio": (comp_sil := vd[vd["completo"]]).assign(s=lambda d: d["horas_senal"] < 24)
                             .groupby("code")["s"].mean(),
    })
    trab["dow"] = trab["fecha"].dt.dayofweek
    trab["rel"] = trab["km"] / trab["code"].map(por_u["km_medio"])
    dow = trab.groupby("dow")["rel"].mean()
    dow = (dow / dow.mean()).round(4).tolist()
    trab["sem"] = trab["fecha"].dt.to_period("W-SUN")
    sem = trab.groupby(["code", "sem"])["rel"].mean().rename("f").reset_index()
    sem["lf"] = np.log(sem["f"])
    sem = sem.sort_values(["code", "sem"])
    sem["lf_ant"] = sem.groupby("code")["lf"].shift(1)
    sd_semana = float(sem["lf"].std())
    ar_semana = float(sem[["lf", "lf_ant"]].dropna().corr().iloc[0, 1])
    trab = trab.merge(sem[["code", "sem", "f"]], on=["code", "sem"])
    lr = np.log(trab["rel"] / trab["f"] / trab["dow"].map(dict(enumerate(dow)))).replace([np.inf, -np.inf], np.nan)
    sd_dia = float((lr.quantile(0.75) - lr.quantile(0.25)) / 1.349)   # robusta a días atípicos
    iqr = lambda x: (x.quantile(0.75) - x.quantile(0.25)) / 1.349
    por_u["sd_dia"] = lr.groupby(trab["code"]).apply(iqr)
    # Viajes y horas en movimiento: nivel propio de la unidad y elasticidad a los km del día (dentro de la unidad)
    t2 = trab[trab["n_viajes"] > 0].copy()
    t2["lk"] = np.log(t2["km"]) - t2.groupby("code")["km"].transform(lambda x: np.log(x).mean())
    t2["lv"] = np.log(t2["n_viajes"]) - t2.groupby("code")["n_viajes"].transform(lambda x: np.log(x).mean())
    el_viajes = float((t2["lk"] * t2["lv"]).sum() / (t2["lk"] ** 2).sum())
    sd_viajes_res = float(iqr(t2["lv"] - el_viajes * t2["lk"]))
    t3 = trab[trab["horas_mov"] > 0].copy()
    t3["lk"] = np.log(t3["km"]) - t3.groupby("code")["km"].transform(lambda x: np.log(x).mean())
    t3["lh"] = np.log(t3["horas_mov"]) - t3.groupby("code")["horas_mov"].transform(lambda x: np.log(x).mean())
    el_horas = float((t3["lk"] * t3["lh"]).sum() / (t3["lk"] ** 2).sum())
    sd_horas_res = float(iqr(t3["lh"] - el_horas * t3["lk"]))
    por_u["viajes_dia"] = trab.groupby("code")["n_viajes"].mean()
    por_u["horas_mov_dia"] = trab.groupby("code")["horas_mov"].mean()
    # Señal: parte común a toda la flota por día (caídas de la plataforma)
    # Ruido diario de la proporción nocturna y de los viajes, en días trabajados
    noche_pos = trab["km_noche"] > 0
    p_noche0 = float(1 - noche_pos.mean())
    ln = np.log(trab.loc[noche_pos, "km_noche"] / trab.loc[noche_pos, "km"]
                / trab.loc[noche_pos, "code"].map(por_u["noche"]).replace(0, np.nan)).replace([np.inf, -np.inf], np.nan)
    sd_noche = float((ln.quantile(0.75) - ln.quantile(0.25)) / 1.349)
    lv = np.log(trab["n_viajes"].where(trab["n_viajes"] > 0) / (trab["km"] * trab["code"].map(por_u["viajes_km"]))) \
        .replace([np.inf, -np.inf], np.nan)
    sd_viajes = float((lv.quantile(0.75) - lv.quantile(0.25)) / 1.349)
    flota = vd.groupby("fecha")["sin_senal"].mean()
    flota_rel = (flota / flota.mean()).clip(0, 20)
    horas_parcial = vd.loc[vd["parcial"], "horas_senal"]
    # Silencios en días completos (los silencios se miden en tramos de una hora o más) y silencio más largo del día
    sil = (24 - vd["horas_senal"]) * 3600
    sil_comp = sil[vd["completo"]]
    max_sil = vd.get("max_silencio_h", pd.Series(np.nan, index=vd.index)) * 3600
    tramos_sil = [0, 4, 12, 23.99, 24.01]
    sil_h = sil / 3600
    max_por_tramo = [_cuantiles(max_sil[(sil_h > lo) & (sil_h <= hi)], np.linspace(0, 1, 21))
                     for lo, hi in zip(tramos_sil[:-1], tramos_sil[1:])]

    # ---------- Relación entre pagos y uso ----------
    contrato_u = c.drop_duplicates("id_contrato").set_index("id_contrato")["code"]
    z_contrato = r.groupby("id_contrato")["z"].mean()
    u = por_u.reindex(contrato_u.reindex(z_contrato.index).to_numpy())
    # Uso de los 7 días previos a cada vencimiento frente al habitual de la unidad, contra la desviación del atraso
    previo = []
    trab_idx = trab.set_index(["code", "fecha"])["rel"]
    for code, g in r.assign(code=r["id_contrato"].map(contrato_u)).groupby("code"):
        if code not in por_u.index:
            continue
        serie = trab_idx.xs(code, level="code") if code in trab_idx.index.get_level_values(0) else None
        if serie is None:
            continue
        for fv, dev in zip(g["fecha_venc"], g["dev"]):
            ventana = serie[(serie.index < fv) & (serie.index >= fv - pd.Timedelta(days=7))]
            if len(ventana) >= 3:
                previo.append((np.log(ventana.mean()), dev))
    previo = np.array(previo) if previo else np.zeros((0, 2))

    # Pagos en orden: una cuota no se cierra antes que la anterior (98,7 % de los pares reales). Cuando la anterior
    # se cerró con 7+ días de atraso, días entre un cierre y el siguiente (ritmo con que el cliente se pone al día)
    rs = c.sort_values(["id_contrato", "n_cuota"]).copy()
    rs["fc_ant"] = rs.groupby("id_contrato")["fecha_completa"].shift(1)
    rs["da_ant"] = (rs["fc_ant"] - rs.groupby("id_contrato")["fecha_venc"].shift(1)).dt.days
    par = rs["fecha_completa"].notna() & rs["fc_ant"].notna()
    orden = float((rs.loc[par, "fecha_completa"] >= rs.loc[par, "fc_ant"]).mean())
    ponerse_al_dia = (rs["fecha_completa"] - rs["fc_ant"]).dt.days[par & (rs["da_ant"] >= 7)].clip(lower=0)
    da = (rs["fecha_completa"] - rs["fecha_venc"]).dt.days
    cascada = float((da[par & (rs["da_ant"] >= 7)] >= 7).mean())

    # Momento objetivo: variabilidad del atraso dentro de cada contrato (días, con tope de 30)
    tope = r["atraso"].clip(upper=30)
    sd_contrato = tope.groupby(r["id_contrato"]).std()
    objetivo_sd = float(sd_contrato.mean())
    objetivo_sd_mediana = float(sd_contrato.median())

    cal = {
        "descripcion": "Estadísticas agregadas de la población real (cuantiles, proporciones y correlaciones). Sin filas de clientes.",
        "fecha_datos": str(fecha_datos.date()),
        "n_contratos": int(c["id_contrato"].nunique()),
        "n_cuotas_resueltas": int(len(r)),
        "pagos": {
            "antiguedad_cuantiles": _cuantiles(c.groupby("id_contrato")["n_cuota"].min()),
            "dia_semana_venc": (c.groupby("id_contrato")["fecha_venc"].first().dt.dayofweek
                                .value_counts(normalize=True).reindex(range(7)).fillna(0).round(4).tolist()),
            "atraso_cuantiles": _cuantiles(r["atraso"], np.linspace(0, 1, 201)),
            "codigo_abierta": ABIERTA,
            "p_refinanciada": round(float(refin[resuelta].mean()), 5),
            "icc_atraso": round(icc, 4),
            "objetivo_sd_atraso_contrato": round(objetivo_sd, 4),
            "objetivo_sd_atraso_contrato_mediana": round(objetivo_sd_mediana, 4),
            "pagos_en_orden": round(orden, 4),
            "dias_entre_cierres_al_ponerse_al_dia_cuantiles": _cuantiles(ponerse_al_dia, np.linspace(0, 1, 21)),
            "objetivo_atraso_tras_atraso": round(cascada, 4),
            "ar1_atraso": round(ar1, 4),
            "tramos_atraso": [t if np.isfinite(t) else None for t in tramos],
            "p_parcial_por_tramo": p_parcial,
            "brecha_parcial_cuantiles": _cuantiles(brecha, np.linspace(0, 1, 21)),
            "p_abierta_con_pago": round(float(abiertas["fecha_primer_pago"].notna().mean()), 4) if len(abiertas) >= MIN_GRUPO else 0.0,
            "dias_primer_pago_abierta_cuantiles": _cuantiles((abiertas["fecha_primer_pago"] - abiertas["fecha_venc"]).dt.days,
                                                             np.linspace(0, 1, 11)) if abiertas["fecha_primer_pago"].notna().sum() >= MIN_GRUPO else None,
        },
        "gps": {
            "por_unidad": {k: _cuantiles(por_u[k]) for k in por_u.columns},
            "factor_dia_semana": dow,
            "sd_log_semana": round(sd_semana, 4), "ar1_semana": round(ar_semana, 4), "sd_log_dia": round(sd_dia, 4),
            "flota_sin_senal_rel_cuantiles": _cuantiles(flota_rel, np.linspace(0, 1, 21)),
            "horas_parcial_cuantiles": _cuantiles(horas_parcial, np.linspace(0, 1, 21)),
            "km_no_trabajado_cuantiles": _cuantiles(comp.loc[~comp["trab"], "km"], np.linspace(0, 1, 11)),
            "silencio_completo_p0": round(float((sil_comp <= 0).mean()), 4),
            "elasticidad_viajes_km": round(el_viajes, 4), "sd_log_viajes_res": round(sd_viajes_res, 4),
            "elasticidad_horas_km": round(el_horas, 4), "sd_log_horas_res": round(sd_horas_res, 4),
            "p_noche_cero": round(p_noche0, 4), "sd_log_noche": round(sd_noche, 4), "sd_log_viajes": round(sd_viajes, 4),
            "silencio_completo_pos_cuantiles": _cuantiles(sil_comp[sil_comp > 0], np.linspace(0, 1, 21)),
            "max_silencio_tramos_h": tramos_sil, "max_silencio_cuantiles_por_tramo": max_por_tramo,
        },
        "relaciones": {
            # cópula gaussiana entre la propensión al atraso del contrato y rasgos de su unidad
            "atraso_vs_km_medio": _rho_pearson(z_contrato.to_numpy(), u["km_medio"].to_numpy()),
            "atraso_vs_no_trab": _rho_pearson(z_contrato.to_numpy(), u["pct_no_trab"].to_numpy()),
            "atraso_vs_sin_senal": _rho_pearson(z_contrato.to_numpy(), u["pct_sin_senal"].to_numpy()),
            "km_medio_vs_no_trab": _rho_pearson(por_u["km_medio"].to_numpy(), por_u["pct_no_trab"].to_numpy()),
            # uso de la semana previa al vencimiento frente a la desviación del atraso de esa cuota
            "uso_previo_vs_atraso": _rho_pearson(previo[:, 1], previo[:, 0]) if len(previo) else 0.0,
            "n_pares_uso_previo": int(len(previo)),
        },
    }
    return cal


def guardar(cal: dict, ruta: Path) -> None:
    ruta.parent.mkdir(parents=True, exist_ok=True)
    ruta.write_text(json.dumps(cal, indent=1, ensure_ascii=False), encoding="utf-8")


def ajustar_persistencia(cal: dict, n_contratos: int = 500, semilla: int = 11) -> dict:
    """Método de momentos simulados: elige la parte persistente del atraso y la dispersión de la estabilidad
    entre contratos que reproducen la media y la mediana de la variabilidad real del atraso dentro de cada
    contrato. Solo usa esos dos momentos agregados.

    Se probó además imponer que las cuotas se cierren en orden (como ocurre en el 98,7 % de los pares reales),
    pero con eso la cadena de atrasos quedaba más fuerte que la real y empeoraba el parecido: no se usa."""
    from .sintetico import MundoSintetico

    m_obj = cal["pagos"]["objetivo_sd_atraso_contrato"]
    md_obj = cal["pagos"]["objetivo_sd_atraso_contrato_mediana"]
    fecha = pd.Timestamp(cal["fecha_datos"])
    mejor = None
    for icc in np.round(np.arange(0.50, 0.96, 0.05), 3):
        for tau in (0.0, 0.3, 0.6, 0.9, 1.2):
            prueba = json.loads(json.dumps(cal))
            prueba["pagos"]["icc_atraso"], prueba["pagos"]["dispersion_estabilidad"] = float(icc), tau
            c, _ = MundoSintetico(prueba, n_contratos=n_contratos, semilla=semilla).generar(fecha, con_gps=False)
            r = c[c["fecha_venc"] <= fecha - pd.Timedelta(days=21)]
            sd = r["dias_atraso"].fillna(30).clip(upper=30).groupby(r["id_contrato"]).std()
            error = abs(sd.mean() - m_obj) / m_obj + abs(sd.median() - md_obj) / max(md_obj, 0.5)
            if mejor is None or error < mejor[0]:
                mejor = (error, float(icc), tau, float(sd.mean()), float(sd.median()))
    cal["pagos"]["icc_atraso_medido"] = cal["pagos"]["icc_atraso"]
    cal["pagos"]["icc_atraso"], cal["pagos"]["dispersion_estabilidad"] = mejor[1], mejor[2]
    cal["pagos"]["momentos_simulados"] = {"sd_media": round(mejor[3], 4), "sd_mediana": round(mejor[4], 4)}
    return cal
