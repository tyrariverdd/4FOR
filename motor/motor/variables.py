"""Variables de una corrida con las mismas funciones del notebook (motor/funciones_notebook.py).

Una corrida parte de una foto de los datos al día `fecha_datos` (domingo):
  - nivel contrato: corte = fecha_datos, con pagos y GPS hasta ese día (como el Entregable 1);
  - nivel cuota: pagos hasta fecha_datos - dias_gps_extra y GPS hasta fecha_datos, para las cuotas que vencen
    en las dos semanas siguientes a ese corte (como el Entregable 2: el GPS de cada cuota llega hasta el día
    anterior a su vencimiento). El backend recibe fecha_corte = fecha_datos, así que datos_hasta nunca la supera.
Las funciones del notebook cortan cada dato en su fecha, así que una sola foto sirve para los dos niveles.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

import pandas as pd

from . import funciones_notebook as fn


@dataclass
class Foto:
    fecha_datos: pd.Timestamp
    corte_contrato: pd.Timestamp
    corte_cuota: pd.Timestamp
    gps_hasta: pd.Timestamp


def preparar(cuotas: pd.DataFrame, ruta_gps: Path, fecha_datos, ficha: dict) -> Foto:
    """Deja listas las variables globales que usan las funciones del notebook."""
    fecha_datos = pd.Timestamp(fecha_datos).normalize()
    extra = int(ficha["dias_gps_extra"])
    c = cuotas.copy()
    for col in ("fecha_venc", "fecha_primer_pago", "fecha_completa"):
        c[col] = pd.to_datetime(c[col])
    c["comentario"] = c["comentario"].fillna("")
    c = c.sort_values(["id_contrato", "n_cuota"]).reset_index(drop=True)
    fn.cuotas = fn.preparar_cuotas(c)
    fn.contratos = fn.cuotas.drop_duplicates("id_contrato").set_index("id_contrato")["code"]
    fn.FECHA_DATOS = fecha_datos
    fn.INICIO_GPS = pd.Timestamp("1900-01-01")
    fn.GPS_E2_FIN = fecha_datos
    fn.GPS_E2_INICIO = fecha_datos - pd.Timedelta(days=extra - 1)
    fn.DIAS_GPS_EXTRA = extra
    fn.KM_BAJO = ficha["protocolo"]["km_bajo"]
    fn.vd = fn.cargar_vehiculo_dia(ruta_gps) if ruta_gps is not None and Path(ruta_gps).exists() else None
    fn.USAR_GPS = fn.vd is not None
    fn.ULTIMO_DIA_GPS = fn.vd["fecha"].max() if fn.USAR_GPS else None
    return Foto(fecha_datos, fecha_datos, fecha_datos - pd.Timedelta(days=extra), fecha_datos)


def contratos(foto: Foto, con_etiqueta=False, corte=None) -> pd.DataFrame:
    return fn.construir_snapshot(corte or foto.corte_contrato, con_etiqueta=con_etiqueta)


def cuotas(foto: Foto, con_etiqueta=False, corte=None) -> pd.DataFrame:
    return fn.filas_cuota(corte or foto.corte_cuota, con_etiqueta=con_etiqueta)
