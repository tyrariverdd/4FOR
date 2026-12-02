"""Configuracion compartida. El token se lee SIEMPRE de la variable de entorno."""
import os
import sys
from pathlib import Path

import pandas as pd

BASE = "https://millenniumtracker.com/api/integrations/v1/code/"
EXCEL = Path("cuotas_pagos.xlsx")
HOJA_CUOTAS = "Cuotas y pagos"
COL_UNIDAD = "Código de unidad (API)"
PLANTILLA_CONTRATO = Path("plantilla_predicciones.csv")
PLANTILLA_CUOTA = Path("plantilla_predicciones_cuota.csv")

DATA = Path("data")
RAW = DATA / "raw"
CORTE = "2026-11-01"
CORTE_GPS_CUOTA = "2026-11-09"  # limite exclusivo: incluye GPS hasta el 8 de noviembre

for carpeta in (DATA, RAW):
    carpeta.mkdir(parents=True, exist_ok=True)


def get_key():
    key = os.environ.get("MILLENNIUM_KEY")
    if not key:
        sys.exit("Falta la variable MILLENNIUM_KEY. Defínela en ESTA ventana de PowerShell.")
    return key


def cargar_cuotas():
    if not EXCEL.exists():
        sys.exit(f"No encuentro {EXCEL}. Colócalo en la carpeta del proyecto.")
    return pd.read_excel(EXCEL, sheet_name=HOJA_CUOTAS)


def cargar_codigos():
    df = cargar_cuotas()
    return list(df[COL_UNIDAD].dropna().astype(str).str.strip().unique())


def cargar_codigos_plantilla_cuota():
    if not PLANTILLA_CUOTA.exists():
        sys.exit(f"No encuentro {PLANTILLA_CUOTA}. Colócala en la carpeta del proyecto.")
    plantilla = pd.read_csv(PLANTILLA_CUOTA, dtype={"codigo_cliente": "string"})
    if "codigo_cliente" not in plantilla:
        sys.exit(f"{PLANTILLA_CUOTA} no contiene la columna codigo_cliente.")
    clientes = set(plantilla["codigo_cliente"].dropna().str.strip())
    cuotas = cargar_cuotas()
    if "Código de cliente" not in cuotas or COL_UNIDAD not in cuotas:
        sys.exit("El Excel no contiene las columnas de cliente y código de unidad esperadas.")
    cuotas["Código de cliente"] = cuotas["Código de cliente"].astype("string").str.strip()
    seleccion = cuotas[cuotas["Código de cliente"].isin(clientes)]
    encontrados = set(seleccion["Código de cliente"].dropna())
    faltantes = clientes - encontrados
    if faltantes:
        sys.exit(f"Hay {len(faltantes)} clientes de la plantilla de cuotas que no están en el Excel.")
    return sorted(seleccion[COL_UNIDAD].dropna().astype(str).str.strip().unique())
