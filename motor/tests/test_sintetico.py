"""El mundo sintético es determinista, no reescribe el pasado y respeta la calibración."""
import numpy as np
import pandas as pd

from motor.sintetico import MundoSintetico
from tests.conftest import FECHA


def test_determinista_y_sin_reescribir_el_pasado(calibracion):
    m = MundoSintetico(calibracion, n_contratos=40, semilla=3, semanas_historia=52)
    a, ga = m.generar(FECHA)
    b, gb = m.generar(FECHA)
    pd.testing.assert_frame_equal(a, b)
    c, gc = m.generar(FECHA + pd.Timedelta(days=7))
    # Lo que ya se veía al día D sigue igual una semana después
    c_vista = c[c["fecha_venc"] <= FECHA + pd.Timedelta(days=14)].copy()
    for col in ("fecha_primer_pago", "fecha_completa"):
        c_vista[col] = c_vista[col].where(c_vista[col] <= FECHA)
    cols = ["id_contrato", "n_cuota", "fecha_venc", "fecha_primer_pago", "fecha_completa"]
    pd.testing.assert_frame_equal(a[cols].reset_index(drop=True), c_vista[cols].reset_index(drop=True))
    pd.testing.assert_frame_equal(ga.reset_index(drop=True), gc[gc["fecha"] <= FECHA].reset_index(drop=True))


def test_ids_ficticios_y_atraso_calibrado(calibracion):
    c, _ = MundoSintetico(calibracion, n_contratos=300, semilla=5).generar(FECHA, con_gps=False)
    assert c["id_contrato"].str.match(r"^DEMO-\d{4}$").all()
    r = c[c["fecha_venc"] <= FECHA - pd.Timedelta(days=21)]
    atraso = r["dias_atraso"].fillna(999)
    real = np.asarray(calibracion["pagos"]["atraso_cuantiles"])
    q = np.linspace(0, 1, len(real))
    for p in (0.25, 0.5, 0.75, 0.9):
        assert abs(np.quantile(atraso, p) - np.interp(p, q, real)) <= 2
