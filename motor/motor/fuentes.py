"""De dónde salen los datos de cada semana. Todas las fuentes entregan lo mismo:

- cuotas: una fila por cuota con id_contrato, code (unidad GPS), n_cuota, fecha_venc, n_pagos, fecha_primer_pago,
  fecha_completa, dias_primer_pago, dias_atraso, comentario (el esquema limpio del Excel del reto);
- gps: una fila por unidad y día con el esquema de la tabla diaria de la repo de data
  (08_extraer_gps.py + 09_unir_gps.py: unidad, fecha, km, seg_mov, seg_parado, seg_silencio, ...).

Fuentes:
- sintetica: mundo sintético calibrado (demo; ids DEMO-).
- archivos: una carpeta con el Excel de cuotas y pagos y la tabla diaria de GPS, en el formato del reto.
  Es la forma en que Millennium entregaría su exportación semanal.
- api: el sistema de cobranzas y la API del rastreador por HTTP. Plantilla: completar los nombres de campos de
  cada sistema en MAPEO_* y las variables de entorno.
"""

from __future__ import annotations

import json
import os
from pathlib import Path

import pandas as pd

from . import funciones_notebook as fn
from .sintetico import COLUMNAS_CUOTAS, MundoSintetico


def domingo_anterior(fecha) -> pd.Timestamp:
    f = pd.Timestamp(fecha).normalize()
    return f - pd.Timedelta(days=(f.dayofweek + 1) % 7)


def fecha_de_datos(params: dict) -> pd.Timestamp:
    valor = str(params["corrida"]["fecha_datos"])
    if valor == "auto":
        return domingo_anterior(pd.Timestamp.now(tz="America/Lima").tz_localize(None))
    return pd.Timestamp(valor)


# ---------------------------------------------------------------- sintética
def cargar_sintetica(params: dict, fecha_datos: pd.Timestamp, raiz: Path):
    p = params["sintetica"]
    cal = json.loads((raiz / p["calibracion"]).read_text(encoding="utf-8"))
    mundo = MundoSintetico(cal, n_contratos=p["n_contratos"], semilla=p["semilla"], inicio=p["inicio"],
                           prefijo=p["prefijo_ids"], semanas_historia=params["corrida"]["semanas_historia"])
    return mundo.generar(fecha_datos)


# ---------------------------------------------------------------- archivos
def cargar_archivos(params: dict, fecha_datos: pd.Timestamp, raiz: Path):
    p = params["archivos"]
    carpeta = (raiz / p["carpeta"]).resolve()
    ruta_c = carpeta / p["cuotas"]
    c = fn.cargar_cuotas(ruta_c) if ruta_c.suffix == ".xlsx" else pd.read_parquet(ruta_c)
    gps = pd.read_parquet(carpeta / p["gps"])
    gps = gps[pd.to_datetime(gps["fecha"]) <= fecha_datos]
    # Nada posterior a la fecha de los datos: pagos y cierres que aún no ocurrían se borran
    for col in ("fecha_primer_pago", "fecha_completa"):
        c[col] = pd.to_datetime(c[col]).where(pd.to_datetime(c[col]) <= fecha_datos)
    return c[COLUMNAS_CUOTAS], gps


# ---------------------------------------------------------------- api (plantilla)
MAPEO_CUOTAS = {  # campo del sistema de cobranzas -> columna del motor
    "contrato": "id_contrato", "unidad": "code", "numero_cuota": "n_cuota", "vencimiento": "fecha_venc",
    "pagos": "n_pagos", "primer_pago": "fecha_primer_pago", "completada": "fecha_completa", "comentario": "comentario",
}
MAPEO_GPS = {  # campo de la API del rastreador (resumen diario) -> columna del motor
    "unidad": "unidad", "fecha": "fecha", "km": "km", "seg_mov": "seg_mov", "seg_parado": "seg_parado",
    "seg_silencio": "seg_silencio", "max_silencio_seg": "max_silencio_seg", "km_noche": "km_noche",
    "n_viajes": "n_viajes", "n_vel_alta": "n_vel_alta", "n_frenado": "n_frenado", "n_aceleracion": "n_aceleracion",
    "n_giro": "n_giro", "n_desconexion": "n_desconexion", "n_corte_energia": "n_corte_energia", "n_offline": "n_offline",
}


def cargar_api(params: dict, fecha_datos: pd.Timestamp, raiz: Path):
    import requests  # solo en este modo

    p = params["api"]
    url_c, url_g = os.environ.get(p["env_url_cuotas"]), os.environ.get(p["env_url_gps"])
    token = os.environ.get(p["env_token"])
    if not (url_c and url_g and token):
        raise SystemExit(f"Faltan {p['env_url_cuotas']}, {p['env_url_gps']} o {p['env_token']} en el entorno")
    cab = {"Authorization": f"Bearer {token}"}
    desde = fecha_datos - pd.Timedelta(days=7 * params["corrida"]["semanas_historia"] + 28)
    r = requests.get(url_c, params={"hasta": fecha_datos.date().isoformat(), "desde": desde.date().isoformat()}, headers=cab, timeout=60)
    r.raise_for_status()
    c = pd.DataFrame(r.json()["cuotas"]).rename(columns=MAPEO_CUOTAS)
    for col in ("fecha_venc", "fecha_primer_pago", "fecha_completa"):
        c[col] = pd.to_datetime(c[col])
    c["dias_primer_pago"] = (c["fecha_primer_pago"] - c["fecha_venc"]).dt.days
    c["dias_atraso"] = (c["fecha_completa"] - c["fecha_venc"]).dt.days
    r = requests.get(url_g, params={"desde": desde.date().isoformat(), "hasta": fecha_datos.date().isoformat()}, headers=cab, timeout=120)
    r.raise_for_status()
    g = pd.DataFrame(r.json()["dias"]).rename(columns=MAPEO_GPS)
    g["fecha"] = pd.to_datetime(g["fecha"])
    g["tiene_datos"] = (g["seg_silencio"] < 86400).astype(int)
    return c[COLUMNAS_CUOTAS], g


FUENTES = {"sintetica": cargar_sintetica, "archivos": cargar_archivos, "api": cargar_api}


def cargar(params: dict, fecha_datos: pd.Timestamp, raiz: Path):
    nombre = params["corrida"]["fuente"]
    if nombre not in FUENTES:
        raise SystemExit(f"Fuente desconocida: {nombre} (opciones: {', '.join(FUENTES)})")
    c, g = FUENTES[nombre](params, fecha_datos, raiz)
    desde = fecha_datos - pd.Timedelta(days=7 * params["corrida"]["semanas_historia"] - 1)
    c = c[(pd.to_datetime(c["fecha_venc"]) >= desde)].reset_index(drop=True)
    return c, g
