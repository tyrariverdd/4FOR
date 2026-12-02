#!/usr/bin/env python3
"""Genera una publicación sintética pequeña (120 contratos DEMO-) para las pruebas del Worker.

Uso: python scripts/fixture_worker.py [--fecha-datos 2026-11-29]
Escribe worker/test/fixtures/publicacion.json. Solo datos sintéticos.
"""

import argparse
import copy
import json
import sys
from pathlib import Path

RAIZ = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(RAIZ))

import motor.__main__ as cli  # noqa: E402


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--fecha-datos", default="2026-11-29")
    a = ap.parse_args()
    p = copy.deepcopy(cli._params())
    p["corrida"]["fuente"] = "sintetica"
    p["sintetica"]["n_contratos"] = 120
    p["publicacion"]["carpeta"] = "salida/fixture"
    p["publicacion"]["fragmentos"] = 4
    cli.generar(p, a.fecha_datos)
    cli.puntuar(p)
    cli.publicar(p)
    pub = json.loads((RAIZ / "salida" / "fixture" / "publicacion.json").read_text(encoding="utf-8"))
    destino = RAIZ / "worker" / "test" / "fixtures" / "publicacion.json"
    destino.parent.mkdir(parents=True, exist_ok=True)
    destino.write_text(json.dumps(pub, ensure_ascii=False), encoding="utf-8")
    print("Fixture:", destino, f"({destino.stat().st_size / 1024:.0f} KB)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
