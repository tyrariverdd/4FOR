# Motor de predicción 4FOR

Pone en producción el modelo de riesgo de atraso del notebook. Tiene dos partes:

1. **Pipeline semanal (Python).** Toma los pagos y el GPS de la semana, calcula las variables con las mismas funciones del notebook, puntúa con los dos modelos entrenados, aplica el protocolo de cobranza, vigila la deriva y publica las predicciones.
2. **Worker de Cloudflare (TypeScript).** Sirve esas predicciones al backend con el mismo contrato que `backend/servicio_modelo/servidor.py`. No calcula nada al responder: valida la petición y busca en memoria.

La arquitectura parte de la referencia MLOps del curso (repositorio customer-inteligence) y la adapta para que el backend reciba respuestas en milisegundos:

| Referencia | Motor |
|---|---|
| `src/data`, `src/features`, `src/models` | `motor/fuentes.py`, `motor/variables.py` + `motor/funciones_notebook.py`, `motor/puntuar.py` |
| `dvc.yaml` y `params.yaml` | Iguales: etapas `generar → puntuar → publicar` |
| API FastAPI que carga el modelo y predice en cada petición | Worker que sirve predicciones ya calculadas desde Workers KV, con caché en memoria |
| Métricas de Prometheus (latencia, deriva de entradas) | Encabezado `Server-Timing`, PSI por variable y de la probabilidad, recall cuando llegan las etiquetas (`/v1/monitoreo`) |
| Docker + docker-compose | No hace falta: el Worker corre en Cloudflare y el pipeline en GitHub Actions (o en el servidor de la empresa) |
| Pruebas con pytest | pytest (fuga temporal, contrato, generador, paridad con el notebook) y vitest (rutas, validaciones, integración con el conector real del backend, latencia) |

```
pagos + GPS de la semana ──► generar ──► puntuar ──────────────► publicar ──► Workers KV ──► Worker ──► backend
  (sintetica | archivos | api)    variables del notebook     convertidor del backend        /v1/predict
                                  modelos de artefactos/     claves versionadas             /v1/predict-cuotas
                                  protocolo de cobranza      «actual» al final              /health, /v1/contratos, /v1/cuotas
                                  deriva y desempeño                                         /v1/monitoreo
```

## Mismo cálculo que el notebook

- `motor/funciones_notebook.py` se copia del notebook con `scripts/extraer_del_notebook.py`. Solo copia funciones y constantes de reglas, nunca celdas que cargan datos. Si el notebook cambia, se vuelve a extraer.
- Los modelos y su ficha salen de la sección 17 del notebook: `artefactos/modelo_contrato.joblib` (CatBoost, 27 variables), `artefactos/modelo_cuota.joblib` (KAN aditiva B-spline, 21 variables) y `artefactos/ficha.json`.
- **Paridad comprobada:** con los datos reales, el motor reproduce las probabilidades de los dos entregables (`tests/test_paridad.py`; diferencia máxima 0,00000003, solo se corre en local con `MOTOR_DATOS_REALES`).

## Cortes de cada nivel y regla de datos_hasta

Cada corrida parte de una foto de los datos al domingo `fecha_datos`. Las funciones del notebook cortan cada dato en su fecha, así que una sola foto sirve para los dos niveles:

- **Nivel contrato** (como el Entregable 1): corte = `fecha_datos`, con pagos y GPS hasta ese día.
- **Nivel cuota** (como el Entregable 2): pagos hasta `fecha_datos − 7` y GPS de cada cuota hasta el día anterior a su vencimiento, como mucho `fecha_datos`. Se publica con `fecha_corte = fecha_datos`, así que el backend valida sin cambios: `datos_hasta ≤ fecha_corte` y `datos_hasta < vencimiento`.

`tests/test_fuga.py` lo prueba: calcula las variables del mismo corte con la foto del día D y con la del día D+7. Si alguna función mirara datos posteriores al corte, o GPS desde el vencimiento, la semana extra las cambiaría. Son idénticas.

## Fuentes de datos

Solo cambia `corrida.fuente` en `params.yaml`:

| Fuente | Uso | Qué entrega |
|---|---|---|
| `sintetica` | Demo (por defecto) | Mundo sintético calibrado con ids `DEMO-`, los únicos que acepta el backend desplegado (`DATOS=ficticios`) |
| `archivos` | Exportación semanal de la empresa | El Excel de cuotas y pagos y la tabla diaria de GPS, en el formato del reto |
| `api` | Producción | Sistema de cobranzas y API del rastreador por HTTP (plantilla en `motor/fuentes.py`: completar `MAPEO_CUOTAS`, `MAPEO_GPS` y las variables de entorno) |

## Datos sintéticos

El generador (`motor/sintetico.py`) crea contratos ficticios semana a semana. Cada uno tiene su propia propensión al atraso y su propio nivel de uso y de señal. Todo se calibra con `artefactos/calibracion.json`, que solo tiene estadísticas agregadas de la población real: cuantiles con los extremos recortados al 1 % y 99 %, proporciones y correlaciones. No tiene filas, códigos ni fechas de clientes.

- **Atraso:** la parte persistente del atraso y la variabilidad entre contratos se ajustan por momentos simulados, para reproducir la variabilidad real del atraso dentro de cada contrato. Los días de atraso siguen la distribución real por cuantiles.
- **Uso y señal:** km, viajes, horas en movimiento, silencios y caídas de señal de toda la flota siguen la distribución real. El uso de la semana previa a un vencimiento se mueve con el atraso de esa cuota, con la correlación real, que es débil, como encontró el notebook.
- **Estabilidad:** es determinista. Una semana nueva no cambia las anteriores (`tests/test_sintetico.py`).

Parecido con los datos reales (`python -m motor validar-sintetico`, mismos cortes que el entrenamiento):

| Nivel | Variables del modelo con PSI < 0,1 | PSI de la probabilidad | Tasa de atraso sintética | Recall top 20 % en sintético | Recall top 20 % real (corte reservado) |
|---|---|---|---|---|---|
| Contrato | 25 de 27 | 0,05 | 26,9 % | 0,52 | 0,619 |
| Cuota | 18 de 21 | 0,03 | 13,5 % | 0,58 | 0,736 |

Las variables y las probabilidades tienen la misma distribución que en los datos reales. Hay dos diferencias conocidas:

- **Recall más bajo con etiquetas sintéticas.** El generador no reproduce todas las relaciones reales entre el historial y el atraso.
- **Menos mora que en el corte real.** El mundo sintético es estacionario, y los datos reales empeoraron durante el periodo: la tasa de atraso pasó de 24 % a 29,5 % entre el 6 sep y el 11 oct. Al 1 nov, el 28 % de los contratos reales tenía una cuota con 7+ días de atraso; en el sintético es el 9 %. Por eso, frente al corte real, el monitoreo marca deriva en las variables de mora, aunque la probabilidad se mantiene estable (PSI 0,09 en contratos y 0,03 en cuotas). En las alertas sintéticas pesa menos el caso «Atraso grande».

**Por eso la calidad del modelo se mide con datos reales en el notebook, y el monitoreo publica las dos cifras por separado** (`referencia_entrenamiento` y `desempeno_corte_etiquetado`). La demo muestra el flujo y la latencia, no la calidad del modelo.

Se probó imponer que las cuotas se cierren en orden (como en el 98,7 % de los pares reales) para reproducir las rachas de atraso. Las rachas quedaron más fuertes que las reales y el parecido empeoró, así que no se usa.

## Monitoreo

`salida/monitoreo.json`, también en `GET /v1/monitoreo`, contiene:

- **Deriva:** PSI de cada variable del modelo y de la probabilidad frente al último corte real puntuado (1 nov) y frente a los cortes de entrenamiento. PSI < 0,1 es estable, de 0,1 a 0,25 es moderado y > 0,25 es fuerte.
- **Desempeño:** la etiqueta de un corte se conoce 21 días después. Cada corrida mide el recall en el 20 % de mayor riesgo y el PR-AUC del corte de hace 21 días.
- **Casos del protocolo** entre las alertas de la semana.

**Hallazgo del monitoreo:** frente a los cortes de entrenamiento, los datos reales del 1 nov ya muestran deriva fuerte en las variables que dependen del largo de la historia (tendencia del atraso PSI 2,9, variabilidad 1,3, cuotas desde el último atraso 0,8). Los cortes de entrenamiento empiezan con 1 a 6 semanas de historia y el corte de la predicción tiene 9. Por eso la referencia principal es el corte real del 1 nov. En producción, con la historia completa de la empresa, conviene reentrenar con cortes de historia comparable.

## Latencia

- **En el Worker:** un lote de 100 contratos se resuelve en ~1 ms (`Server-Timing`). La primera consulta de un isolate lee KV, unos 15 ms en local; las siguientes se resuelven en memoria.
- **De punta a punta por HTTP:** con `wrangler dev` en una máquina de 2 núcleos ocupada, p50 de 8 ms y p99 de 22 ms por lote de 100 (`scripts/medir_latencia.mjs`). El backend espera hasta 30 s por lote.
- **Comparación:** calcular las variables, puntuar y medir el desempeño de 500 contratos y 870 cuotas toma ~8 s. Eso se hace una vez por semana, no en cada consulta.

## Uso en local

```bash
cd motor
pip install --extra-index-url https://download.pytorch.org/whl/cpu -r requirements.txt
python -m motor semana --fecha-datos 2026-11-29   # o: dvc repro
python -m pytest -q tests
cd worker && npm ci && npm test
npm run kv:local && npm run dev                    # Worker en http://127.0.0.1:8787 (clave en .dev.vars)
```

## Despliegue (una vez, con la cuenta de Cloudflare del equipo)

```bash
cd motor/worker
npx wrangler login
npx wrangler kv namespace create DATOS     # copiar el id en wrangler.jsonc
npx wrangler secret put MODELO_API_KEY     # 12+ caracteres; la misma clave va al backend
npx wrangler deploy                        # https://motor-4for.<cuenta>.workers.dev
cd .. && python -m motor semana && cd worker && npm run publicar
```

En GitHub (Settings → Secrets → Actions), agregar `CLOUDFLARE_API_TOKEN` (con permisos de Workers Scripts y Workers KV Storage) y `CLOUDFLARE_ACCOUNT_ID`. Desde ahí, `.github/workflows/motor-semanal.yml` corre cada lunes y `motor-despliegue.yml` despliega cuando cambia el Worker.

**Conectar el backend:** `MODELO_MODO=api`, `MODELO_API_URL=https://motor-4for.<cuenta>.workers.dev` y `npx wrangler secret put MODELO_API_KEY` con la misma clave. Después, `POST /api/v1/integracion/actualizar` trae el catálogo y publica las corridas de los dos niveles. Como los dos Workers están en la misma cuenta, también se pueden unir con un service binding.

## Producción en la empresa

- **Fuente:** `api` o `archivos`, corriendo en la infraestructura de la empresa. Los datos reales no pasan por GitHub ni por servicios no autorizados. El backend se configura con `DATOS=reales` según su README.
- **Reentrenamiento mensual:** `python -m motor entrenar --notebook modelo_riesgo_atraso.ipynb --datos CARPETA` corre el notebook con las fechas de los datos nuevos (variables `HACK_FECHA_DATOS`, `HACK_PRIMER_CORTE`, …). Compara el retador con el vigente en el corte reservado del retador. El retador reemplaza al vigente solo si no pierde más de 0,02 de recall en ningún nivel. En modo `buscar` repite la búsqueda de hiperparámetros, en una máquina grande.
- **Revisión humana:** las acciones siguen siendo gestiones de cobranza que una persona aprueba antes de ejecutarlas.
