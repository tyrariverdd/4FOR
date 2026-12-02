"""Lee las alertas del equipo de datos y genera data/gestiones.json y data/gestiones.csv.
Uso:  python ejecutar_agente.py --top 200
      python ejecutar_agente.py --entrada fichas_ejemplo.json --top 5
Por cuota: --entrada datos\\alertas.parquet | Por contrato: --entrada datos\\alertas_contrato.parquet
Respeta los limites de uso gratuitos: pausa entre llamadas y reintenta las que cayeron a reglas locales.
"""
import argparse, json, time
from pathlib import Path
import pandas as pd
from agente import Agente

ap = argparse.ArgumentParser()
ap.add_argument("--entrada", default="data/alertas_contrato.parquet")
ap.add_argument("--top", type=int, default=20)
ap.add_argument("--salida", default="data")
ap.add_argument("--pausa", type=float, default=3.0, help="segundos entre llamadas al LLM (evita el error 429)")
ap.add_argument("--reintentos", type=int, default=3, help="pasadas extra para las que cayeron a reglas locales")
a = ap.parse_args()

ent = Path(a.entrada)
df = (pd.read_json(ent) if ent.suffix == ".json"
      else pd.read_csv(ent) if ent.suffix == ".csv" else pd.read_parquet(ent))
df = df[df["top20"]] if "top20" in df else df
filas = [f.to_dict() for _, f in df.sort_values("probabilidad", ascending=False).head(a.top).iterrows()]

agente = Agente()
salida = []


def mostrar(g):
    print(f"{g['id_contrato']:>10} | {g['modelo_usado']:<34} | {g['latencia_ms']:>5} ms | {g['accion_codigo']}", flush=True)


for fila in filas:
    g = agente.gestionar(fila)
    salida.append(g)
    mostrar(g)
    if g["modelo_usado"] != "reglas_locales":
        time.sleep(a.pausa)

for n in range(a.reintentos):
    pend = [i for i, g in enumerate(salida) if g["modelo_usado"] == "reglas_locales"]
    if not pend:
        break
    print(f"\nReintento {n + 1}/{a.reintentos}: {len(pend)} alertas cayeron a reglas locales. Espero 30 s...", flush=True)
    time.sleep(30)
    for i in pend:
        g = agente.gestionar(filas[i])
        if g["modelo_usado"] != "reglas_locales":
            salida[i] = g
            mostrar(g)
            time.sleep(a.pausa)

ia = sum(g["modelo_usado"] != "reglas_locales" for g in salida)
print(f"\nResueltas con IA: {ia} de {len(salida)} | con reglas locales: {len(salida) - ia}")
out = Path(a.salida); out.mkdir(exist_ok=True)
(out / "gestiones.json").write_text(json.dumps(salida, ensure_ascii=False, indent=2), encoding="utf-8")
pd.DataFrame(salida).drop(columns=["intentos", "tokens", "senales_clave"]).to_csv(
    out / "gestiones.csv", index=False, encoding="utf-8-sig")
print("Guardado data/gestiones.json y data/gestiones.csv")
