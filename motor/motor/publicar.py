"""Convierte la puntuación en lo que sirve el Worker, con el mismo convertidor que usa el backend.

1. scripts/convertir_modelo.py del backend (perfil notebook) arma catálogo, indicadores, evidencias y
   datos_hasta, y rechaza la corrida si algún dato llega al vencimiento o pasa la fecha de corte.
2. Se completan dos indicadores que el convertidor deja vacíos (días sin movimiento y variación del día de pago)
   y el estado de cada cuota a la fecha de los datos.
3. Se escriben las claves para Workers KV, agrupadas en fragmentos por hash del id. Todas llevan la versión de
   la corrida; la clave «actual» apunta a la versión vigente y se escribe al final, así el cambio es atómico.
"""

from __future__ import annotations

import hashlib
import json
import sys
from argparse import Namespace
from pathlib import Path

import pandas as pd


def fnv1a(texto: str) -> int:
    """Mismo hash que worker/src/fragmentos.ts."""
    h = 0x811C9DC5
    for b in texto.encode("utf-8"):
        h ^= b
        h = (h * 0x01000193) & 0xFFFFFFFF
    return h


def _convertidor(ruta: Path):
    sys.path.insert(0, str(ruta.resolve()))
    import convertir_modelo as cm  # noqa: E402

    return cm


def _args(cm, nivel, salida, fecha_corte, gps_hasta, version, modelo_id, umbral, ventana):
    a = Namespace(
        features=str(salida / f"senales_{nivel}.parquet"), predicciones=str(salida / f"predicciones_{nivel}.csv"),
        nivel=nivel, fecha_corte=fecha_corte, modelo_usa_gps="si", version=version, modelo_id=modelo_id,
        umbral_dias=umbral, ventana_dias=ventana, col_contrato="id_contrato", col_cuota="n_cuota", col_fecha="fecha_vencimiento",
        features_col_contrato=None, features_col_cuota=None, features_col_fecha=None, prefijo_demo=None,
        perfil="notebook", gps_hasta=gps_hasta if nivel == "cuota" else None,
    )
    cm.resolver_columnas(a)
    return a


def construir(salida: Path, cuotas: pd.DataFrame, fecha_datos: pd.Timestamp, ficha: dict, params: dict, monitoreo: dict) -> dict:
    cm = _convertidor(Path(params["publicacion"]["convertidor"]))
    reglas = ficha["reglas"]
    fecha = fecha_datos.date().isoformat()
    version = f"{ficha['version']}.{fecha}"
    modelo_id = params["publicacion"]["modelo_id"]
    res = {}
    for nivel in ("contrato", "cuota"):
        a = _args(cm, nivel, salida, fecha, fecha, version, modelo_id, reglas["umbral_atraso_dias"], reglas["horizonte_dias"])
        r = cm.construir(a)
        if r.fugas:
            raise SystemExit(f"Posible fuga temporal en {r.fugas} filas del nivel {nivel}: no se publica nada")
        res[nivel] = r

    # Indicadores que el convertidor deja vacíos, desde el protocolo (datos hasta el corte de cada nivel)
    pc = pd.read_parquet(salida / "protocolo_contrato.parquet").set_index("id_contrato")
    pq = pd.read_parquet(salida / "protocolo_cuota.parquet")
    pq["id_cuota"] = pq["id_contrato"] + "-C" + pq["n_cuota"].astype(int).astype(str)
    pq = pq.set_index("id_cuota")
    for nivel, prot, clave in (("contrato", pc, "id_contrato"), ("cuota", pq, "id_cuota")):
        for p in res[nivel].corrida["archivo"]["predicciones"]:
            fila = prot.loc[p[clave]]
            ind = p["indicadores"]
            if pd.notna(fila["dias_sin_movimiento"]):
                ind["dias_sin_movimiento"] = int(fila["dias_sin_movimiento"])
            if pd.notna(fila["variacion_dias_pago"]):
                ind["variacion_dias_pago"] = round(float(fila["variacion_dias_pago"]), 2)

    # Estado de cada cuota a la fecha de los datos
    c = cuotas.copy()
    c["id_cuota"] = c["id_contrato"] + "-C" + c["n_cuota"].astype(int).astype(str)
    fc = pd.to_datetime(c["fecha_completa"])
    estado = pd.Series("pendiente", index=c.index)
    estado[c["comentario"].fillna("").eq("Refinanciada")] = "refinanciada"
    estado[fc.notna() & (fc <= fecha_datos)] = "pagada"
    estado = dict(zip(c["id_cuota"], estado))
    catalogo_cuotas = [{**q, "estado": estado.get(q["id_cuota"], "pendiente")} for q in res["cuota"].cuotas]

    contrato, cuota = res["contrato"].corrida["archivo"], res["cuota"].corrida["archivo"]
    return {
        "version": version,
        "estado": {"estado": "ok", "modelo_id": modelo_id, "version": version,
                   "niveles": {"contrato": {"disponible": True, "fecha_corte": contrato["fecha_corte"], "total": len(contrato["predicciones"])},
                               "cuota": {"disponible": True, "fecha_corte": cuota["fecha_corte"], "total": len(cuota["predicciones"])}}},
        "cabecera_contrato": {k: v for k, v in contrato.items() if k != "predicciones"},
        "cabecera_cuota": {k: v for k, v in cuota.items() if k != "predicciones"},
        "contratos": res["contrato"].contratos,
        "cuotas": catalogo_cuotas,
        "predicciones_contrato": contrato["predicciones"],
        "predicciones_cuota": cuota["predicciones"],
        "monitoreo": monitoreo,
    }


def escribir(pub: dict, carpeta: Path, n_fragmentos: int) -> dict:
    """Escribe la publicación como archivos (servidor local y pruebas) y como lote para Workers KV."""
    carpeta.mkdir(parents=True, exist_ok=True)
    v = pub["version"]
    frag = {"contrato": [{} for _ in range(n_fragmentos)], "cuota": [{} for _ in range(n_fragmentos)]}
    for p in pub["predicciones_contrato"]:
        frag["contrato"][fnv1a(p["id_contrato"]) % n_fragmentos][p["id_contrato"]] = p
    for p in pub["predicciones_cuota"]:
        frag["cuota"][fnv1a(p["id_cuota"]) % n_fragmentos][p["id_cuota"]] = p
    vencimientos = {q["id_cuota"]: q["fecha_vencimiento"] for q in pub["cuotas"]}
    claves = {
        f"v/{v}/estado": pub["estado"],
        f"v/{v}/cabecera/contrato": pub["cabecera_contrato"],
        f"v/{v}/cabecera/cuota": pub["cabecera_cuota"],
        f"v/{v}/catalogo/contratos": {"contratos": pub["contratos"]},
        f"v/{v}/catalogo/cuotas": {"cuotas": pub["cuotas"]},
        f"v/{v}/vencimientos": vencimientos,
        f"v/{v}/monitoreo": pub["monitoreo"],
    }
    for nivel, partes in frag.items():
        for i, parte in enumerate(partes):
            claves[f"v/{v}/pred/{nivel}/{i}"] = parte
    actual = {"version": v, "fragmentos": n_fragmentos}
    lote = [{"key": k, "value": json.dumps(val, ensure_ascii=False, separators=(",", ":"), allow_nan=False)} for k, val in claves.items()]
    (carpeta / "kv_datos.json").write_text(json.dumps(lote, ensure_ascii=False), encoding="utf-8")
    (carpeta / "kv_actual.json").write_text(json.dumps([{"key": "actual", "value": json.dumps(actual)}]), encoding="utf-8")
    # Archivos legibles para el servidor local y para revisar
    (carpeta / "publicacion.json").write_text(json.dumps({"actual": actual, "claves": claves}, ensure_ascii=False), encoding="utf-8")
    huella = hashlib.sha256((carpeta / "kv_datos.json").read_bytes()).hexdigest()[:12]
    return {"version": v, "claves": len(claves) + 1, "bytes": (carpeta / "kv_datos.json").stat().st_size, "huella": huella}
