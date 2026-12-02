#!/usr/bin/env python3
"""Genera datos INVENTADOS, con la forma de lo que deja el pipeline por lotes, para probar el servicio del modelo.

Uso: python servicio_modelo/generar_demo.py --salida datos/demo [--perfil pipeline|notebook] [--con-fuga]
Escribe features y predicciones de dos niveles y un servicio.json listo para servicio_modelo/servidor.py.
Con --perfil notebook, las features son las tablas de señales del notebook (senales_contrato.parquet y senales_cuota.parquet).
Es determinista: los mismos argumentos producen los mismos archivos. Ningún valor significa nada.
Con --con-fuga, todas las cuotas declaran la misma fecha de datos GPS, posterior al corte: sirve para ver el rechazo.
Requiere Python 3.10 o superior, pandas y pyarrow.
"""

from __future__ import annotations

import argparse
import json
import sys
from datetime import date, timedelta
from pathlib import Path

import pandas as pd

TOTAL_CONTRATOS = 60
CORTE_CONTRATO = date(2026, 6, 15)
CORTE_CUOTA = date(2026, 6, 22)
FECHA_FUGA = date(2026, 7, 30)
NAN = float("nan")

# Perfiles que producen, con las reglas del backend, motivos distintos. (probabilidad base, indicadores)
PERFILES = [
    ("sin_senal", 0.55, dict(pct_silencio=0.9, cambio_km=NAN, dias_trab=NAN, km_rec=NAN, n_hist=4.0, nlate4=0.0, n7_4=0.0, n_abiertas=0.0, max_abierta=0.0, dias_sin_datos=8.0)),
    ("menos_trabajo", 0.70, dict(pct_silencio=0.10, cambio_km=-0.55, dias_trab=2.0, km_rec=35.0, n_hist=4.0, nlate4=0.0, n7_4=0.0, n_abiertas=0.0, max_abierta=0.0, dias_sin_datos=0.0)),
    ("trabaja_pero_se_atrasa", 0.45, dict(pct_silencio=0.10, cambio_km=0.0, dias_trab=5.0, km_rec=80.0, n_hist=4.0, nlate4=2.0, n7_4=1.0, n_abiertas=1.0, max_abierta=2.0, dias_sin_datos=0.0)),
    ("atraso_grande", 0.85, dict(pct_silencio=0.05, cambio_km=-0.1, dias_trab=4.0, km_rec=60.0, n_hist=4.0, nlate4=3.0, n7_4=2.0, n_abiertas=2.0, max_abierta=9.0, dias_sin_datos=0.0)),
    ("sin_alerta", 0.10, dict(pct_silencio=0.05, cambio_km=0.10, dias_trab=6.0, km_rec=90.0, n_hist=4.0, nlate4=0.0, n7_4=0.0, n_abiertas=0.0, max_abierta=0.0, dias_sin_datos=0.0)),
    ("sin_alerta", 0.15, dict(pct_silencio=0.0, cambio_km=0.0, dias_trab=6.0, km_rec=85.0, n_hist=4.0, nlate4=1.0, n7_4=0.0, n_abiertas=0.0, max_abierta=0.0, dias_sin_datos=0.0)),
]


def iso(d: date) -> str:
    return d.isoformat()


def id_contrato(i: int) -> str:
    return f"DEMO-P{i:03d}"


def perfil(i: int) -> tuple:
    return PERFILES[(i - 1) % len(PERFILES)]


def probabilidad(i: int, base: float, descuento: float = 0.0) -> float:
    return round(min(0.99, max(0.01, base + ((i * 7) % 10) / 100 - descuento)), 3)


def variar(i: int, valores: dict) -> dict:
    """Pequeñas diferencias entre contratos del mismo perfil, sin tocar lo que define el perfil."""
    v = dict(valores)
    if v["max_abierta"] >= 7:
        v["max_abierta"] = 7.0 + (i % 3)
    return v


def a_notebook(v: dict) -> dict:
    """Los mismos perfiles, expresados con las variables de las tablas del notebook."""
    nan = NAN
    cambio, km = v["cambio_km"], v["km_rec"]
    ok = cambio == cambio and cambio > -1 and km == km
    return dict(
        antiguedad_cuotas=v["n_hist"], atraso_actual=v["max_abierta"], n_cuotas_abiertas=v["n_abiertas"], atraso_ultima=v["max_abierta"],
        atraso_prom_4=v["max_abierta"] / 2, pct_atraso_u_hist=v["nlate4"] / 4, pct_atraso_1_hist=v["nlate4"] / v["n_hist"],
        racha_puntual=4.0 - v["nlate4"], km_dia_7=km, km_dia_prev=km / (1 + cambio) if ok else nan, dias_trab_7=v["dias_trab"],
        pct_senal_7=1 - v["pct_silencio"], ratio_km_7_vs_prev=1 + cambio if cambio == cambio else nan,
    )


def senales_gps_cuota(v: dict) -> dict:
    if v["dias_sin_datos"] >= 7:
        return dict(gps_dias=0.0, gps_dias_con_senal=NAN, gps_km_dia=NAN, gps_silencio_max_h=NAN)
    return dict(gps_dias=7.0, gps_dias_con_senal=float(round(7 * (1 - v["pct_silencio"]))), gps_km_dia=v["km_rec"], gps_silencio_max_h=round(24 * v["pct_silencio"], 1))


def generar_notebook(salida: Path, con_fuga: bool = False) -> None:
    salida.mkdir(parents=True, exist_ok=True)
    por_contrato, por_cuota, pred_contrato, pred_cuota = [], [], [], []
    for i in range(1, TOTAL_CONTRATOS + 1):
        c = id_contrato(i)
        _, base, valores = perfil(i)
        v = variar(i, valores)
        nb = a_notebook(v)
        por_contrato.append(dict(id_contrato=c, fecha_corte=CORTE_CONTRATO, **nb))
        pred_contrato.append(dict(id_contrato=c, probabilidad=probabilidad(i, base)))
        venc1 = CORTE_CUOTA + timedelta(days=2 + (i * 3) % 9)
        pagos = {k: nb[k] for k in ("antiguedad_cuotas", "atraso_actual", "n_cuotas_abiertas", "atraso_ultima", "atraso_prom_4", "pct_atraso_u_hist", "pct_atraso_1_hist", "racha_puntual")}
        for n, venc in ((1, venc1), (2, venc1 + timedelta(days=30))):
            corte_fila = FECHA_FUGA if con_fuga else CORTE_CUOTA - timedelta(days=(i + n) % 3)
            por_cuota.append(dict(id_contrato=c, n_cuota=n, fecha_venc=venc, fecha_corte=corte_fila, **pagos, **senales_gps_cuota(v)))
            pred_cuota.append(dict(id_contrato=c, n_cuota=n, fecha_vencimiento=iso(venc), probabilidad=probabilidad(i, base, 0.05 * (n - 1))))

    def parquet(filas: list, nombre: str) -> None:
        df = pd.DataFrame(filas)
        for col in ("fecha_venc", "fecha_corte"):
            if col in df:
                df[col] = pd.to_datetime(df[col])
        df.to_parquet(salida / nombre, index=False)

    parquet(por_contrato, "senales_contrato.parquet")
    parquet(por_cuota, "senales_cuota.parquet")
    pd.DataFrame(pred_contrato).to_csv(salida / "predicciones_contrato.csv", index=False)
    pd.DataFrame(pred_cuota).to_csv(salida / "predicciones_cuota.csv", index=False)
    config = {
        "perfil": "notebook",
        "version": "demo-1",
        "modelo_id": "demo",
        "modelo_usa_gps": True,
        "umbral_dias": 7,
        "ventana_dias": 14,
        "contrato": {"features": "senales_contrato.parquet", "predicciones": "predicciones_contrato.csv", "fecha_corte": iso(CORTE_CONTRATO), "col_contrato": "id_contrato"},
        "cuota": {
            "features": "senales_cuota.parquet", "predicciones": "predicciones_cuota.csv", "fecha_corte": iso(CORTE_CUOTA), "gps_hasta": iso(CORTE_CUOTA),
            "col_contrato": "id_contrato", "col_cuota": "n_cuota", "col_fecha": "fecha_vencimiento",
        },
    }
    (salida / "servicio.json").write_text(json.dumps(config, indent=2) + "\n", encoding="utf-8", newline="\n")


def generar(salida: Path, con_fuga: bool = False, perfil_datos: str = "pipeline") -> None:
    if perfil_datos == "notebook":
        return generar_notebook(salida, con_fuga)
    salida.mkdir(parents=True, exist_ok=True)
    por_contrato, por_cuota, pred_contrato, pred_cuota = [], [], [], []
    for i in range(1, TOTAL_CONTRATOS + 1):
        c = id_contrato(i)
        _, base, valores = perfil(i)
        v = variar(i, valores)
        t = CORTE_CONTRATO - timedelta(days=1 + i % 3)
        por_contrato.append(dict(contrato=c, T=t, T_gps=CORTE_CONTRATO + timedelta(days=1), **v))
        pred_contrato.append(dict(id_contrato=c, probabilidad=probabilidad(i, base)))
        venc1 = CORTE_CUOTA + timedelta(days=2 + (i * 3) % 9)
        for n, venc in ((1, venc1), (2, venc1 + timedelta(days=30))):
            t_cuota = CORTE_CUOTA - timedelta(days=1 + (i + n) % 3)
            t_gps = FECHA_FUGA if con_fuga else min(CORTE_CUOTA + timedelta(days=1), venc)
            por_cuota.append(dict(contrato=c, n_cuota=n, fecha_esp=venc, T=t_cuota, T_gps=t_gps, **v))
            pred_cuota.append(dict(id_contrato=c, n_cuota=n, fecha_vencimiento=iso(venc), probabilidad=probabilidad(i, base, 0.05 * (n - 1))))

    def parquet(filas: list, nombre: str) -> None:
        df = pd.DataFrame(filas)
        for col in ("fecha_esp", "T", "T_gps"):
            if col in df:
                df[col] = pd.to_datetime(df[col])
        df.to_parquet(salida / nombre, index=False)

    parquet(por_contrato, "features_contrato.parquet")
    parquet(por_cuota, "features_cuota.parquet")
    pd.DataFrame(pred_contrato).to_csv(salida / "predicciones_contrato.csv", index=False)
    pd.DataFrame(pred_cuota).to_csv(salida / "predicciones_cuota.csv", index=False)
    config = {
        "version": "demo-1",
        "modelo_id": "demo",
        "modelo_usa_gps": True,
        "umbral_dias": 7,
        "ventana_dias": 14,
        "contrato": {"features": "features_contrato.parquet", "predicciones": "predicciones_contrato.csv", "fecha_corte": iso(CORTE_CONTRATO), "col_contrato": "id_contrato"},
        "cuota": {
            "features": "features_cuota.parquet", "predicciones": "predicciones_cuota.csv", "fecha_corte": iso(CORTE_CUOTA),
            "col_contrato": "id_contrato", "col_cuota": "n_cuota", "col_fecha": "fecha_vencimiento",
        },
    }
    (salida / "servicio.json").write_text(json.dumps(config, indent=2) + "\n", encoding="utf-8", newline="\n")


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description="Genera datos inventados para probar el servicio del modelo.", allow_abbrev=False)
    p.add_argument("--salida", required=True, help="Carpeta de salida (por ejemplo datos/demo)")
    p.add_argument("--perfil", choices=["pipeline", "notebook"], default="pipeline", help="Forma de las features que se generan")
    p.add_argument("--con-fuga", action="store_true", help="Las cuotas declaran datos posteriores al corte, para ver el rechazo")
    a = p.parse_args(argv)
    try:
        generar(Path(a.salida), a.con_fuga, a.perfil)
    except OSError:
        print("Error: no se pudo escribir en la carpeta de salida", file=sys.stderr)
        return 1
    print(f"Datos inventados escritos: {TOTAL_CONTRATOS} contratos y {2 * TOTAL_CONTRATOS} cuotas" + (" (con fuga en cuotas)" if a.con_fuga else ""))
    return 0


if __name__ == "__main__":
    sys.exit(main())
