"""Línea de comandos del motor.

  python -m motor semana [--fecha-datos AAAA-MM-DD]   corrida completa: generar, puntuar y publicar
  python -m motor generar | puntuar | publicar        etapas por separado (las usa dvc.yaml)
  python -m motor calibrar --cuotas X.xlsx --gps Y.parquet --fecha-datos 2026-11-01   (solo con datos reales, en local)
  python -m motor validar-sintetico                   compara variables sintéticas con la referencia del entrenamiento
  python -m motor entrenar --notebook N.ipynb --datos CARPETA   reentrena con el notebook (champion/challenger)
"""

from __future__ import annotations

import argparse
import contextlib
import io
import json
import sys
import time
from pathlib import Path

import pandas as pd
import yaml

RAIZ = Path(__file__).resolve().parent.parent


def _params() -> dict:
    return yaml.safe_load((RAIZ / "params.yaml").read_text(encoding="utf-8"))


def _ficha(p) -> dict:
    return json.loads((RAIZ / p["artefactos"]["carpeta"] / "ficha.json").read_text(encoding="utf-8"))


def _silencio():
    return contextlib.redirect_stdout(io.StringIO())


def generar(p, fecha=None) -> Path:
    from . import fuentes
    fecha = pd.Timestamp(fecha) if fecha else fuentes.fecha_de_datos(p)
    c, g = fuentes.cargar(p, fecha, RAIZ)
    d = RAIZ / "salida" / "datos"
    d.mkdir(parents=True, exist_ok=True)
    c.to_parquet(d / "cuotas.parquet", index=False)
    g.to_parquet(d / "gps_diario.parquet", index=False)
    (d / "meta.json").write_text(json.dumps({"fecha_datos": str(fecha.date()), "fuente": p["corrida"]["fuente"],
                                             "cuotas": len(c), "contratos": int(c["id_contrato"].nunique()), "dias_gps": len(g)}), encoding="utf-8")
    print(f"Datos al {fecha.date()} ({p['corrida']['fuente']}): {c['id_contrato'].nunique()} contratos, {len(c)} cuotas, {len(g)} filas de GPS")
    return d


def puntuar(p) -> dict:
    from . import puntuar as P
    from . import variables as V
    d = RAIZ / "salida" / "datos"
    meta = json.loads((d / "meta.json").read_text(encoding="utf-8"))
    ficha = _ficha(p)
    modelos = P.cargar_modelos(RAIZ / p["artefactos"]["carpeta"])
    t0 = time.time()
    with _silencio():
        foto = V.preparar(pd.read_parquet(d / "cuotas.parquet"), d / "gps_diario.parquet", meta["fecha_datos"], ficha)
        resumen = P.puntuar(foto, modelos, ficha, RAIZ / "salida" / "puntuacion", p["corrida"]["pct_alerta"])
        pasado = P.desempeno_pasado(foto, modelos, p["corrida"]["pct_alerta"], ficha["reglas"]["horizonte_dias"] + ficha["reglas"]["umbral_atraso_dias"])
    mon = {"fecha_datos": meta["fecha_datos"], "fuente": meta["fuente"], "modelo_version": ficha["version"],
           "puntuacion": resumen, "desempeno_corte_etiquetado": pasado,
           "referencia_entrenamiento": {n: ficha[n]["metricas_corte_reservado"] for n in ("contrato", "cuota")},
           "segundos": round(time.time() - t0, 1)}
    (RAIZ / "salida" / "monitoreo.json").write_text(json.dumps(mon, indent=1, ensure_ascii=False, default=float), encoding="utf-8")
    for n in ("contrato", "cuota"):
        r, dsp = resumen[n], pasado[n]
        print(f"{n}: {r['filas']} filas · PSI máx {r['deriva']['psi_max']} · PSI probabilidad {r['deriva']['psi_probabilidad']}"
              + (f" · recall top 20 % del corte {dsp['fecha_corte']}: {dsp.get('recall_top20')}" if "recall_top20" in dsp else ""))
    return mon


def publicar(p) -> dict:
    from . import publicar as B
    d = RAIZ / "salida" / "datos"
    meta = json.loads((d / "meta.json").read_text(encoding="utf-8"))
    ficha = _ficha(p)
    mon = json.loads((RAIZ / "salida" / "monitoreo.json").read_text(encoding="utf-8"))
    pub = B.construir(RAIZ / "salida" / "puntuacion", pd.read_parquet(d / "cuotas.parquet"), pd.Timestamp(meta["fecha_datos"]), ficha, p, mon)
    info = B.escribir(pub, RAIZ / p["publicacion"]["carpeta"], p["publicacion"]["fragmentos"])
    print(f"Publicación {info['version']}: {info['claves']} claves, {info['bytes'] / 1024:.0f} KB")
    return info


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="python -m motor", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="etapa", required=True)
    s = sub.add_parser("semana"); s.add_argument("--fecha-datos")
    s = sub.add_parser("generar"); s.add_argument("--fecha-datos")
    sub.add_parser("puntuar"); sub.add_parser("publicar")
    s = sub.add_parser("calibrar"); s.add_argument("--cuotas", required=True); s.add_argument("--gps", required=True); s.add_argument("--fecha-datos", required=True)
    s = sub.add_parser("validar-sintetico"); s.add_argument("--fecha-datos", default=None)
    s = sub.add_parser("entrenar"); s.add_argument("--notebook", required=True); s.add_argument("--datos", required=True)
    a = ap.parse_args(argv)
    p = _params()
    if a.etapa in ("semana", "generar"):
        generar(p, a.fecha_datos)
        if a.etapa == "semana":
            puntuar(p)
            publicar(p)
    elif a.etapa == "puntuar":
        puntuar(p)
    elif a.etapa == "publicar":
        publicar(p)
    elif a.etapa == "calibrar":
        from .calibrar import ajustar_persistencia, calibrar, guardar
        with _silencio():
            cal = ajustar_persistencia(calibrar(Path(a.cuotas), Path(a.gps), pd.Timestamp(a.fecha_datos)))
        guardar(cal, RAIZ / p["sintetica"]["calibracion"])
        print("Calibración guardada en", p["sintetica"]["calibracion"])
    elif a.etapa == "validar-sintetico":
        from .validar import validar
        validar(p, _ficha(p), RAIZ, a.fecha_datos)
    elif a.etapa == "entrenar":
        from .entrenar import entrenar
        entrenar(p, Path(a.notebook), Path(a.datos), RAIZ)
    return 0


if __name__ == "__main__":
    sys.exit(main())
