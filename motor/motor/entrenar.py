"""Reentrenamiento mensual con el mismo notebook del modelo (champion/challenger).

1. Corre el notebook con los datos nuevos (formato del reto) y las fechas de esos datos por variables de entorno.
   En modo «buscar» repite la búsqueda de hiperparámetros (máquina grande); en «reproducir» reajusta con los
   hiperparámetros guardados. La sección 17 del notebook deja los artefactos del retador en una carpeta aparte.
2. Compara retador y vigente en el corte reservado del retador (ninguno de los dos lo vio al entrenar).
3. El retador reemplaza al vigente solo si su recall en el 20 % de mayor riesgo no cae más que la tolerancia
   en ninguno de los dos niveles. Si no, se conserva el vigente y se informa.
Se corre donde están los datos reales (servidor de Millennium), nunca con los datos en servicios no autorizados.
"""

from __future__ import annotations

import contextlib
import io
import json
import os
import shutil
import time
from pathlib import Path

import pandas as pd

from . import fuentes
from . import monitoreo
from . import puntuar as P
from . import variables as V


def _correr_notebook(notebook: Path, datos: Path, salida: Path, modo: str, fecha_datos: pd.Timestamp) -> None:
    import nbformat
    from nbclient import NotebookClient

    entorno = {
        "HACK_DATA_DIR": str(datos.resolve()), "HACK_MODO": modo, "HACK_OUT_DIR": str((salida / "entrega").resolve()),
        "HACK_ARTEFACTOS_DIR": str((salida / "artefactos").resolve()), "HACK_FECHA_DATOS": str(fecha_datos.date()),
        "HACK_BUSQUEDA_DIR": str((salida / "busqueda").resolve()),
    }
    os.environ.update(entorno)
    nb = nbformat.read(notebook, as_version=4)
    NotebookClient(nb, timeout=6 * 3600, kernel_name="python3", resources={"metadata": {"path": str(notebook.parent.resolve())}}).execute()


def _recall_en(artefactos: Path, foto: V.Foto, corte: pd.Timestamp, pct: float) -> dict:
    modelos = P.cargar_modelos(artefactos)
    out = {}
    X = V.contratos(foto, con_etiqueta=True, corte=corte)
    X = X[X["y"].notna()]
    out["contrato"] = monitoreo.desempeno(X["y"], modelos["contrato"]["modelo"].predict_proba(X[modelos["contrato"]["variables"]])[:, 1], pct)
    Xq = V.cuotas(foto, con_etiqueta=True, corte=corte)
    out["cuota"] = monitoreo.desempeno(Xq["y"], modelos["cuota"]["modelo"].predict_proba(Xq[modelos["cuota"]["variables"]])[:, 1], pct)
    return out


def entrenar(params: dict, notebook: Path, datos: Path, raiz: Path) -> dict:
    e = params["entrenamiento"]
    vigente = raiz / params["artefactos"]["carpeta"]
    trabajo = raiz / "salida" / f"reentrenamiento_{time.strftime('%Y%m%d_%H%M')}"
    trabajo.mkdir(parents=True, exist_ok=True)
    p = dict(params, corrida=dict(params["corrida"], fuente="archivos"), archivos=dict(params["archivos"], carpeta=str(datos)))
    fecha = fuentes.fecha_de_datos(p)
    _correr_notebook(notebook, datos, trabajo, e["modo"], fecha)
    retador = trabajo / "artefactos"
    ficha_r = json.loads((retador / "ficha.json").read_text(encoding="utf-8"))
    corte = pd.Timestamp(ficha_r["ultimo_corte_etiquetado"])
    c, g = fuentes.cargar(p, fecha, raiz)
    ruta_g = trabajo / "gps.parquet"
    g.to_parquet(ruta_g, index=False)
    with contextlib.redirect_stdout(io.StringIO()):
        foto = V.preparar(c, ruta_g, fecha, ficha_r)
        r_vig = _recall_en(vigente, foto, corte, params["corrida"]["pct_alerta"])
    r_ret = {n: ficha_r[n]["metricas_corte_reservado"] for n in ("contrato", "cuota")}
    gana = all(r_ret[n]["recall_top20"] >= r_vig[n].get("recall_top20", 0) - e["tolerancia_recall"] for n in r_ret)
    informe = {"corte_comparacion": str(corte.date()), "vigente": r_vig, "retador": r_ret, "reemplaza": gana}
    if gana:
        respaldo = raiz / "salida" / f"artefactos_anteriores_{time.strftime('%Y%m%d_%H%M')}"
        shutil.copytree(vigente, respaldo)
        for f in ("modelo_contrato.joblib", "modelo_cuota.joblib", "ficha.json"):
            shutil.copy2(retador / f, vigente / f)
    (trabajo / "informe.json").write_text(json.dumps(informe, indent=1, ensure_ascii=False, default=float), encoding="utf-8")
    print(("El retador reemplaza al vigente" if gana else "Se conserva el modelo vigente"), "·", json.dumps(informe, default=float)[:400])
    return informe
