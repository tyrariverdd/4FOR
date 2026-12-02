#!/usr/bin/env python3
"""Convierte la salida por lotes del equipo del modelo en los JSON que recibe la API.

Entrada: un parquet de features y un CSV de predicciones (probabilidades).
Perfiles de features: pipeline (por defecto) y notebook (tablas de señales exportadas del notebook del modelo).
Salida (en --salida): contratos.json, cuotas.json (solo nivel cuota) y corrida_<nivel>.json.
Corre en local, sin red. Requiere Python 3.10 o superior, pandas y pyarrow.

Nunca imprime ids, filas ni probabilidades: solo conteos. Si algún dato llega al vencimiento
(o a la fecha de corte), declara la fecha verdadera y se niega a escribir (código de salida 2).
Códigos de salida: 0 todo bien, 1 entrada inválida, 2 posible fuga temporal.
"""

from __future__ import annotations

import argparse
import json
import math
import numbers
import os
import re
import sys
import tempfile
from dataclasses import dataclass, field
from datetime import date, timedelta

try:
    import pandas as pd
except ImportError:  # se avisa en main()
    pd = None

ID_RE = re.compile(r"[A-Za-z0-9_-]{1,64}")
FECHA_RE = re.compile(r"\d{4}-\d{2}-\d{2}")
DIAS_SENAL = 7
GPS = ("pct_silencio", "cambio_km", "dias_trab", "km_rec", "dias_sin_datos")
NUMERICAS = GPS + ("n_hist", "nlate4", "n7_4", "n_abiertas", "max_abierta")
UN_DIA = timedelta(days=1)
PAGOS_NB = ("antiguedad_cuotas", "atraso_actual", "n_cuotas_abiertas", "atraso_ultima", "atraso_prom_4", "pct_atraso_u_hist", "pct_atraso_1_hist", "racha_puntual")
GPS_NB_CONTRATO = ("km_dia_7", "km_dia_prev", "dias_trab_7", "pct_senal_7", "ratio_km_7_vs_prev")
GPS_NB_CUOTA = ("gps_dias", "gps_dias_con_senal", "gps_km_dia", "gps_silencio_max_h")
COLUMNAS_PERFIL = {
    "pipeline": ("contrato", "n_cuota", "fecha_esp"),
    "notebook": ("id_contrato", "n_cuota", "fecha_venc"),
}


class ErrorEntrada(Exception):
    """Entrada inválida. El mensaje solo lleva conteos o nombres de columnas, nunca datos."""


@dataclass
class Resultado:
    contratos: list = field(default_factory=list)
    cuotas: list = field(default_factory=list)
    corrida: dict = field(default_factory=dict)
    fugas: int = 0
    gps_descartado: int = 0
    filas_no_usadas: int = 0


# ---------- Conversión de valores ----------
def vacio(v) -> bool:
    if v is None:
        return True
    try:
        return bool(pd.isna(v))
    except (TypeError, ValueError):
        return False


def a_id(v) -> str:
    if vacio(v):
        raise ErrorEntrada("Hay identificadores vacíos")
    s = str(v)
    if not ID_RE.fullmatch(s):
        raise ErrorEntrada("Hay identificadores que no cumplen ^[A-Za-z0-9_-]{1,64}$")
    return s


def a_n_cuota(v) -> int:
    try:
        x = float(v)
    except (TypeError, ValueError):
        raise ErrorEntrada("El número de cuota debe ser un entero desde 1") from None
    if not math.isfinite(x) or x != int(x) or x < 1:
        raise ErrorEntrada("El número de cuota debe ser un entero desde 1")
    return int(x)


def a_fecha(v, nombre: str):
    """date o None si está vacío. Un valor que no sea fecha detiene la conversión."""
    if vacio(v):
        return None
    if isinstance(v, numbers.Number):
        raise ErrorEntrada(f"Hay fechas inválidas en {nombre}")
    try:
        ts = pd.Timestamp(v)
    except Exception:
        raise ErrorEntrada(f"Hay fechas inválidas en {nombre}") from None
    return None if pd.isna(ts) else ts.date()


def a_numero(v, nombre: str):
    """float finito o None (ausente, NaN o infinito)."""
    if vacio(v):
        return None
    try:
        x = float(v)
    except (TypeError, ValueError):
        raise ErrorEntrada(f"Hay valores no numéricos en {nombre}") from None
    return x if math.isfinite(x) else None


def a_probabilidad(v) -> float:
    try:
        x = float(v)
    except (TypeError, ValueError):
        raise ErrorEntrada("Hay probabilidades nulas o no numéricas") from None
    if not math.isfinite(x) or x < 0 or x > 1:
        raise ErrorEntrada("Hay probabilidades fuera de [0, 1]")
    return x


def r2(x: float) -> float:
    return round(x, 2) + 0.0  # + 0.0 evita -0.0


def fecha_arg(texto: str, nombre: str) -> date:
    if not FECHA_RE.fullmatch(texto):
        raise ErrorEntrada(f"{nombre} debe tener la forma AAAA-MM-DD")
    try:
        return date.fromisoformat(texto)
    except ValueError:
        raise ErrorEntrada(f"{nombre} no es una fecha válida") from None


# ---------- Lectura ----------
def leer_features(a) -> list:
    if getattr(a, "perfil", "pipeline") == "notebook":
        return leer_features_notebook(a)
    try:
        df = pd.read_parquet(a.features)
    except Exception:
        raise ErrorEntrada("No se pudo leer el archivo de features") from None
    cols = set(df.columns)
    obligatorias = [a.features_col_contrato] + ([a.features_col_cuota] if a.nivel == "cuota" else [])
    faltan = [c for c in obligatorias if c not in cols]
    if faltan:
        raise ErrorEntrada("Faltan columnas en features: " + ", ".join(faltan))
    utiles = [a.features_col_contrato, a.features_col_cuota, a.features_col_fecha, "T", "T_gps", *NUMERICAS]
    datos = {c: df[c].tolist() for c in dict.fromkeys(utiles) if c in cols}
    total = len(df)
    filas = []
    for i in range(total):
        fila = {
            "contrato": a_id(datos[a.features_col_contrato][i]),
            "n": None,
            "fecha": None,
            "T": a_fecha(datos["T"][i], "T") if "T" in datos else None,
            "T_gps": a_fecha(datos["T_gps"][i], "T_gps") if "T_gps" in datos else None,
        }
        if a.features_col_cuota in datos:
            valor = datos[a.features_col_cuota][i]
            if a.nivel == "cuota" or not vacio(valor):
                fila["n"] = a_n_cuota(valor)
        if a.features_col_fecha in datos:
            fila["fecha"] = a_fecha(datos[a.features_col_fecha][i], a.features_col_fecha)
        for c in NUMERICAS:
            fila[c] = a_numero(datos[c][i], c) if c in datos else None
        filas.append(fila)
    if any(f["n"] is not None for f in filas):
        claves = [(f["contrato"], f["n"]) for f in filas if f["n"] is not None]
        if len(set(claves)) != len(claves):
            raise ErrorEntrada("Hay filas de features duplicadas (mismo contrato y número de cuota)")
    return filas


def resolver_columnas(a) -> None:
    """Completa las columnas de claves de features según el perfil."""
    por_defecto = COLUMNAS_PERFIL[getattr(a, "perfil", "pipeline")]
    for atributo, valor in zip(("features_col_contrato", "features_col_cuota", "features_col_fecha"), por_defecto):
        if getattr(a, atributo, None) is None:
            setattr(a, atributo, valor)


def clave_features(a, f: dict) -> tuple:
    """Clave de una fila de features o de predicciones: contrato, o contrato y cuota (con vencimiento en el perfil notebook)."""
    if a.nivel == "contrato":
        return (f["contrato"],)
    if getattr(a, "perfil", "pipeline") == "notebook":
        return (f["contrato"], f["n"], f["fecha"])
    return (f["contrato"], f["n"])


def leer_features_notebook(a) -> list:
    try:
        df = pd.read_parquet(a.features)
    except Exception:
        raise ErrorEntrada("No se pudo leer el archivo de features") from None
    cols = set(df.columns)
    cuota = a.nivel == "cuota"
    claves = [a.features_col_contrato] + ([a.features_col_cuota, a.features_col_fecha] if cuota else [])
    faltan = [c for c in [*claves, "fecha_corte"] if c not in cols]
    if faltan:
        raise ErrorEntrada("Faltan columnas en features: " + ", ".join(faltan))
    numericas = PAGOS_NB + (GPS_NB_CUOTA if cuota else GPS_NB_CONTRATO)
    datos = {c: df[c].tolist() for c in dict.fromkeys([*claves, "fecha_corte", *numericas]) if c in cols}
    filas = []
    for i in range(len(df)):
        t = a_fecha(datos["fecha_corte"][i], "fecha_corte")
        if t is None:
            raise ErrorEntrada("Hay fechas vacías en fecha_corte")
        fila = {"contrato": a_id(datos[a.features_col_contrato][i]), "n": None, "fecha": None, "T": t, "T_gps": None}
        if cuota:
            fila["n"] = a_n_cuota(datos[a.features_col_cuota][i])
            fila["fecha"] = a_fecha(datos[a.features_col_fecha][i], a.features_col_fecha)
            if fila["fecha"] is None:
                raise ErrorEntrada(f"Hay fechas vacías en {a.features_col_fecha}")
        for c in numericas:
            fila[c] = a_numero(datos[c][i], c) if c in datos else None
        fila["max_abierta"] = fila["atraso_actual"]
        filas.append(fila)
    llaves = [clave_features(a, f) for f in filas]
    if len(set(llaves)) != len(llaves):
        raise ErrorEntrada("Hay filas de features duplicadas")
    return filas


def leer_predicciones(a) -> list:
    try:
        df = pd.read_csv(a.predicciones, dtype=str, keep_default_na=False)
    except Exception:
        raise ErrorEntrada("No se pudo leer el archivo de predicciones") from None
    obligatorias = [a.col_contrato, "probabilidad"] + ([a.col_cuota, a.col_fecha] if a.nivel == "cuota" else [])
    faltan = [c for c in obligatorias if c not in df.columns]
    if faltan:
        raise ErrorEntrada("Faltan columnas en predicciones: " + ", ".join(faltan))
    filas = []
    for i in range(len(df)):
        fila = {"contrato": a_id(df[a.col_contrato].iloc[i]), "probabilidad": a_probabilidad(df["probabilidad"].iloc[i]), "n": None, "fecha": None}
        if a.nivel == "cuota":
            fila["n"] = a_n_cuota(df[a.col_cuota].iloc[i])
            fila["fecha"] = a_fecha(df[a.col_fecha].iloc[i], a.col_fecha)
            if fila["fecha"] is None:
                raise ErrorEntrada(f"Hay fechas vacías en {a.col_fecha}")
        filas.append(fila)
    claves = [(f["contrato"], f["n"]) for f in filas]
    if len(set(claves)) != len(claves):
        raise ErrorEntrada("Hay filas de predicciones duplicadas")
    if not filas:
        raise ErrorEntrada("El archivo de predicciones no tiene filas")
    return filas


# ---------- Cálculo por fila ----------
def derivar(r: dict, corte: date, venc, usa_gps: bool) -> dict:
    """Indicadores, evidencias y fecha de datos de una fila de features."""
    g = {k: r[k] for k in GPS}
    t, t_gps = r["T"], r["T_gps"]
    descartada = False
    if not usa_gps and t_gps is not None and any(v is not None for v in g.values()):
        # T_gps es exclusivo: el último día con GPS es T_gps - 1. Con el modelo sin GPS, lo que alcance el límite se descarta.
        limite = venc if venc is not None else corte + UN_DIA
        if t_gps > limite:
            g = {k: None for k in GPS}
            descartada = True
    usa = t_gps is not None and any(v is not None for v in g.values())
    fechas = [d for d in (t, t_gps - UN_DIA if usa else None) if d is not None]
    hasta = max(fechas) if fechas else None

    sin_datos = g["dias_sin_datos"] is not None and g["dias_sin_datos"] >= DIAS_SENAL
    pct = None if g["pct_silencio"] is None else min(1.0, max(0.0, g["pct_silencio"]))
    observados = senal = cobertura = None
    if pct is not None and not sin_datos:
        observados = DIAS_SENAL
        senal = min(DIAS_SENAL, max(0, int(math.floor(DIAS_SENAL * (1 - pct) + 0.5))))
        cobertura = round(1 - pct, 6)
    uso = None if sin_datos or g["cambio_km"] is None else round(max(0.0, 1 + g["cambio_km"]), 6)
    confianza = "baja"
    if cobertura is not None:
        confianza = "alta" if cobertura >= 0.8 else "media" if cobertura >= 0.6 else "baja"

    pagos_evaluados = None if r["n_hist"] is None else max(0, min(4, int(r["n_hist"])))
    pagos_a_tiempo = None if pagos_evaluados is None or r["nlate4"] is None else max(0, pagos_evaluados - int(r["nlate4"]))

    evidencias = []

    def agregar(senal_id: str, valor, unidad: str, habitual=None, omitir_cero: bool = False):
        if valor is None or not math.isfinite(valor):
            return
        v = r2(valor)
        if omitir_cero and v == 0:
            return
        e = {"senal": senal_id, "valor": v}
        if habitual is not None and math.isfinite(habitual):
            e["habitual"] = r2(habitual)
        e["unidad"] = unidad
        evidencias.append(e)

    habitual_km = None
    if g["km_rec"] is not None and g["cambio_km"] is not None and g["cambio_km"] > -1:
        habitual_km = g["km_rec"] / (1 + g["cambio_km"])
    agregar("dias_trabajados_7d", g["dias_trab"], "dias")
    agregar("km_por_dia", g["km_rec"], "km", habitual_km)
    agregar("cuotas_con_atraso_4", r["n7_4"], "cuotas", omitir_cero=True)
    agregar("cuotas_abiertas", r["n_abiertas"], "cuotas", omitir_cero=True)
    agregar("dias_atraso_mayor", r["max_abierta"], "dias", omitir_cero=True)

    return {
        "hasta": hasta,
        "descartada": descartada,
        "confianza": confianza,
        "dias_con_senal": senal,
        "evidencias": evidencias[:10],
        "indicadores": {
            "dias_observados": observados,
            "dias_sin_movimiento": None,
            "uso_relativo": uso,
            "pagos_a_tiempo": pagos_a_tiempo,
            "pagos_evaluados": pagos_evaluados,
            "variacion_dias_pago": None,
        },
    }


def derivar_notebook(r: dict, corte: date, venc, usa_gps: bool, gps_hasta) -> dict:
    """Indicadores, evidencias y fecha de datos de una fila de las tablas del notebook."""
    t = r["T"]
    cuota = venc is not None
    g = {k: r.get(k) for k in (GPS_NB_CUOTA if cuota else GPS_NB_CONTRATO)}
    descartada = False
    # En cuotas, la ventana de GPS del notebook ya termina el día anterior al vencimiento: nunca lo alcanza,
    # así que se conserva aunque el modelo no use GPS. En contratos se descarta lo posterior a la fecha de corte.
    if not usa_gps and not cuota and t > corte and any(v is not None for v in g.values()):
        g = {k: None for k in g}
        descartada = True

    observados = senal = cobertura = uso = None
    hasta = t
    if cuota:
        if g["gps_dias"] is not None and g["gps_dias"] > 0:
            observados = int(g["gps_dias"])
            if g["gps_dias_con_senal"] is not None:
                senal = min(observados, max(0, int(g["gps_dias_con_senal"])))
                cobertura = senal / observados
            hasta = max(t, min(venc - UN_DIA, gps_hasta))
        else:
            g = {k: None for k in g}
    else:
        pct = None if g["pct_senal_7"] is None else min(1.0, max(0.0, g["pct_senal_7"]))
        if pct is not None:
            observados = DIAS_SENAL
            senal = min(DIAS_SENAL, max(0, int(math.floor(DIAS_SENAL * pct + 0.5))))
            cobertura = pct
        if g["ratio_km_7_vs_prev"] is not None:
            uso = round(max(0.0, g["ratio_km_7_vs_prev"]), 6)
    confianza = "baja"
    if cobertura is not None:
        confianza = "alta" if cobertura >= 0.8 else "media" if cobertura >= 0.6 else "baja"

    pagos_evaluados = None if r["antiguedad_cuotas"] is None else max(0, min(4, int(r["antiguedad_cuotas"])))
    pagos_a_tiempo = None
    # Protocolo de cobranza: buen pagador = como mucho 25 % de cuotas con atraso grave (pct_atraso_u_hist).
    if pagos_evaluados is not None and r.get("pct_atraso_u_hist") is not None:
        puntual = 1 - min(1.0, max(0.0, r["pct_atraso_u_hist"]))
        pagos_a_tiempo = min(pagos_evaluados, max(0, int(math.floor(pagos_evaluados * puntual + 0.5))))

    evidencias = []

    def agregar(senal_id: str, valor, unidad: str, habitual=None, omitir_cero: bool = False):
        if valor is None or not math.isfinite(valor):
            return
        v = r2(valor)
        if omitir_cero and v == 0:
            return
        e = {"senal": senal_id, "valor": v}
        if habitual is not None and math.isfinite(habitual):
            e["habitual"] = r2(habitual)
        e["unidad"] = unidad
        evidencias.append(e)

    if cuota:
        agregar("km_por_dia", g["gps_km_dia"], "km")
        agregar("dias_con_senal", None if senal is None else float(senal), "dias")
    else:
        agregar("dias_trabajados_7d", g["dias_trab_7"], "dias")
        previo = g["km_dia_prev"]
        agregar("km_por_dia", g["km_dia_7"], "km", previo if previo is not None and previo > 0 else None)
    agregar("dias_atraso_mayor", r["atraso_actual"], "dias", omitir_cero=True)
    agregar("cuotas_abiertas", r["n_cuotas_abiertas"], "cuotas", omitir_cero=True)
    agregar("cuotas_puntuales_seguidas", r["racha_puntual"], "cuotas", omitir_cero=True)

    return {
        "hasta": hasta,
        "descartada": descartada,
        "confianza": confianza,
        "dias_con_senal": senal,
        "evidencias": evidencias[:10],
        "indicadores": {
            "dias_observados": observados,
            "dias_sin_movimiento": None,
            "uso_relativo": uso,
            "pagos_a_tiempo": pagos_a_tiempo,
            "pagos_evaluados": pagos_evaluados,
            "variacion_dias_pago": None,
        },
    }


def atraso(filas: list) -> int:
    """max_abierta como entero >= 0; sin dato cuenta como 0."""
    valores = [f["max_abierta"] for f in filas if f["max_abierta"] is not None]
    return max(0, int(max(valores))) if valores else 0


def hay_fuga(hasta, corte: date, venc) -> bool:
    if hasta is None:
        return False
    return hasta > corte or (venc is not None and hasta >= venc)


# ---------- Construcción ----------
def construir(a) -> Resultado:
    corte = fecha_arg(a.fecha_corte, "--fecha-corte")
    usa_gps = a.modelo_usa_gps == "si"
    notebook = getattr(a, "perfil", "pipeline") == "notebook"
    gps_hasta = None
    if notebook and a.nivel == "cuota":
        if not getattr(a, "gps_hasta", None):
            raise ErrorEntrada("El perfil notebook en nivel cuota necesita --gps-hasta")
        gps_hasta = fecha_arg(a.gps_hasta, "--gps-hasta")
        if gps_hasta > corte:
            raise ErrorEntrada("--gps-hasta no puede ser posterior a --fecha-corte")
    elif getattr(a, "gps_hasta", None):
        raise ErrorEntrada("--gps-hasta solo existe en el perfil notebook, nivel cuota")
    features = leer_features(a)
    preds = leer_predicciones(a)
    res = Resultado()

    por_contrato: dict = {}
    for f in features:
        por_contrato.setdefault(f["contrato"], []).append(f)

    if a.nivel == "contrato":
        faltan = sum(1 for p in preds if p["contrato"] not in por_contrato)
        if faltan:
            raise ErrorEntrada(f"Hay {faltan} contratos de predicciones que no están en features")
        elegidas = {}
        for p in preds:
            filas = por_contrato[p["contrato"]]
            if len(filas) == 1:
                elegidas[p["contrato"]] = filas[0]
                continue
            if any(f["fecha"] is None for f in filas):
                raise ErrorEntrada(f"Faltan fechas válidas en {a.features_col_fecha} para elegir la cuota más próxima de contratos con varias filas")
            primera = min(f["fecha"] for f in filas)
            cercanas = [f for f in filas if f["fecha"] == primera]
            if len(cercanas) > 1:
                raise ErrorEntrada("Hay filas de features duplicadas (misma cuota más próxima)")
            elegidas[p["contrato"]] = cercanas[0]
        usadas = list(elegidas.values())
    else:
        indice = {clave_features(a, f): f for f in features}
        faltan = sum(1 for p in preds if clave_features(a, p) not in indice)
        if faltan:
            raise ErrorEntrada(f"Hay {faltan} cuotas de predicciones que no están en features")
        usadas = [indice[clave_features(a, p)] for p in preds]
    res.filas_no_usadas = len(features) - len(usadas)

    # Renombrado estable (solo para pruebas con datos inventados): orden alfabético de todos los contratos de features.
    nombre = {c: c for c in por_contrato}
    if a.prefijo_demo is not None:
        nombre = {c: f"{a.prefijo_demo}-{i:04d}" for i, c in enumerate(sorted(por_contrato), start=1)}
        for n in nombre.values():
            a_id(n)

    ordenadas = sorted(preds, key=lambda p: (p["contrato"], p["n"] or 0))
    contratos = []
    predicciones = []
    cuotas = []
    hastas = []
    usadas_por_contrato: dict = {}
    for p in ordenadas:
        c = p["contrato"]
        if a.nivel == "contrato":
            r = elegidas[c]
            venc = None
        else:
            r = indice[clave_features(a, p)]
            venc = p["fecha"]
        usadas_por_contrato.setdefault(c, []).append(r)
        d = derivar_notebook(r, corte, venc, usa_gps, gps_hasta) if notebook else derivar(r, corte, venc, usa_gps)
        res.gps_descartado += d["descartada"]
        if hay_fuga(d["hasta"], corte, venc):
            res.fugas += 1
        base = {
            "probabilidad": p["probabilidad"],
            "confianza": d["confianza"],
            "dias_con_senal": d["dias_con_senal"],
            "evidencias": d["evidencias"],
            "indicadores": d["indicadores"],
        }
        if a.nivel == "contrato":
            predicciones.append({"id_contrato": nombre[c], **base})
            if d["hasta"] is not None:
                hastas.append(d["hasta"])
        else:
            if d["hasta"] is None:
                raise ErrorEntrada("Hay cuotas sin fecha de datos (T y T_gps vacías)")
            id_cuota = f"{nombre[c]}-C{p['n']}"
            a_id(id_cuota)
            predicciones.append({"id_cuota": id_cuota, "id_contrato": nombre[c], **base, "datos_hasta": d["hasta"].isoformat()})
            cuotas.append({"id_cuota": id_cuota, "id_contrato": nombre[c], "n_cuota": p["n"], "fecha_vencimiento": p["fecha"].isoformat(), "estado": "pendiente"})
    # Contratos: uno por contrato predicho, con el estado más reciente de sus filas.
    for c in sorted(usadas_por_contrato):
        sel = usadas_por_contrato[c]
        ts = [f["T"] for f in (por_contrato[c] if a.nivel == "contrato" else sel) if f["T"] is not None]
        estado = min(max(ts), corte) if ts else corte
        recientes = [f for f in sel if ts and f["T"] == max(ts)]
        contratos.append({
            "id_contrato": nombre[c],
            "producto": None,
            "modelo_rastreador": None,
            "fecha_estado": estado.isoformat(),
            "dias_atraso": atraso(recientes or sel),
        })

    cabecera = {"modelo_id": a.modelo_id, "version": a.version, "fecha_corte": a.fecha_corte, "umbral_dias": a.umbral_dias}
    if a.nivel == "contrato":
        archivo = {**cabecera, "ventana_dias": a.ventana_dias}
        if hastas:
            archivo["datos_hasta"] = max(hastas).isoformat()
        archivo["predicciones"] = predicciones
    else:
        archivo = {**cabecera, "predicciones": predicciones}
    res.contratos = contratos
    res.cuotas = cuotas
    res.corrida = {"fecha_corte": a.fecha_corte, "nivel": a.nivel, "archivo": archivo}
    return res


# ---------- Salida ----------
def escribir(salida: str, archivos: dict) -> None:
    """Todo o nada: primero se escriben temporales y solo después se publican con el nombre final."""
    os.makedirs(salida, exist_ok=True)
    pendientes = []
    try:
        for nombre, contenido in archivos.items():
            fd, tmp = tempfile.mkstemp(prefix=".tmp-", suffix=".json", dir=salida)
            pendientes.append((tmp, nombre))
            with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
                json.dump(contenido, f, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
                f.write("\n")
        while pendientes:
            tmp, nombre = pendientes[0]
            os.replace(tmp, os.path.join(salida, nombre))
            pendientes.pop(0)
    finally:
        for tmp, _ in pendientes:
            try:
                os.remove(tmp)
            except OSError:
                pass


class Parser(argparse.ArgumentParser):
    def error(self, mensaje):  # 2 se reserva para la fuga temporal
        self.exit(1, f"Error: argumentos inválidos ({mensaje})\n")


def crear_parser() -> argparse.ArgumentParser:
    p = Parser(description="Convierte features (parquet) y predicciones (CSV) del equipo del modelo en JSON para la API.", allow_abbrev=False)
    p.add_argument("--features", required=True, help="Ruta del parquet de features")
    p.add_argument("--predicciones", required=True, help="Ruta del CSV de predicciones")
    p.add_argument("--nivel", required=True, choices=["contrato", "cuota"])
    p.add_argument("--fecha-corte", required=True, help="AAAA-MM-DD")
    p.add_argument("--modelo-usa-gps", required=True, choices=["si", "no"])
    p.add_argument("--version", required=True, help="Versión del modelo")
    p.add_argument("--salida", required=True, help="Carpeta de salida (por ejemplo datos/)")
    p.add_argument("--modelo-id", default="pipeline")
    p.add_argument("--umbral-dias", type=int, default=7)
    p.add_argument("--ventana-dias", type=int, default=14)
    p.add_argument("--col-contrato", default="id_contrato", help="Columna de contrato en predicciones")
    p.add_argument("--col-cuota", default=None, help="Columna del número de cuota en predicciones (solo nivel cuota; por defecto n_cuota)")
    p.add_argument("--col-fecha", default=None, help="Columna del vencimiento en predicciones (solo nivel cuota; por defecto fecha_vencimiento)")
    p.add_argument("--perfil", choices=["pipeline", "notebook"], default="pipeline", help="Forma de las tablas de features (por defecto pipeline)")
    p.add_argument("--gps-hasta", default=None, help="AAAA-MM-DD: último día de GPS disponible, inclusive (perfil notebook, nivel cuota)")
    p.add_argument("--features-col-contrato", default=None, help="Por defecto contrato (pipeline) o id_contrato (notebook)")
    p.add_argument("--features-col-cuota", default=None, help="Por defecto n_cuota")
    p.add_argument("--features-col-fecha", default=None, help="Por defecto fecha_esp (pipeline) o fecha_venc (notebook)")
    p.add_argument("--prefijo-demo", nargs="?", const="DEMO", default=None, help="Renombra los ids a PREFIJO-0001... (solo para datos inventados)")
    return p


def validar_argumentos(p: argparse.ArgumentParser, a: argparse.Namespace) -> None:
    if a.nivel == "contrato" and (a.col_cuota is not None or a.col_fecha is not None):
        p.error("--col-cuota y --col-fecha solo existen en el nivel cuota")
    if a.perfil == "notebook" and a.nivel == "cuota" and a.gps_hasta is None:
        p.error("--gps-hasta es obligatorio con --perfil notebook y --nivel cuota")
    if a.gps_hasta is not None and not (a.perfil == "notebook" and a.nivel == "cuota"):
        p.error("--gps-hasta solo existe con --perfil notebook y --nivel cuota")
    resolver_columnas(a)
    a.col_cuota = a.col_cuota or "n_cuota"
    a.col_fecha = a.col_fecha or "fecha_vencimiento"
    if not 1 <= len(a.modelo_id) <= 60:
        p.error("--modelo-id debe tener de 1 a 60 caracteres")
    if not 1 <= len(a.version) <= 40:
        p.error("--version debe tener de 1 a 40 caracteres")
    if a.umbral_dias < 1 or a.ventana_dias < 1:
        p.error("--umbral-dias y --ventana-dias deben ser positivos")
    if a.prefijo_demo is not None and not re.fullmatch(r"[A-Za-z0-9_-]{1,40}", a.prefijo_demo):
        p.error("--prefijo-demo solo admite letras, números, guion y guion bajo")


def main(argv=None) -> int:
    for flujo in (sys.stdout, sys.stderr):  # que los mensajes no dependan de la página de códigos de la consola
        if hasattr(flujo, "reconfigure"):
            flujo.reconfigure(encoding="utf-8")
    p = crear_parser()
    a = p.parse_args(argv)
    validar_argumentos(p, a)
    if pd is None:
        print("Error: falta instalar pandas y pyarrow (pip install pandas pyarrow)", file=sys.stderr)
        return 1
    if a.prefijo_demo is not None:
        print("Aviso: --prefijo-demo solo cambia los nombres; no anonimiza datos reales. Úsalo con datos inventados.", file=sys.stderr)
    try:
        res = construir(a)
    except ErrorEntrada as e:
        print(f"Error: {e}", file=sys.stderr)
        return 1
    except Exception as e:  # el mensaje de pandas podría traer datos: solo se muestra el tipo
        print(f"Error inesperado: {type(e).__name__}", file=sys.stderr)
        return 1
    if res.fugas:
        print(
            f"Posible fuga temporal en {res.fugas} filas: hay datos que llegan al vencimiento o después, o posteriores a la fecha de corte. No se escribió ningún archivo.",
            file=sys.stderr,
        )
        return 2
    archivos = {"contratos.json": {"contratos": res.contratos}}
    if a.nivel == "cuota":
        archivos["cuotas.json"] = {"cuotas": res.cuotas}
    archivos[f"corrida_{a.nivel}.json"] = res.corrida
    try:
        escribir(a.salida, archivos)
    except OSError:
        print("Error: no se pudo escribir en la carpeta de salida", file=sys.stderr)
        return 1
    print(f"Contratos: {len(res.contratos)}")
    if a.nivel == "cuota":
        print(f"Cuotas: {len(res.cuotas)}")
    print(f"Predicciones: {len(res.corrida['archivo']['predicciones'])}")
    print(f"Filas de features sin usar: {res.filas_no_usadas}")
    print(f"Filas con GPS descartado: {res.gps_descartado}")
    print(f"Archivos escritos: {len(archivos)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
