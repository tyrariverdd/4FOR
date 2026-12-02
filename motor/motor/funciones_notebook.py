"""Funciones copiadas del notebook del modelo por scripts/extraer_del_notebook.py. No editar a mano.

Notebook de origen: modelo_riesgo_atraso.ipynb
Los valores de cada corrida (cuotas, contratos, vd, USAR_GPS, ULTIMO_DIA_GPS, FECHA_DATOS, INICIO_GPS, GPS_E2_INICIO, GPS_E2_FIN, DIAS_GPS_EXTRA, KM_BAJO) los fija motor/variables.py.
"""
# fmt: off
import math
import os
from pathlib import Path

import numpy as np
import pandas as pd

cuotas = None
contratos = None
vd = None
USAR_GPS = None
ULTIMO_DIA_GPS = None
FECHA_DATOS = None
INICIO_GPS = None
GPS_E2_INICIO = None
GPS_E2_FIN = None
DIAS_GPS_EXTRA = None
KM_BAJO = None


REGLAS = {
    "umbral_atraso_dias": 7,                    # atraso que define el evento
    "horizonte_dias": 14,                       # ventana después del corte
    "refinanciada_cuenta_como_atraso": False,   # el Excel indica que no se trata como impaga
    "excluir_ya_atrasados": False,              # True si «nuevos atrasos» excluye a los que ya tenían atraso >= umbral al corte
    "pct_alerta": 0.20,                         # fracción marcada como de mayor riesgo
}

UMBRAL_DIA_TRABAJADO_KM = 20

MIN_HORAS_SENAL_DIA = 20

DIAS_MORA = 7

COLUMNAS = {
    "Código de cliente": "id_contrato",
    "Código de unidad (API)": "code",
    "N° de cuota": "n_cuota",
    "Fecha esperada de pago": "fecha_venc",
    "N° de pagos": "n_pagos",
    "Fecha del primer pago": "fecha_primer_pago",
    "Fecha en que se completó": "fecha_completa",
    "Días hasta el primer pago": "dias_primer_pago",
    "Días de atraso (hasta completar)": "dias_atraso",
    "Comentario": "comentario",
}

ESQUEMA_VD = ["code", "fecha", "horas_senal", "km", "horas_mov", "km_noche",
              "vel_media_mov", "n_excesos", "n_bruscos", "n_desconexion"]

FEATS_CUOTA = ["dias_a_venc_cuota", "orden_cuota", "pago_adelantado_cuota", "completada_antes_corte",
               "dia_mes_venc_cuota", "dias_desde_quincena_cuota"]

UMBRAL_ATRASO_GRANDE = 7

UMBRAL_HIST_BUENO = 0.25

UMBRAL_INESTABLE = 5

KM_DETENIDO = 5

def preparar_cuotas(c):
    # Fecha del primer pago de la cuota siguiente: permite detectar una refinanciación sin mirar el futuro
    c = c.copy()
    c["f1_siguiente"] = c.groupby("id_contrato")["fecha_primer_pago"].shift(-1)
    return c

def cargar_cuotas(ruta):
    df = pd.read_excel(ruta, sheet_name="Cuotas y pagos")
    df = df.loc[:, ~df.columns.astype(str).str.startswith("Unnamed")].rename(columns=COLUMNAS)
    for col in ["fecha_venc", "fecha_primer_pago", "fecha_completa"]:
        df[col] = pd.to_datetime(df[col], errors="coerce", dayfirst=True)
    for col in ["dias_primer_pago", "dias_atraso"]:
        df[col] = pd.to_numeric(df[col], errors="coerce")
    df["comentario"] = df["comentario"].fillna("")
    return df.sort_values(["id_contrato", "n_cuota"]).reset_index(drop=True)

def estado_pagos_al_corte(c, corte):
    # Cuotas vencidas hasta el corte, vistas solo con pagos de fecha <= corte
    v = c[c["fecha_venc"] <= corte].copy()
    v["pago_al_corte"] = v["fecha_primer_pago"].notna() & (v["fecha_primer_pago"] <= corte)
    v["completa_al_corte"] = v["fecha_completa"].notna() & (v["fecha_completa"] <= corte)
    v["refin_al_corte"] = ~v["pago_al_corte"] & v["f1_siguiente"].notna() & (v["f1_siguiente"] <= corte)
    fin = v["fecha_completa"].where(v["completa_al_corte"], corte)
    v["atraso_obs"] = (fin - v["fecha_venc"]).dt.days          # en cuotas abiertas es una cota inferior
    v["abierta"] = ~v["completa_al_corte"] & ~v["refin_al_corte"]
    v["dias_primer_pago_obs"] = (v["fecha_primer_pago"] - v["fecha_venc"]).dt.days.where(v["pago_al_corte"])
    return v

def etiqueta(c, corte, reglas=REGLAS):
    u, h = reglas["umbral_atraso_dias"], reglas["horizonte_dias"]
    f = c[(c["fecha_venc"] > corte) & (c["fecha_venc"] <= corte + pd.Timedelta(days=h))].copy()
    limite = f["fecha_venc"] + pd.Timedelta(days=u)
    if (limite > FECHA_DATOS).any():
        raise ValueError(f"Corte {corte.date()}: hay cuotas del horizonte sin etiqueta observable")
    atrasada = f["fecha_completa"].isna() | (f["fecha_completa"] >= limite)
    if not reglas["refinanciada_cuenta_como_atraso"]:
        atrasada &= f["comentario"].ne("Refinanciada")
    return atrasada.astype(int).groupby(f["id_contrato"]).max()

def contratos_en_mora(c, corte, dias=DIAS_MORA):
    # Regla del 30 nov: al corte, al menos una cuota con vencimiento hasta corte - 7 días sin completar,
    # incluidas las marcadas «Refinanciada». Al 1 nov: vencimiento hasta el 25 oct.
    v = c[c["fecha_venc"] <= corte - pd.Timedelta(days=dias)]
    abierta = v["fecha_completa"].isna() | (v["fecha_completa"] > corte)
    return set(v.loc[abierta, "id_contrato"])

def adaptar_tabla_repo(g):
    # Tabla diaria de la repo de data (08_extraer_gps.py + 09_unir_gps.py) -> esquema de este notebook
    g = g.copy()
    g["fecha"] = pd.to_datetime(g["fecha"])
    actual = "tiene_datos" in g.columns          # versión con silencios medidos desde las posiciones
    if actual:
        # 09_unir_gps.py completa la rejilla de todas las unidades x 63 días; lo que no se descargó
        # queda como silencio. Se conservan solo las unidades y el rango de fechas con datos reales.
        con = g[g["tiene_datos"] == 1]
        g = g[g["unidad"].isin(con["unidad"]) & g["fecha"].between(con["fecha"].min(), con["fecha"].max())]
    horas_mov = g["seg_mov"] / 3600
    out = pd.DataFrame({
        "code": g["unidad"].astype(str),
        "fecha": g["fecha"],
        "horas_senal": ((24 - g["seg_silencio"] / 3600) if actual else (g["seg_mov"] + g["seg_parado"]) / 3600).clip(0, 24),
        "km": g["km"],
        "horas_mov": horas_mov,
        "km_noche": g["km_noche"],
        "vel_media_mov": g["km"] / horas_mov.where(horas_mov > 0),
        "n_excesos": g["n_vel_alta"],
        "n_bruscos": g["n_frenado"] + g["n_aceleracion"] + g["n_giro"],
        "n_desconexion": (g["n_desconexion"] + g["n_corte_energia"] + g["n_offline"]) if actual else g["n_manipulacion"],
        "n_viajes": g["n_viajes"],
    })
    if actual:
        out["max_silencio_h"] = g["max_silencio_seg"] / 3600
    print("Tabla de la repo de data:", "versión actual (señal medida con posiciones)" if actual
          else "piloto antiguo (señal medida con segmentos: las horas con señal quedan sobreestimadas)")
    return out

def cargar_vehiculo_dia(ruta):
    ruta = Path(ruta)
    if not ruta.exists():
        return None
    vd = pd.read_parquet(ruta) if ruta.suffix == ".parquet" else pd.read_csv(ruta)
    if {"unidad", "seg_mov"} <= set(vd.columns):
        vd = adaptar_tabla_repo(vd)
    faltan = set(ESQUEMA_VD) - set(vd.columns)
    assert not faltan, f"Faltan columnas en la tabla vehículo-día: {faltan}"
    vd["fecha"] = pd.to_datetime(vd["fecha"]).dt.normalize()
    vd = vd.drop_duplicates(["code", "fecha"], keep="last")
    # Rejilla unidad x día sobre el periodo que cubre la tabla: dentro de él, un día sin fila es un día sin señal
    # El límite superior es la última fecha de la tabla (hasta el 8 nov): el Entregable 1 no ve esos días
    # porque sus ventanas terminan en la fecha de corte
    dias = pd.date_range(max(vd["fecha"].min(), INICIO_GPS), min(vd["fecha"].max(), GPS_E2_FIN), freq="D")
    idx = pd.MultiIndex.from_product([vd["code"].unique(), dias], names=["code", "fecha"])
    vd = vd.set_index(["code", "fecha"]).reindex(idx).reset_index()
    vd["horas_senal"] = vd["horas_senal"].fillna(0)
    vd["con_senal"] = vd["horas_senal"] > 0
    for col in [c for c in ["n_excesos", "n_bruscos", "n_desconexion", "n_viajes"] if c in vd.columns]:
        vd[col] = vd[col].fillna(0)
    return vd

def dias_desde_quincena(fechas):
    # Días desde el último día de cobro (15 o fin de mes). Día 15 o último día del mes = 0.
    f = pd.to_datetime(pd.Series(fechas))
    d15 = f.dt.day - 15
    dias = np.where(d15 >= 0, d15, f.dt.day)
    return pd.Series(np.where(f.dt.is_month_end, 0, dias), index=f.index, dtype=float)

def features_pagos(c, corte, reglas=REGLAS):
    u = reglas["umbral_atraso_dias"]
    v = estado_pagos_al_corte(c, corte).sort_values(["id_contrato", "fecha_venc"])
    v["atraso_eval"] = v["atraso_obs"].where(~v["refin_al_corte"])
    v["atraso_ge_u"] = (v["atraso_eval"] >= u).astype(float).where(v["atraso_eval"].notna())
    v["atraso_ge_1"] = (v["atraso_eval"] >= 1).astype(float).where(v["atraso_eval"].notna())
    v["parcial"] = v["pago_al_corte"] & ~v["completa_al_corte"]
    v["puntual"] = (v["completa_al_corte"] & (v["atraso_obs"] <= 0)).astype(int)
    v["orden_desc"] = v.groupby("id_contrato").cumcount(ascending=False)   # 0 = última cuota vencida

    g = v.groupby("id_contrato")
    abiertas = v[v["abierta"]].groupby("id_contrato")
    ultima = v[v["orden_desc"] == 0].set_index("id_contrato")
    recientes = v[v["orden_desc"] < 2].groupby("id_contrato")["atraso_eval"].mean()
    anteriores = v[v["orden_desc"].between(2, 3)].groupby("id_contrato")["atraso_eval"].mean()
    racha = (v.sort_values(["id_contrato", "fecha_venc"], ascending=[True, False])
               .groupby("id_contrato")["puntual"].apply(lambda s: int(s.cumprod().sum())))
    prox = (c[c["fecha_venc"] > corte].sort_values("fecha_venc")
              .groupby("id_contrato").head(1).set_index("id_contrato"))

    f = pd.DataFrame(index=pd.Index(c["id_contrato"].unique(), name="id_contrato"))
    f["antiguedad_cuotas"] = g["n_cuota"].max()
    f["atraso_actual"] = abiertas["atraso_obs"].max()
    f["n_cuotas_abiertas"] = abiertas.size()
    f["atraso_ultima"] = ultima["atraso_eval"]
    f["atraso_prom_4"] = v[v["orden_desc"] < 4].groupby("id_contrato")["atraso_eval"].mean()
    f["tendencia_atraso"] = recientes - anteriores
    f["pct_atraso_u_hist"] = g["atraso_ge_u"].mean()
    f["pct_atraso_1_hist"] = g["atraso_ge_1"].mean()
    f["dias_primer_pago_prom"] = g["dias_primer_pago_obs"].mean()
    f["n_parciales"] = g["parcial"].sum()
    f["n_refinanciadas"] = g["refin_al_corte"].sum()
    f["racha_puntual"] = racha
    f["pago_adelantado_prox"] = (prox["fecha_primer_pago"] <= corte).astype(float)
    f["dias_a_prox_venc"] = (prox["fecha_venc"] - corte).dt.days
    # Originales: valor de la columna del Excel para la última cuota vencida, visto al corte
    # sin pago al corte: días transcurridos desde el vencimiento (cota inferior, como el atraso de una cuota abierta)
    f["dias_primer_pago_ultima"] = ultima["dias_primer_pago_obs"].fillna((corte - ultima["fecha_venc"]).dt.days)
    f["pagada_ultima"] = ultima["completa_al_corte"].astype(float)
    # Derivadas adicionales
    ult4 = v[v["orden_desc"] < 4].groupby("id_contrato")
    f["atraso_max_hist"] = g["atraso_eval"].max()
    f["atraso_std_4"] = ult4["atraso_eval"].std()
    f["n_atrasos_u_ult4"] = ult4["atraso_ge_u"].sum()
    f["cuotas_desde_ult_atraso_u"] = v[v["atraso_ge_u"] == 1].groupby("id_contrato")["orden_desc"].min()
    f["cuotas_desde_ult_atraso_u"] = f["cuotas_desde_ult_atraso_u"].fillna(g.size())   # nunca: todas las cuotas vistas
    f["pct_parciales"] = g["parcial"].mean()
    # Calendario de la próxima cuota (la fecha esperada se conoce de antemano)
    f["dia_mes_prox_venc"] = prox["fecha_venc"].dt.day
    f["dias_desde_quincena_prox"] = dias_desde_quincena(prox["fecha_venc"])
    f["dia_semana_venc"] = prox["fecha_venc"].dt.dayofweek
    f[["atraso_actual", "n_cuotas_abiertas"]] = f[["atraso_actual", "n_cuotas_abiertas"]].fillna(0)
    return f

def _pendiente_relativa(x):
    # Pendiente de los km diarios en 28 días, relativa al promedio (positiva = el uso crece)
    if len(x) < 7 or not (x["km"].mean() > 0):
        return np.nan
    t = -x["dias_atras"].to_numpy(float)
    return np.polyfit(t, x["km"].to_numpy(float), 1)[0] / x["km"].mean()

def _resumen_ventana(x, suf):
    g = x.groupby("code")
    s = x[x["completo"]].groupby("code")
    r = pd.DataFrame(index=g.size().index)
    r[f"km_dia{suf}"] = s["km"].mean()
    r[f"horas_mov_dia{suf}"] = s["horas_mov"].mean()
    r[f"dias_trab{suf}"] = s["trabajado"].mean() * 7          # días trabajados por semana, normalizado por cobertura
    r[f"pct_noche{suf}"] = s["km_noche"].sum() / s["km"].sum().replace(0, np.nan)
    r[f"pct_senal{suf}"] = g["horas_senal"].sum() / (g.size() * 24)
    return r

def features_gps(vd, corte, umbral_km=UMBRAL_DIA_TRABAJADO_KM):
    hist = vd[vd["fecha"] <= corte]
    d = hist[hist["fecha"] > corte - pd.Timedelta(days=28)].copy()
    d["dias_atras"] = (corte - d["fecha"]).dt.days
    d["completo"] = d["horas_senal"] >= MIN_HORAS_SENAL_DIA
    d["trabajado"] = (d["km"] >= umbral_km).astype(float).where(d["completo"])
    semana, previas = d[d["dias_atras"] < 7], d[d["dias_atras"] >= 7]

    f = _resumen_ventana(semana, "_7").join(_resumen_ventana(previas, "_prev"), how="outer")
    # Cambio frente a la propia historia
    f["ratio_km_7_vs_prev"] = (f["km_dia_7"] / f["km_dia_prev"].replace(0, np.nan)).clip(upper=3)
    f["delta_dias_trab"] = f["dias_trab_7"] - f["dias_trab_prev"]
    f["delta_pct_noche"] = f["pct_noche_7"] - f["pct_noche_prev"]
    f["delta_pct_senal"] = f["pct_senal_7"] - f["pct_senal_prev"]
    # Ventana de 28 días
    s28 = d[d["completo"]].groupby("code")
    km28 = s28["km"].sum().replace(0, np.nan)
    f["vel_media_mov_28"] = s28["vel_media_mov"].mean()
    f["cv_km_28"] = s28["km"].std() / s28["km"].mean().replace(0, np.nan)
    pendiente = s28[["km", "dias_atras"]].apply(_pendiente_relativa) if d["completo"].any() else None
    f["pendiente_km_28"] = pendiente if isinstance(pendiente, pd.Series) else np.nan   # sin días completos en la ventana
    f["excesos_100km_28"] = 100 * d.groupby("code")["n_excesos"].sum() / km28
    f["bruscos_100km_28"] = 100 * d.groupby("code")["n_bruscos"].sum() / km28
    f["desconexiones_28"] = d.groupby("code")["n_desconexion"].sum()
    f["dias_sin_reporte_7"] = (~semana["con_senal"]).groupby(semana["code"]).sum()
    ult_rep = hist[hist["con_senal"]].groupby("code")["fecha"].max()
    ult_trab = hist[hist["km"] >= umbral_km].groupby("code")["fecha"].max()
    f["dias_desde_ult_reporte"] = (corte - ult_rep).dt.days.clip(upper=28)
    f["dias_desde_ult_trabajado"] = (corte - ult_trab).dt.days.clip(upper=28)
    f[["dias_desde_ult_reporte", "dias_desde_ult_trabajado"]] = f[["dias_desde_ult_reporte", "dias_desde_ult_trabajado"]].fillna(28)
    f["dias_completos_7"] = semana["completo"].groupby(semana["code"]).sum()
    if "n_viajes" in d.columns:
        viajes_7 = semana[semana["completo"]].groupby("code")["n_viajes"].mean()
        viajes_prev = previas[previas["completo"]].groupby("code")["n_viajes"].mean()
        f["viajes_dia_7"] = viajes_7
        f["ratio_viajes_7_vs_prev"] = (viajes_7 / viajes_prev.replace(0, np.nan)).clip(upper=3)
    if "max_silencio_h" in d.columns:
        f["max_silencio_h_7"] = semana.groupby("code")["max_silencio_h"].max()
    return f

def agregar_interacciones(X):
    caida = 1 - X["ratio_km_7_vs_prev"].clip(upper=1)        # 0 = sin caída, 1 = dejó de moverse
    X["int_atraso_x_caida"] = X["atraso_actual"] * caida
    X["int_caida_x_senal"] = caida * X["pct_senal_7"]        # caída con señal completa = caída real
    return X

def construir_snapshot(corte, con_etiqueta=True, tabla_gps=None):
    X = features_pagos(cuotas, corte)
    X["code"] = contratos.reindex(X.index)
    if USAR_GPS:
        X = X.join(features_gps(vd if tabla_gps is None else tabla_gps, min(corte, ULTIMO_DIA_GPS)), on="code")
        X = agregar_interacciones(X)
    if con_etiqueta:
        X["y"] = etiqueta(cuotas, corte)
    X["fecha_corte"] = corte
    return X.reset_index()

def filas_cuota(corte, con_etiqueta=True, reglas=REGLAS, tabla_gps=None):
    fp = features_pagos(cuotas, corte)
    mora = contratos_en_mora(cuotas, corte)
    h, u = reglas["horizonte_dias"], reglas["umbral_atraso_dias"]
    obj = cuotas[(cuotas["fecha_venc"] > corte) & (cuotas["fecha_venc"] <= corte + pd.Timedelta(days=h))
                 & ~cuotas["id_contrato"].isin(mora)].copy()
    obj["orden_cuota"] = obj.groupby("id_contrato")["fecha_venc"].rank(method="first").astype(int)
    obj["dias_a_venc_cuota"] = (obj["fecha_venc"] - corte).dt.days
    obj["pago_adelantado_cuota"] = (obj["fecha_primer_pago"].notna() & (obj["fecha_primer_pago"] <= corte)).astype(float)
    obj["completada_antes_corte"] = (obj["fecha_completa"].notna() & (obj["fecha_completa"] <= corte)).astype(float)
    obj["dia_mes_venc_cuota"] = obj["fecha_venc"].dt.day
    obj["dias_desde_quincena_cuota"] = dias_desde_quincena(obj["fecha_venc"])
    X = obj[["id_contrato", "code", "n_cuota", "fecha_venc"] + FEATS_CUOTA].join(fp, on="id_contrato")
    if USAR_GPS:
        # GPS hasta el día anterior al vencimiento de cada cuota, con a lo más DIAS_GPS_EXTRA días después del corte.
        # Al 1 nov eso es la semana del 2 al 8 nov; en cada corte de entrenamiento se simula lo mismo.
        X["fin_gps"] = np.minimum(X["fecha_venc"] - pd.Timedelta(days=1), corte + pd.Timedelta(days=DIAS_GPS_EXTRA))
        partes = []
        for fin in sorted(X["fin_gps"].unique()):
            fg = features_gps(vd if tabla_gps is None else tabla_gps, pd.Timestamp(fin))
            fg.index.name = "code"
            partes.append(fg.reset_index().assign(fin_gps=pd.Timestamp(fin)))
        X = X.merge(pd.concat(partes, ignore_index=True), on=["code", "fin_gps"], how="left")
        X = agregar_interacciones(X)
    if con_etiqueta:
        limite = obj["fecha_venc"] + pd.Timedelta(days=u)
        if (limite > FECHA_DATOS).any():
            raise ValueError(f"Corte {corte.date()}: hay cuotas sin resultado observable")
        atrasada = obj["fecha_completa"].isna() | (obj["fecha_completa"] >= limite)
        if not reglas["refinanciada_cuenta_como_atraso"]:
            atrasada &= obj["comentario"].ne("Refinanciada")
        X["y"] = atrasada.astype(int).to_numpy()
    X["fecha_corte"] = corte
    return X.reset_index(drop=True)

def _num(x, clave):
    v = x.get(clave, np.nan)
    try:
        return float(v) if pd.notna(v) else np.nan
    except (TypeError, ValueError):
        return np.nan

def protocolo_cobranza(x, gps=None):
    # x: fila con las variables del contrato o de la cuota; gps: resumen de la semana nueva antes del vencimiento
    atraso = np.nan_to_num(_num(x, "atraso_actual"))
    abiertas = np.nan_to_num(_num(x, "n_cuotas_abiertas"))
    pct_u = _num(x, "pct_atraso_u_hist")
    buen_pagador = pd.notna(pct_u) and pct_u <= UMBRAL_HIST_BUENO and atraso < REGLAS["umbral_atraso_dias"]
    atraso_grande = atraso >= UMBRAL_ATRASO_GRANDE or abiertas >= 2
    inestable = _num(x, "atraso_std_4") >= UMBRAL_INESTABLE
    if gps and gps.get("gps_dias", 0) >= 2:      # semana nueva con al menos 2 días antes del vencimiento
        hay_gps = True
        falla_senal = gps.get("gps_dias_con_senal", 0) <= gps["gps_dias"] / 2
        km = gps.get("gps_km_dia", np.nan)
    else:                                         # si no, la última semana de la ventana de la cuota o del corte
        senal = _num(x, "pct_senal_7")
        hay_gps = pd.notna(senal)
        falla_senal = hay_gps and (senal < 0.5 or _num(x, "dias_sin_reporte_7") >= 4)
        km = _num(x, "km_dia_7")
    ratio = _num(x, "ratio_km_7_vs_prev")
    con_senal = hay_gps and not falla_senal
    detenido = con_senal and pd.notna(km) and km < KM_DETENIDO
    km_bajo = con_senal and ((KM_BAJO is not None and pd.notna(km) and km < KM_BAJO) or (pd.notna(ratio) and ratio < 0.6))

    if falla_senal:
        if buen_pagador:
            return ("Falla de señal GPS · buen pagador",
                    "No contactar por cobranza ni marcar en riesgo; coordinar la revisión técnica del GPS", "Soporte técnico")
        if atraso_grande:
            return ("Falla de señal GPS · atraso grande", "Reporte a gestión de cobranzas y llamada", "Cobranzas")
        return ("Falla de señal GPS · se atrasa poco", "Enviar recordatorio de pago por mensaje", "Mensaje automático")
    if atraso_grande:
        return ("Atraso grande", "Asignar a una persona para acordar nuevas fechas y hacer seguimiento", "Gestor de cobranzas")
    if inestable:
        return ("Fechas de pago inestables", "Alerta para mayor análisis antes de contactar", "Analista de cobranzas")
    if detenido:
        return ("Vehículo detenido (posible mantenimiento)",
                "Confirmar si está en taller; si es así, pausar la cuota durante el mantenimiento y recomendar un taller cercano",
                "Agente y cobranzas")
    if km_bajo:
        return ("Km bajos: ingresos bajos", "Ofrecer fraccionar la cuota en pagos más pequeños (diarios)", "Agente")
    return ("Km normales con riesgo de atraso" if hay_gps else "Riesgo por historial de pagos",
            "Recordatorio por mensaje; si se repite, proponer cambiar la fecha de pago; "
            "cuando mejore la puntualidad, ofrecer un beneficio (descuento o tarifa especial)", "Mensaje automático")

def gps_antes_de_vencer(code, fecha_venc):
    if not USAR_GPS:
        return {}
    fin = min(fecha_venc - pd.Timedelta(days=1), GPS_E2_FIN)
    d = vd[(vd["code"] == code) & (vd["fecha"] >= GPS_E2_INICIO) & (vd["fecha"] <= fin)]
    if d.empty:
        return {}
    completos = d[d["horas_senal"] >= MIN_HORAS_SENAL_DIA]
    out = {"gps_dias": len(d), "gps_dias_con_senal": int(len(completos)),
           "gps_km_dia": round(float(completos["km"].mean()), 1) if len(completos) else np.nan}
    if "max_silencio_h" in d:
        out["gps_silencio_max_h"] = round(float(d["max_silencio_h"].max()), 1)
    return out
