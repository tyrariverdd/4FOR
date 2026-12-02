# Modelo de riesgo de atraso

En `modelo_riesgo_atraso.ipynb` está todo el modelo en un solo notebook. Las salidas son las de la corrida que generó los dos entregables.

El notebook cubre:
- datos de pagos y GPS;
- variables y selección de variables;
- búsqueda de hiperparámetros de 9 modelos: logística, LightGBM, XGBoost, CatBoost, MLP, MLP con cabeza KAN, KAN aditiva B-spline y Chebyshev, y KAN de 2 capas;
- validación temporal sin fuga;
- prueba del aporte del GPS, con el mismo modelo sin GPS y con un GPS barajado;
- explicaciones (incluidas las fórmulas de la KAN);
- alertas con el protocolo de cobranza.

Las predicciones entregadas están en [`../predicciones/`](../predicciones/README.md).

Siguiendo las indicaciones de Millennium, el notebook no muestra filas de los archivos de insumo ni datos crudos de la API. No incluye el token ni los archivos del reto.

## Archivos

| Archivo | Qué es |
|---|---|
| `modelo_riesgo_atraso.ipynb` | Notebook ejecutado |
| `busqueda_modelos.py` | Modelos (incluidas las KAN y las MLP) y búsqueda en paralelo con Optuna; el notebook lo usa |
| `mejores_parametros.json` | Hiperparámetros elegidos en la búsqueda. Con este archivo, el notebook reproduce los entregables sin volver a buscar |
| `requirements_modelo.txt` | Dependencias |
| `08_extraer_gps.py`, `09_unir_gps.py`, `config.py` | Descarga del GPS desde la API y tabla diaria por unidad (sin coordenadas) |

## Reproducir los entregables

Hay que colocar en esta carpeta `cuotas_pagos.xlsx`, `plantilla_predicciones.csv` y `plantilla_predicciones_cuota.csv`. Son los archivos del reto y no se versionan.

1. GPS del 31 ago al 8 nov, todas las unidades. El token se pide en la consola y no queda guardado:
   ```powershell
   $secure = Read-Host "Token Millennium" -AsSecureString
   $env:MILLENNIUM_KEY = [System.Net.NetworkCredential]::new("", $secure).Password
   python 08_extraer_gps.py --workers 24
   python 09_unir_gps.py --permitir-faltantes
   Remove-Item Env:\MILLENNIUM_KEY
   ```
   La unidad TIVFSN2879 no respondió en la semana del 2 al 8 nov; `--permitir-faltantes` la deja como días sin señal.

2. Notebook con los hiperparámetros guardados (unos 20 minutos en una PC normal):
   ```powershell
   pip install -r requirements_modelo.txt
   jupyter nbconvert --to notebook --execute modelo_riesgo_atraso.ipynb --output-dir data --ExecutePreprocessor.timeout=-1
   ```
   Esto genera en `entrega/` los archivos `predicciones_contrato.csv` (492 contratos), `predicciones_cuota.csv` (702 cuotas), `alertas_contrato.csv` y `alertas_cuota.csv`. En `artefactos/` deja los modelos que usa el motor.

**Reproducibilidad:** las redes se entrenan con semillas fijas y un solo hilo, así que en la misma máquina el resultado es idéntico. Entre máquinas distintas, las probabilidades de las redes pueden variar en centésimas: en una comprobación coincidieron 139 de las 141 alertas por cuota.

**Volver a buscar hiperparámetros:** con `HACK_MODO=buscar`, Optuna corre en paralelo, un proceso por núcleo, durante `PRESUPUESTO_MIN` minutos. La búsqueda original usó una instancia de 61 núcleos y tomó unos 80 minutos.
