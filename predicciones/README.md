# Predicciones de los entregables

Generadas por el notebook del modelo (repo de datos del equipo) con los datos del reto: pagos al 1 nov 2026 y, solo en el Entregable 2, GPS hasta el 8 nov.

| Archivo | Unidad | Filas | Columnas | Modelo | Recall en el 20 % de mayor riesgo (corte reservado del 11 oct) |
|---|---|---|---|---|---|
| `predicciones_contrato.csv` | Contrato | 492 | `codigo_cliente`, `fecha_corte`, `probabilidad` | CatBoost, 27 variables | 0,619 (máximo posible 0,678) |
| `predicciones_cuota.csv` | Cuota que vence del 2 al 15 nov, de clientes sin mora al 1 nov | 702 | `codigo_cliente`, `n_cuota`, `fecha_esperada`, `probabilidad` | KAN aditiva B-spline, 21 variables | 0,736 |

**Qué es `probabilidad`:**
- En `predicciones_contrato.csv`, la probabilidad de que el contrato tenga alguna cuota que venza en los 14 días siguientes al 1 nov y llegue a 7 o más días de atraso.
- En `predicciones_cuota.csv`, la probabilidad de que esa cuota llegue a 7 o más días de atraso. El GPS de cada cuota llega hasta el día anterior a su vencimiento, como mucho el 8 nov.

Los archivos solo tienen el código anonimizado que entregó la empresa, la fecha y la probabilidad. No tienen datos de pagos ni de GPS.
