# Backend: cobranza preventiva

API que anticipa qué contratos y cuotas pueden atrasarse, explica el motivo y propone una gestión que una persona de cobranzas revisa antes de actuar.

Corre en Cloudflare Workers con TypeScript, Hono y D1. Incluye datos de demostración, de modo que todo el flujo se puede probar sin información real.

```text
Navegador → Vercel (reenvía /api/*) → Worker ─┬→ D1
                                              ├→ Modelo  (simulado | API | archivo)
                                              └→ Agente  (simulado | cadena de proveedores | plantilla)
```

## Qué hace

1. **Predice** el riesgo de atraso por contrato y por cuota.
2. **Prioriza** los casos y marca el porcentaje de mayor riesgo.
3. **Explica** el motivo con reglas configurables y evidencias del modelo.
4. **Propone** una gestión y redacta el mensaje; un verificador revisa cifras, acciones y textos.
5. **Registra** lo que decide la persona: aprobar, editar o descartar. El sistema no envía mensajes por su cuenta.

## Inicio rápido

Requiere Node 22 o superior.

```powershell
npm install
Copy-Item .dev.vars.example .dev.vars
npm run dev
```

- API: `http://localhost:8787/api`
- Documentación OpenAPI: `http://localhost:8787/api/openapi.json`
- Usuario y clave de demostración: los de `.dev.vars`

| Comando | Para qué |
|---|---|
| `npm test` | Pruebas automáticas |
| `npm run check` | Revisión de tipos |
| `npm run build` | Empaqueta sin desplegar |
| `npm run db:local` | Aplica las migraciones a la base local |

Al actualizar desde una versión anterior, aplica las migraciones y crea corridas nuevas de ambos niveles: cada cambio de reglas deja las corridas anteriores como `desactualizada`.

## Recorrido de ejemplo

1. `POST /api/v1/sesion` con `{"usuario","clave"}`: deja una cookie `HttpOnly`.
2. `POST /api/v1/corridas` con `{"fecha_corte":"2026-06-15"}` y otra con `{"fecha_corte":"2026-06-15","nivel":"cuota"}`.
3. `GET /api/v1/contratos?solo_alertas=true` y `GET /api/v1/contratos/DEMO-001`.
4. `POST /api/v1/contratos/DEMO-001/analisis`: propuesta de gestión.
5. `POST /api/v1/contratos/DEMO-001/decisiones` con `{"analisis_id":"…","tipo":"aprobar"}`.
6. `GET /api/v1/export.csv?nivel=contrato` o `nivel=cuota`.

Cada respuesta indica su `origen`. Los errores tienen la forma `{"error":{"codigo","mensaje","detalle"},"solicitud_id"}`.

## Endpoints

| Método y ruta | Para qué |
|---|---|
| `POST` y `DELETE /api/v1/sesion` | Iniciar y cerrar sesión |
| `POST /api/v1/corridas` | Pide predicciones y las publica. Acepta `nivel` (`contrato` o `cuota`) y un `archivo` de resultados |
| `GET /api/v1/corridas/{id}` | Estado de una corrida |
| `GET /api/v1/contratos` | Lista priorizada, con filtros `solo_alertas` y `motivo` |
| `GET /api/v1/contratos/{id}` | Ficha con evidencias, indicadores, cuotas, análisis y decisiones |
| `POST /api/v1/contratos/importar` | Carga hasta 1000 contratos |
| `GET /api/v1/cuotas` | Lista priorizada de cuotas |
| `POST /api/v1/cuotas/importar` | Carga hasta 1000 cuotas |
| `POST /api/v1/contratos/{id}/analisis` | Propuesta de gestión para revisión |
| `POST /api/v1/contratos/{id}/decisiones` | Decisión de la persona |
| `GET` y `PUT /api/v1/reglas` | Reglas versionadas |
| `GET /api/v1/integracion` | Estado de la conexión con el servicio del modelo |
| `POST /api/v1/integracion/actualizar` | Sincroniza contratos y cuotas y publica las corridas |
| `GET /api/v1/export.csv` | Predicciones en CSV |

La última corrida publicada se lleva **por nivel**: publicar cuotas no reemplaza la de contratos, ni al revés. Una corrida simulada no se exporta salvo con `permitir_mock=true`.

## Cómo se decide el motivo

Se revisa en este orden y gana la primera regla que se cumple:

1. **Atraso grande** (7 días o más): `atraso_grande`.
2. **Falla de señal** (señal menos de la mitad del tiempo): `sin_senal`. La falta de señal no se interpreta como inactividad, así que no se evalúan uso ni movimiento.
3. **Vehículo detenido** (la mayoría de la semana con menos de 5 km al día): `unidad_detenida`.
4. **Km bajos** (menos del 60 % de su uso previo): `menos_trabajo`.
5. **Fechas de pago inestables** (variación del atraso de 5 días o más): `pagos_irregulares`.
6. **Atraso o historial de pagos malo**: `trabaja_pero_se_atrasa`.
7. **Ninguna de las anteriores**: `sin_alerta`.

Un dato ausente nunca activa su regla. Si un caso queda en alerta sin una causa clara, se marca `riesgo_por_revisar` para revisión humana. Los umbrales siguen el protocolo de cobranza del equipo de datos (`motor/artefactos/ficha.json`); están en `GET /api/v1/reglas` y se pueden cambiar sin tocar el código. Buen pagador: como mucho 25 % de cuotas con atraso grave.

## Cómo se elige la acción

| Motivo | Gestión propuesta |
|---|---|
| Trabaja normal, pero se atrasa | Recordatorio; si continúa, proponer otra fecha |
| Trabaja menos | Evaluar pagos fraccionados |
| Vehículo detenido | Consultar si hay avería; luego, evaluar una pausa |
| Falla de señal | Buen pagador: solo revisión técnica, sin contacto. Si no: recordatorio, o gestor con atraso grande |
| Pagos irregulares | Revisión humana |
| Atraso grande | Gestor asignado |

- Solo se contacta a quien está en alerta o tiene atraso.
- Sin atraso, no se vuelve a escribir antes de `dias_entre_mensajes`.
- Cambio de fecha, pago fraccionado y pausa llevan `requiere_autorizacion`; sus mensajes no prometen nada.
- Una pausa exige un comentario con la confirmación de la persona.
- Si una acción deja de corresponder, el análisis se reemplaza y la aprobación anterior se rechaza con 409.

Solo las cuotas `pendiente` pueden quedar en alerta. Una cuota refinanciada no se trata como impaga.

## Conexión con el modelo

Tres vías, todas con la misma validación:

| Vía | Cuándo usarla |
|---|---|
| **API** (`MODELO_MODO=api`) | El modelo publica `POST /v1/predict` y `POST /v1/predict-cuotas` |
| **Servicio local** | El modelo genera archivos y `servicio_modelo/` los publica por HTTP |
| **Archivo** | Se envían los resultados en `POST /api/v1/corridas` |

Formato de intercambio: [petición](docs/ejemplos/modelo-peticion.json) y [respuesta](docs/ejemplos/modelo-respuesta.json) por contrato; [petición](docs/ejemplos/modelo-cuotas-peticion.json) y [respuesta](docs/ejemplos/modelo-cuotas-respuesta.json) por cuota.

- Lotes de hasta 100 elementos y respuesta en menos de 30 s.
- La respuesta debe contener exactamente lo pedido, con los mismos parámetros.
- Cada predicción puede traer `indicadores`; con ellos, el backend calcula el motivo.
- **Control de fuga temporal:** cada cuota declara `datos_hasta`, que debe ser anterior a su vencimiento y no posterior al corte. Si no se cumple, la corrida se rechaza y no se publica nada.

Para probar sin el modelo real: `npm run modelo:falso` y `npx wrangler dev --var MODELO_MODO:api`.

### Servicio local del modelo

`servicio_modelo/servidor.py` lee los archivos de resultados y los publica por HTTP. Escucha solo en `127.0.0.1`, exige `MODELO_API_KEY` y no registra identificadores ni probabilidades. Si un nivel tiene una posible fuga temporal, lo rechaza y mantiene el otro disponible.

Requiere Python 3.10 o superior con `pandas` y `pyarrow`:

```powershell
python -m venv $env:TEMP\venv-modelo
& $env:TEMP\venv-modelo\Scripts\python -m pip install "pandas<3" pyarrow
```

**Demostración** (en la carpeta `backend`, con el entorno virtual activo en cada terminal):

```powershell
# Terminal 1: datos de demostración y servicio
$env:MODELO_API_KEY = "solo-local-modelo"
npm run integracion:demo
npm run integracion:servicio
```
```powershell
# Terminal 2: backend conectado al servicio
npm run dev:integracion
```
```powershell
# Terminal 3: sesión y actualización
$api = "http://127.0.0.1:8787/api/v1"
Invoke-RestMethod "$api/sesion" -Method Post -ContentType "application/json" -Body '{"usuario":"revisor","clave":"solo-local-cambiar"}' -SessionVariable s
Invoke-RestMethod "$api/integracion/actualizar" -Method Post -WebSession $s
```

La clave del servicio debe ser la misma `MODELO_API_KEY` de `.dev.vars`. `python servicio_modelo/generar_demo.py --salida datos/demo --con-fuga` genera datos con fuga temporal para ver el rechazo.

| Síntoma | Causa |
|---|---|
| `conectado: false` con `modelo_sin_conexion` | El servicio no está en marcha o el puerto no coincide |
| `modelo_error` | La clave del backend no coincide con la del servicio |
| `modelo_simulado` | El backend no está en `MODELO_MODO=api` |
| `fuga_temporal` | Hay datos posteriores al vencimiento o al corte |
| `datos_no_permitidos` | En modo demostración solo se aceptan ids `DEMO-*` |

### Perfiles de features

El convertidor y el servicio local aceptan dos formas de tabla de features, que se eligen con `--perfil` o con `"perfil"` en `servicio.json`:

| Perfil | Origen |
|---|---|
| `pipeline` (por defecto) | Salida por lotes del pipeline |
| `notebook` | Tablas de señales exportadas desde el notebook del modelo |

Con el perfil `notebook` se exportan dos parquet, uno por contrato y otro por cuota. Cualquier columna adicional se ignora, y las de GPS pueden faltar o venir vacías.

| Tabla | Columnas |
|---|---|
| Contrato (`senales_contrato.parquet`) | `id_contrato`, `fecha_corte`, `antiguedad_cuotas`, `atraso_actual`, `n_cuotas_abiertas`, `atraso_ultima`, `atraso_prom_4`, `pct_atraso_u_hist`, `pct_atraso_1_hist`, `racha_puntual`, `km_dia_7`, `km_dia_prev`, `dias_trab_7`, `pct_senal_7` (fracción de 0 a 1 de horas con señal en la semana), `ratio_km_7_vs_prev` (1 equivale a igual que antes) |
| Cuota (`senales_cuota.parquet`) | `id_contrato`, `n_cuota`, `fecha_venc`, `fecha_corte`, las mismas columnas de pagos del contrato y, con el GPS anterior al vencimiento, `gps_dias`, `gps_dias_con_senal`, `gps_km_dia`, `gps_silencio_max_h` |

Las predicciones siguen llegando en un CSV con columnas configurables. La `fecha_corte` de cada fila es la fecha de los datos de pagos. En el nivel cuota, `gps_hasta` indica el último día de GPS disponible (inclusive) y no puede ser posterior a la fecha de corte del nivel. Una cuota sin GPS antes del vencimiento (`gps_dias` en 0 o vacío) queda con confianza `baja`. El control de fuga temporal es el mismo del otro perfil.

Exportación desde el notebook, a una carpeta ignorada por Git (por ejemplo `datos/`):

```python
prediccion.to_parquet("datos/senales_contrato.parquet", index=False)
prediccion_c.join(salida_c.filter(regex="^gps_(dias|km|silencio)")).to_parquet("datos/senales_cuota.parquet", index=False)
```

`servicio.json` con el perfil `notebook` (ejemplo en `servicio_modelo/servicio.ejemplo.json`; el del otro perfil está en `servicio.pipeline.ejemplo.json`):

```json
{
  "perfil": "notebook",
  "version": "VERSION-DEL-MODELO",
  "modelo_id": "notebook",
  "modelo_usa_gps": true,
  "contrato": { "features": "senales_contrato.parquet", "predicciones": "predicciones_contrato.csv", "fecha_corte": "AAAA-MM-DD" },
  "cuota": { "features": "senales_cuota.parquet", "predicciones": "predicciones_cuota.csv", "fecha_corte": "AAAA-MM-DD", "gps_hasta": "AAAA-MM-DD" }
}
```

Para ver el flujo completo con datos inventados, usa `npm run integracion:demo-notebook` en lugar de `npm run integracion:demo`. Con el convertidor: `--perfil notebook` y, en el nivel cuota, `--gps-hasta AAAA-MM-DD`.

### Archivo de resultados

`scripts/convertir_modelo.py` transforma los resultados del modelo en los JSON que recibe la API. Se niega a escribir si detecta una posible fuga temporal y solo muestra conteos.

```powershell
& $env:TEMP\venv-modelo\Scripts\python scripts\convertir_modelo.py --features RUTA.parquet --predicciones RUTA.csv --nivel cuota --fecha-corte AAAA-MM-DD --modelo-usa-gps si --version V --salida datos
```

Orden de carga: `contratos.json`, `cuotas.json`, `corrida_contrato.json` y `corrida_cuota.json`. Para no mezclarlos con la demostración, usa una base aparte:

```powershell
npx wrangler d1 migrations apply DB --local --persist-to datos/estado
npx wrangler d1 execute DB --local --persist-to datos/estado --yes --file scripts/quitar-demo.sql
```

## Agente

El agente propone el motivo, la acción y un mensaje para que una persona los revise; nunca ejecuta nada. Con `AGENTE_MODO=api` prueba los proveedores de `AGENTE_CADENA` en orden (por defecto solo `gemini`) y usa la primera propuesta que pasa el verificador. Si un proveedor falla (red, tiempo, límite de uso, error del servicio, respuesta inválida o propuesta rechazada tras una corrección), pasa al siguiente. Si todos fallan, usa la plantilla fija y lo avisa con `origen: plantilla`. Un proveedor sin clave se salta.

| Proveedor | Cómo trabaja | Modelo (variable y valor por defecto) | Secreto |
|---|---|---|---|
| `gemini` | Consulta herramientas (predicción, señal, política) y entrega el análisis | `GEMINI_MODELO` | `GEMINI_API_KEY` |
| `groq` | Un mensaje con el contexto del caso; responde JSON | `AGENTE_MODELO_GROQ` = `openai/gpt-oss-120b` | `GROQ_API_KEY` |
| `deepseek` | Igual que `groq` | `AGENTE_MODELO_DEEPSEEK` = `deepseek-chat` | `DEEPSEEK_API_KEY` |
| `openrouter` | Igual que `groq` | `AGENTE_MODELO_OPENROUTER` = `meta-llama/llama-3.3-70b-instruct:free` | `OPENROUTER_API_KEY` |

Ejemplo: `AGENTE_CADENA=gemini,groq,deepseek`. Un nombre desconocido produce un error de configuración (503). La cadena completa tiene 45 segundos y cada proveedor recibe como máximo 15; no hay reintentos de red ni se siguen redirecciones. Con `groq`, `deepseek` y `openrouter` hay un único reintento en el mismo proveedor, enviando los errores del verificador.

Cada análisis incluye `proveedor` (quién respondió; `null` con el agente simulado o la plantilla) e `intentos` (cada proveedor probado, en orden, con su resultado: `ok`, `sin_clave`, `tiempo_agotado`, `limite_alcanzado`, `error`, `respuesta_invalida`, `rechazada_por_verificador` o `ubicacion_no_soportada`). Cuando se usa la plantilla, `aviso` trae el código de la última falla. Los análisis anteriores se leen con `proveedor: null` e `intentos: []`.

Con `DATOS=reales`, ningún proveedor recibe datos sin `AGENTE_AUTORIZADO_DATOS_REALES=si` (`GEMINI_AUTORIZADO_DATOS_REALES=si` sigue valiendo). Ningún proveedor recibe el identificador del contrato.

Con `AGENTE_PRINCIPAL=equipo` (el valor del despliegue) responde primero el agente de la carpeta `agente/` (`gestionarCaso`). Recibe solo las acciones que permite el protocolo y un identificador aleatorio. Su propuesta pasa por el mismo verificador. Si no responde con IA o su propuesta no pasa, sigue la cadena de `AGENTE_CADENA` como respaldo. En `intentos` aparece como `equipo`. Con `AGENTE_PRINCIPAL=backend` solo se usa la cadena.

La carpeta `agente/` también contiene la versión por lotes en Python.

## Frontend

La página está en `frontend/index.html`. En Vercel el directorio raíz del proyecto es `backend/frontend`, y su `vercel.json` reenvía `/api/*` al Worker. El `vercel.json` de la raíz del repositorio hace lo mismo si el proyecto se publica desde la raíz:

```json
{ "rewrites": [{ "source": "/api/:path*", "destination": "https://cobranza-preventiva-backend.4for-hackcis.workers.dev/api/:path*" }] }
```

- El navegador llama siempre a `/api/...` del mismo dominio, sin CORS.
- Ninguna clave va en variables públicas (`NEXT_PUBLIC_` o `VITE_`).
- Conviene mostrar `origen`, `desactualizada`, `motivo_origen` y `requiere_autorizacion`.

## Despliegue

```powershell
npx wrangler login
npx wrangler d1 create cobranza-preventiva
```

Copia el `database_id` en `wrangler.jsonc` y continúa:

```powershell
npx wrangler d1 migrations apply DB --remote
npx wrangler secret put DEMO_USUARIO
npx wrangler secret put DEMO_CLAVE
npx wrangler secret put SESSION_SECRET
npx wrangler deploy
```

`SESSION_SECRET` debe tener al menos 32 caracteres:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

| Conexión | Variables | Secreto |
|---|---|---|
| Modelo | `MODELO_MODO=api`, `MODELO_API_URL` (https) | `MODELO_API_KEY` |
| Agente | `AGENTE_MODO=api`, `AGENTE_CADENA`, modelos (ver «Agente») | `GEMINI_API_KEY`, `GROQ_API_KEY`, `DEEPSEEK_API_KEY`, `OPENROUTER_API_KEY` |

Un modo mal escrito o un secreto faltante produce un error; el sistema nunca cambia a datos simulados sin avisar. Si ningún proveedor responde, se usa una plantilla marcada como `origen: plantilla`.

El servicio local solo es accesible desde la misma computadora. Un Worker desplegado en la nube se conecta al modelo por una URL https.

## Seguridad y privacidad

- Los datos reales nunca se incluyen en el repositorio: `datos/`, CSV, Excel y parquet están en `.gitignore`.
- En modo demostración (`DATOS=ficticios`) solo se aceptan ids `DEMO-*`; así se configura el despliegue público.
- `DATOS=reales` se usa solo en local y con autorización del dueño de los datos.
- Los proveedores de IA no reciben el identificador del contrato, Gemini no conserva la conversación y ninguno se activa con datos reales sin autorización explícita (`AGENTE_AUTORIZADO_DATOS_REALES`).
- Sesión con cookie `HttpOnly` y `SameSite=Strict`, límite de intentos y claves solo como secretos.
- Al terminar, borra `datos/`, `.wrangler/` y cualquier copia local.

## Diseño

- **Una persona decide siempre.** El sistema propone; no ejecuta gestiones.
- **Publicación atómica.** Una corrida se publica completa o no se publica, y una falla conserva la anterior.
- **Reglas versionadas.** Un cambio de reglas exige una corrida nueva antes de gestionar casos.
- **Cortes en orden.** Los contratos deben tener `fecha_estado` igual o anterior al corte; con varios cortes se publica primero el más antiguo.
- **Evidencias verificadas.** Un mensaje solo puede citar cifras presentes en las evidencias del caso.
