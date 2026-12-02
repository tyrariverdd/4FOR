"""Con los datos reales (solo en local), el motor reproduce las probabilidades de los dos entregables.

Se salta si no está MOTOR_DATOS_REALES: carpeta con el Excel del reto, gps_diario.parquet y los dos CSV entregados.
"""
import contextlib
import io
import os
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

from motor import funciones_notebook as fn
from motor import variables as V

CARPETA = os.environ.get("MOTOR_DATOS_REALES")
pytestmark = pytest.mark.skipif(not CARPETA, reason="sin datos reales (MOTOR_DATOS_REALES)")


def test_reproduce_los_entregables(ficha, modelos):
    d = Path(CARPETA)
    cu = fn.cargar_cuotas(next(d.glob("*.xlsx")))
    with contextlib.redirect_stdout(io.StringIO()):
        f1 = V.preparar(cu, d / "gps_diario.parquet", "2026-11-01", ficha)
        x1 = V.contratos(f1)
        f2 = V.preparar(cu, d / "gps_diario.parquet", "2026-11-08", ficha)
        x2 = V.cuotas(f2)
    p1 = pd.Series(modelos["contrato"]["modelo"].predict_proba(x1[modelos["contrato"]["variables"]])[:, 1], index=x1["id_contrato"])
    e1 = pd.read_csv(d / "predicciones_contrato.csv").set_index("codigo_cliente")["probabilidad"]
    np.testing.assert_allclose(p1.reindex(e1.index).round(6), e1, atol=1e-6)
    idx = pd.MultiIndex.from_arrays([x2["id_contrato"], x2["n_cuota"]])
    p2 = pd.Series(modelos["cuota"]["modelo"].predict_proba(x2[modelos["cuota"]["variables"]])[:, 1], index=idx)
    e2 = pd.read_csv(d / "predicciones_cuota.csv").set_index(["codigo_cliente", "n_cuota"])["probabilidad"]
    np.testing.assert_allclose(p2.reindex(e2.index).round(6), e2, atol=1e-6)
