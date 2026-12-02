"""Une los CSV diarios en una sola tabla y resume la cobertura."""
import sys
from concurrent.futures import ThreadPoolExecutor
import pandas as pd
from datetime import timedelta
from config import DATA, cargar_codigos, cargar_codigos_plantilla_cuota

DIARIO = DATA / "diario"
archivos = sorted(DIARIO.rglob("*.csv"))
if not archivos:
    raise SystemExit("No hay CSV en data/diario. Corre primero 08_extraer_gps.py")

unidades = sorted(cargar_codigos())
unidades_cuota = cargar_codigos_plantilla_cuota()
semana_nueva = pd.Timestamp("2026-11-02")
faltantes_nueva = [
    unidad for unidad in unidades_cuota
    if not (DIARIO / unidad / f"{semana_nueva:%Y%m%d}.csv").exists()
]
if faltantes_nueva:
    mensaje = (
        f"Falta la semana GPS del 2 al 8 de noviembre para {len(faltantes_nueva)} unidades: "
        + ", ".join(faltantes_nueva[:10]) + (" ..." if len(faltantes_nueva) > 10 else "")
    )
    if "--permitir-faltantes" not in sys.argv:
        raise SystemExit(
            mensaje + "\nCorre primero: python 08_extraer_gps.py --ultimas 1 --solo-cuotas"
            "\nSi una unidad sigue fallando tras reintentar, une las demas con: "
            "python 09_unir_gps.py --permitir-faltantes"
        )
    # Esas unidades quedan como dias SIN SENAL (tiene_datos = 0); el modelo no usa GPS
    # para la probabilidad, solo para el contexto de las alertas.
    print("AVISO:", mensaje)

def leer(f):
    df = pd.read_csv(f)
    df["unidad"] = f.parent.name
    return df

# Lectura en paralelo: son ~5 000 archivos pequeños y leerlos uno por uno toma varios minutos
with ThreadPoolExecutor(max_workers=16) as ex:
    leidos = list(ex.map(leer, archivos))
partes = [df for df in leidos if not df.empty]
vacios = len(leidos) - len(partes)

print("Archivos unidad-semana:", len(archivos), "| sin ningun registro:", vacios)
if not partes:
    raise SystemExit("Todos los archivos vienen vacios.")

g = pd.concat(partes, ignore_index=True)
g["fecha"] = pd.to_datetime(g["fecha"])
g = g.drop_duplicates(["unidad", "fecha"], keep="last").sort_values(["unidad", "fecha"])
if "tiene_datos" not in g.columns:
    g["tiene_datos"] = 1

# Rejilla completa unidad x semana x dia. Los dias sin archivo quedan como SIN SENAL,
# no como observaciones con cero kilometros ni horas.
grilla = []
lunes_inicio = pd.Timestamp("2026-08-31")
semanas = [lunes_inicio + timedelta(days=7 * k) for k in range(10)]
for unidad in unidades:
    for lunes in semanas:
        for offset in range(7):
            grilla.append({"unidad": unidad, "fecha": lunes + pd.Timedelta(days=offset)})
grid = pd.DataFrame(grilla).merge(g, on=["unidad", "fecha"], how="left")
sin_archivo = grid["tiene_datos"].isna()
for c in g.columns:
    if c not in ("unidad", "fecha"):
        grid[c] = grid[c].fillna(0)
grid["tiene_datos"] = grid["tiene_datos"].astype(int)
grid["seg_silencio"] = grid["seg_silencio"].fillna(0)
grid.loc[sin_archivo, "seg_silencio"] = 86400
g = grid
g["semana_iso"] = g["fecha"].dt.isocalendar().week.astype(int)

print("Unidades con datos:", g["unidad"].nunique())
print("Filas unidad-dia:", len(g))
print("\nUnidades con datos por semana ISO:\n", g.groupby("semana_iso")["unidad"].nunique())
print("\nResumen por unidad-dia (km, horas en movimiento, frenados):")
print(g.assign(h_mov=g["seg_mov"] / 3600)[["km", "h_mov", "n_frenado", "n_manipulacion"]].describe().round(1))
print("\nDias con silencio > 2 h:", int((g["seg_silencio"] > 7200).sum()))

g.to_parquet(DATA / "gps_diario.parquet", index=False)
print("\nGuardado en data/gps_diario.parquet")
