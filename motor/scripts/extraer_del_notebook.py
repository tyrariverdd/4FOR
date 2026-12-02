#!/usr/bin/env python3
"""Copia del notebook del modelo las funciones que calculan variables, etiquetas y el protocolo de cobranza.

El motor no reescribe esas funciones: las toma del notebook para que entrenamiento y producción calculen
exactamente lo mismo. Solo copia definiciones (funciones y constantes de reglas), nunca celdas que cargan datos.

Uso: python scripts/extraer_del_notebook.py RUTA/modelo_riesgo_atraso.ipynb [--salida motor/funciones_notebook.py]
"""

from __future__ import annotations

import argparse
import ast
import json
import sys
from pathlib import Path

FUNCIONES = [
    "preparar_cuotas", "cargar_cuotas", "estado_pagos_al_corte", "etiqueta", "contratos_en_mora",
    "adaptar_tabla_repo", "cargar_vehiculo_dia", "dias_desde_quincena", "features_pagos",
    "_pendiente_relativa", "_resumen_ventana", "features_gps", "agregar_interacciones",
    "construir_snapshot", "filas_cuota", "_num", "protocolo_cobranza", "gps_antes_de_vencer",
]
CONSTANTES = [
    "REGLAS", "UMBRAL_DIA_TRABAJADO_KM", "MIN_HORAS_SENAL_DIA", "DIAS_MORA", "COLUMNAS", "ESQUEMA_VD",
    "FEATS_CUOTA", "UMBRAL_ATRASO_GRANDE", "UMBRAL_HIST_BUENO", "UMBRAL_INESTABLE", "KM_DETENIDO",
]
# Valores que cambian en cada corrida: los fija motor/variables.py antes de llamar a las funciones
DE_LA_CORRIDA = [
    "cuotas", "contratos", "vd", "USAR_GPS", "ULTIMO_DIA_GPS", "FECHA_DATOS", "INICIO_GPS",
    "GPS_E2_INICIO", "GPS_E2_FIN", "DIAS_GPS_EXTRA", "KM_BAJO",
]

CABECERA = '''"""Funciones copiadas del notebook del modelo por scripts/extraer_del_notebook.py. No editar a mano.

Notebook de origen: {origen}
Los valores de cada corrida ({de_la_corrida}) los fija motor/variables.py.
"""
# fmt: off
import math
import os
from pathlib import Path

import numpy as np
import pandas as pd

{vacios}
'''


def extraer(ruta_nb: Path) -> str:
    nb = json.loads(ruta_nb.read_text(encoding="utf-8"))
    constantes: dict[str, str] = {}
    funciones: dict[str, str] = {}
    for celda in nb["cells"]:
        if celda["cell_type"] != "code":
            continue
        fuente = "".join(celda["source"])
        if fuente.lstrip().startswith(("%", "!")):
            continue
        arbol = ast.parse(fuente)
        for nodo in arbol.body:
            if isinstance(nodo, ast.FunctionDef) and nodo.name in FUNCIONES:
                funciones[nodo.name] = ast.get_source_segment(fuente, nodo)
            elif isinstance(nodo, ast.Assign) and len(nodo.targets) == 1 and isinstance(nodo.targets[0], ast.Name) \
                    and nodo.targets[0].id in CONSTANTES:
                constantes[nodo.targets[0].id] = ast.get_source_segment(fuente, nodo)
    faltan = [n for n in FUNCIONES if n not in funciones] + [n for n in CONSTANTES if n not in constantes]
    if faltan:
        raise SystemExit(f"No se encontraron en el notebook: {', '.join(faltan)}")
    vacios = "\n".join(f"{n} = None" for n in DE_LA_CORRIDA)
    partes = [CABECERA.format(origen=ruta_nb.name, de_la_corrida=", ".join(DE_LA_CORRIDA), vacios=vacios)]
    partes += [constantes[n] for n in CONSTANTES]
    partes += [funciones[n] for n in FUNCIONES]
    codigo = "\n\n".join(partes) + "\n"
    compile(codigo, "funciones_notebook.py", "exec")
    return codigo


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("notebook", type=Path)
    p.add_argument("--salida", type=Path, default=Path(__file__).resolve().parent.parent / "motor" / "funciones_notebook.py")
    a = p.parse_args()
    a.salida.write_text(extraer(a.notebook), encoding="utf-8")
    print(f"Escrito {a.salida} ({len(FUNCIONES)} funciones, {len(CONSTANTES)} constantes)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
