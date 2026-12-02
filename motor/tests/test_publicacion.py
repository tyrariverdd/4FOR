"""La publicación cumple las reglas que valida el backend antes de aceptar una corrida."""
import contextlib
import copy
import io
import json

import pandas as pd

from motor import publicar as B
from motor import puntuar as P
from tests.conftest import FECHA, RAIZ, foto_sintetica


def test_publicacion_cumple_el_contrato(calibracion, ficha, modelos, tmp_path):
    c, foto = foto_sintetica(calibracion, ficha, FECHA, tmp_path, n=60, historia=10)
    params = json.loads(json.dumps(__import__("yaml").safe_load((RAIZ / "params.yaml").read_text(encoding="utf-8"))))
    params["publicacion"]["convertidor"] = str(RAIZ.parent / "backend" / "scripts")
    with contextlib.redirect_stdout(io.StringIO()):
        res = P.puntuar(foto, modelos, ficha, tmp_path / "p", 0.2)
    pub = B.construir(tmp_path / "p", c, FECHA, ficha, params, {"puntuacion": res})
    fc = pub["estado"]["niveles"]["cuota"]["fecha_corte"]
    assert pub["estado"]["niveles"]["contrato"]["fecha_corte"] == fc == FECHA.date().isoformat()
    assert all(x["id_contrato"].startswith("DEMO-") for x in pub["contratos"])
    venc = {q["id_cuota"]: q["fecha_vencimiento"] for q in pub["cuotas"]}
    assert {q["id_cuota"] for q in pub["cuotas"]} == {p["id_cuota"] for p in pub["predicciones_cuota"]}
    for p in pub["predicciones_contrato"] + pub["predicciones_cuota"]:
        assert 0 <= p["probabilidad"] <= 1
        i = p["indicadores"]
        if i["pagos_a_tiempo"] is not None and i["pagos_evaluados"] is not None:
            assert i["pagos_a_tiempo"] <= i["pagos_evaluados"]
        if i["dias_observados"] is not None and p["dias_con_senal"] is not None:
            assert p["dias_con_senal"] <= i["dias_observados"]
        assert i["dias_sin_movimiento"] is None or i["dias_sin_movimiento"] >= 0
    for p in pub["predicciones_cuota"]:
        assert p["datos_hasta"] <= fc and p["datos_hasta"] < venc[p["id_cuota"]]
    assert pub["cabecera_contrato"]["datos_hasta"] <= pub["cabecera_contrato"]["fecha_corte"]
    info = B.escribir(copy.deepcopy(pub), tmp_path / "kv", 4)
    lote = json.loads((tmp_path / "kv" / "kv_datos.json").read_text(encoding="utf-8"))
    assert all(x["key"].startswith(f"v/{info['version']}/") for x in lote)


def test_hash_igual_al_del_worker():
    # Mismos valores que fnv1a() en worker/src/almacen.ts
    assert B.fnv1a("") == 0x811C9DC5
    assert B.fnv1a("DEMO-0001") == B.fnv1a("DEMO-0001")
    assert B.fnv1a("a") == 0xE40C292C
