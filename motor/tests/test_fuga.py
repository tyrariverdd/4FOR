"""Sin fuga temporal: lo que pasa después de un corte no cambia ninguna variable ni probabilidad de ese corte.

Se compara la foto de los datos al día D con la foto al día D+7 (una semana más de pagos y GPS) y se calculan
las variables del mismo corte con ambas. Deben ser idénticas. Si alguna función mirara datos posteriores al corte
(o, en cuotas, GPS desde el vencimiento), la semana extra las cambiaría.
"""
import contextlib
import io

import numpy as np
import pandas as pd

from motor import variables as V
from tests.conftest import FECHA, foto_sintetica


def _iguales(a: pd.DataFrame, b: pd.DataFrame, claves):
    a = a.sort_values(claves).reset_index(drop=True)
    b = b.sort_values(claves).reset_index(drop=True)
    assert list(a[claves].itertuples(index=False)) == list(b[claves].itertuples(index=False))
    num = [c for c in a.columns if pd.api.types.is_numeric_dtype(a[c])]
    np.testing.assert_allclose(a[num].to_numpy(float), b[num].to_numpy(float), equal_nan=True)


def test_contrato_no_mira_despues_del_corte(calibracion, ficha, modelos, tmp_path):
    _, f0 = foto_sintetica(calibracion, ficha, FECHA, tmp_path)
    with contextlib.redirect_stdout(io.StringIO()):
        x0 = V.contratos(f0)
    _, f1 = foto_sintetica(calibracion, ficha, FECHA + pd.Timedelta(days=7), tmp_path)
    with contextlib.redirect_stdout(io.StringIO()):
        x1 = V.contratos(f1, corte=FECHA)
    _iguales(x0, x1, ["id_contrato"])
    m = modelos["contrato"]
    p0 = m["modelo"].predict_proba(x0.sort_values("id_contrato")[m["variables"]])[:, 1]
    p1 = m["modelo"].predict_proba(x1.sort_values("id_contrato")[m["variables"]])[:, 1]
    np.testing.assert_allclose(p0, p1)


def test_cuota_no_usa_gps_desde_el_vencimiento(calibracion, ficha, modelos, tmp_path):
    _, f0 = foto_sintetica(calibracion, ficha, FECHA, tmp_path)
    with contextlib.redirect_stdout(io.StringIO()):
        x0 = V.cuotas(f0)
    _, f1 = foto_sintetica(calibracion, ficha, FECHA + pd.Timedelta(days=7), tmp_path)
    with contextlib.redirect_stdout(io.StringIO()):
        x1 = V.cuotas(f1, corte=f0.corte_cuota)
    # En la foto D+7, el GPS de las cuotas llega hasta min(vencimiento - 1, D): igual que en la foto D
    _iguales(x0, x1, ["id_contrato", "n_cuota"])
    assert (x0["fin_gps"] < x0["fecha_venc"]).all()
    assert (x0["fin_gps"] <= f0.gps_hasta).all()
