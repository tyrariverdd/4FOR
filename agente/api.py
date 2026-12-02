"""API minima del agente para el backend (Richard) y el frontend (Taira).

Instalar (una vez):   pip install fastapi uvicorn
Ejecutar:             uvicorn api:app --port 8000
Documentacion:        http://localhost:8000/docs   (se abre en el navegador, ya viene lista)

GET  /gestiones                 -> gestiones ya generadas (filtros: ?prioridad=alta&accion=PROPONER_FECHA_PAGO)
GET  /gestiones/{id_contrato}   -> la gestion de un contrato
POST /gestion                   -> genera una gestion nueva a partir de UNA alerta (fila de alertas.parquet, como JSON)
Los datos son confidenciales: la API corre solo en local y no se publica en internet.
"""
import json
from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware

from agente import Agente

app = FastAPI(title="Agente de gestion de cobranzas")
app.add_middleware(CORSMiddleware, allow_origins=["http://localhost:3000", "http://localhost:5173", "http://127.0.0.1:5500"],
                   allow_methods=["*"], allow_headers=["*"])
agente = Agente()
RUTA = Path("data/gestiones_por_contrato.json")


def _cargar() -> list[dict]:
    if not RUTA.exists():
        raise HTTPException(404, f"No encuentro {RUTA}. Genera primero las gestiones con ejecutar_agente.py")
    return json.loads(RUTA.read_text(encoding="utf-8"))


@app.get("/salud")
def salud():
    return {"ok": True, "modelos": [p.nombre for p in agente.cadena]}


@app.get("/gestiones")
def gestiones(prioridad: str | None = None, accion: str | None = None):
    datos = _cargar()
    if prioridad:
        datos = [g for g in datos if g.get("prioridad") == prioridad]
    if accion:
        datos = [g for g in datos if g.get("accion_codigo") == accion]
    return sorted(datos, key=lambda g: g.get("probabilidad", 0), reverse=True)


@app.get("/gestiones/{id_contrato}")
def una_gestion(id_contrato: str):
    for g in _cargar():
        if g.get("id_contrato") == id_contrato:
            return g
    raise HTTPException(404, "Contrato sin gestion")


@app.post("/gestion")
def nueva_gestion(alerta: dict):
    return agente.gestionar(alerta)
