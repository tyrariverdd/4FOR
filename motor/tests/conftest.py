import contextlib
import io
import json
import sys
from pathlib import Path

import pandas as pd
import pytest

RAIZ = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(RAIZ))

from motor import puntuar as P  # noqa: E402
from motor import variables as V  # noqa: E402
from motor.sintetico import MundoSintetico  # noqa: E402

FECHA = pd.Timestamp("2026-11-29")


@pytest.fixture(scope="session")
def ficha():
    return json.loads((RAIZ / "artefactos" / "ficha.json").read_text(encoding="utf-8"))


@pytest.fixture(scope="session")
def calibracion():
    return json.loads((RAIZ / "artefactos" / "calibracion.json").read_text(encoding="utf-8"))


@pytest.fixture(scope="session")
def modelos():
    return P.cargar_modelos(RAIZ / "artefactos")


def foto_sintetica(cal, ficha, fecha, tmp: Path, n=80, historia=52):
    c, g = MundoSintetico(cal, n_contratos=n, semilla=7, semanas_historia=historia).generar(fecha)
    ruta = tmp / f"gps_{fecha.date()}.parquet"
    g.to_parquet(ruta, index=False)
    with contextlib.redirect_stdout(io.StringIO()):
        foto = V.preparar(c, ruta, fecha, ficha)
    return c, foto
