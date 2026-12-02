"""¿Los datos sintéticos se parecen a los reales? Evidencia con las mismas herramientas del monitoreo.

Para cada nivel compara las variables de los modelos en el mundo sintético con los deciles del entrenamiento real
guardados en la ficha (PSI), la tasa de atraso y cómo ordena el modelo real a los contratos sintéticos. No mide la
calidad del modelo: esa se mide con datos reales en el notebook (corte reservado).
"""

from __future__ import annotations

import contextlib
import io
import json
import tempfile
from pathlib import Path

import numpy as np
import pandas as pd

from . import monitoreo
from . import puntuar as P
from . import variables as V
from .sintetico import MundoSintetico


def validar(params: dict, ficha: dict, raiz: Path, fecha_datos=None) -> dict:
    p = params["sintetica"]
    cal = json.loads((raiz / p["calibracion"]).read_text(encoding="utf-8"))
    fecha = pd.Timestamp(fecha_datos or cal["fecha_datos"])
    mundo = MundoSintetico(cal, n_contratos=p["n_contratos"], semilla=p["semilla"], inicio=p["inicio"], prefijo=p["prefijo_ids"],
                           semanas_historia=52)  # historia completa para reconstruir varios cortes
    c, g = mundo.generar(fecha)
    modelos = P.cargar_modelos(raiz / params["artefactos"]["carpeta"])
    gap = ficha["reglas"]["horizonte_dias"] + ficha["reglas"]["umbral_atraso_dias"]
    cortes = list(pd.date_range(pd.Timestamp(p["inicio"]) + pd.Timedelta(days=6), fecha - pd.Timedelta(days=gap), freq="7D"))
    with tempfile.TemporaryDirectory() as tmp, contextlib.redirect_stdout(io.StringIO()):
        ruta = Path(tmp) / "gps.parquet"
        g.to_parquet(ruta, index=False)
        foto = V.preparar(c, ruta, fecha, ficha)
        Xc = pd.concat([V.contratos(foto, True, k) for k in cortes], ignore_index=True)
        Xc = Xc[Xc["y"].notna()]
        cortes_q = [k for k in cortes if k + pd.Timedelta(days=14 + 7) <= fecha]
        Xq = pd.concat([V.cuotas(foto, True, k) for k in cortes_q], ignore_index=True)
    out = {"fecha_datos": str(fecha.date()), "cortes": [str(k.date()) for k in cortes]}
    for nivel, X in (("contrato", Xc), ("cuota", Xq)):
        m = modelos[nivel]
        prob = m["modelo"].predict_proba(X[m["variables"]])[:, 1]
        der = monitoreo.deriva(ficha[nivel], X, prob)
        por_corte = [monitoreo.desempeno(X.loc[X["fecha_corte"] == k, "y"], prob[(X["fecha_corte"] == k).to_numpy()],
                                         params["corrida"]["pct_alerta"]) for k in sorted(X["fecha_corte"].unique())]
        rec = [d["recall_top20"] for d in por_corte if "recall_top20" in d]
        out[nivel] = {
            "filas": int(len(X)), "tasa_atraso_sintetica": round(float(X["y"].mean()), 4),
            "psi_probabilidad": der["detalle"]["frente_entrenamiento"]["psi_probabilidad"],
            "psi_por_variable": der["detalle"]["frente_entrenamiento"]["psi_variables"],
            "variables_psi_menor_0_1": int(sum(1 for v in der["detalle"]["frente_entrenamiento"]["psi_variables"].values() if v is not None and v < 0.1)),
            "variables_total": len(der["detalle"]["frente_entrenamiento"]["psi_variables"]),
            "recall_top20_sintetico_promedio": round(float(np.mean(rec)), 4) if rec else None,
            "recall_top20_real_corte_reservado": ficha[nivel]["metricas_corte_reservado"].get("recall_top20"),
        }
        print(f"{nivel}: {out[nivel]['variables_psi_menor_0_1']}/{out[nivel]['variables_total']} variables con PSI < 0,1 · "
              f"PSI de la probabilidad {out[nivel]['psi_probabilidad']} · tasa de atraso {out[nivel]['tasa_atraso_sintetica']:.1%} · "
              f"recall top 20 % sintético {out[nivel]['recall_top20_sintetico_promedio']} (real: {out[nivel]['recall_top20_real_corte_reservado']:.3f})")
    destino = raiz / "salida" / "validacion_sintetico.json"
    destino.parent.mkdir(parents=True, exist_ok=True)
    destino.write_text(json.dumps(out, indent=1, ensure_ascii=False), encoding="utf-8")
    return out
