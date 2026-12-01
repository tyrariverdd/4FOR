# Backend: cobranza preventiva

API en Cloudflare Workers (TypeScript, Hono, D1). Funciona con datos ficticios y deja listas las conexiones con el modelo y Gemini. Predice por contrato y por cuota.

```text
Navegador → Vercel (reenvía /api/*) → Worker ─┬→ D1
                                              ├→ Modelo  (mock | api | archivo)
                                              └→ Gemini  (mock | api | plantilla)
```

Con resultados del pipeline por lotes del equipo del modelo hay un paso más, solo en local: ver «Integración con el pipeline de datos».

## Levantarlo en local

Requiere Node 22 o superior.

```powershell
npm install
Copy-Item .dev.vars.example .dev.vars
npm run dev
```

- API: `http://localhost:8787/api`
- Documentación para el frontend: `http://localhost:8787/api/openapi.json`
- Usuario y clave locales: los de `.dev.vars`

Otros comandos: `npm test`, `npm run check` (tipos), `npm run build` (empaqueta sin desplegar). El convertidor local y el servicio del modelo tienen sus propias pruebas de Python (ver «Cargar resultados del modelo» e «Integración con el pipeline de datos»).

**Al actualizar desde una versión anterior:** aplicar las migraciones (`npm run db:local`, o `wrangler d1 migrations apply DB --remote` al desplegar) y crear corridas nuevas de ambos niveles. Las migraciones 0003 y 0004 agregan versiones de reglas nuevas, así que las corridas anteriores quedan `desactualizada`. La 0004 además permite `producto` y `modelo_rastreador` nulos y agrega `n_cuota` a las cuotas (las ficticias lo toman de su sufijo `C1`/`C2`); funciona con la base ya poblada. La 0005 agrega `activo` a contratos y cuotas (todo lo existente queda activo) y no cambia las reglas.

## Primer recorrido

1. `POST /api/v1/sesion` con `{"usuario","clave"}`: deja una cookie `HttpOnly`.
2. `POST /api/v1/corridas` con `{"fecha_corte":"2026-06-15"}` (contratos) y otra con `{"fecha_corte":"2026-06-15","nivel":"cuota"}`.
3. `GET /api/v1/contratos?solo_alertas=true`, `GET /api/v1/cuotas?solo_alertas=true` y `GET /api/v1/contratos/DEMO-001`.
4. `POST /api/v1/contratos/DEMO-001/analisis`: propuesta del agente.
5. `POST /api/v1/contratos/DEMO-001/decisiones` con `{"analisis_id":"…","tipo":"aprobar"}`.
6. `GET` y `PUT /api/v1/reglas`, `GET /api/v1/export.csv?nivel=contrato|cuota`.

Todas las respuestas indican su `origen`. Los errores tienen la forma `{"error":{"codigo","mensaje","detalle"},"solicitud_id"}`.

## Endpoints

| Método y ruta | Para qué |
|---|---|
| `POST /api/v1/sesion`, `DELETE /api/v1/sesion` | Iniciar y cerrar sesión |
| `POST /api/v1/corridas` | Pide predicciones y las publica. Acepta `nivel` (`contrato` por defecto o `cuota`) y `archivo` con el esquema de ese nivel (otro esquema da 422) |
| `GET /api/v1/corridas/{id}` | Estado de una corrida |
| `GET /api/v1/contratos`, `GET /api/v1/contratos/{id}` | Lista priorizada y ficha (con `cuotas` y `corrida_cuotas`) |
| `POST /api/v1/contratos/importar` | Hasta 1000 contratos. `producto` y `modelo_rastreador` son obligatorios como clave pero admiten `null` (un producto `null` nunca está excluido) |
| `GET /api/v1/cuotas` | Lista priorizada de cuotas: `solo_alertas`, `motivo`, `id_contrato`, `corrida`, `desde`, `limite` |
| `POST /api/v1/cuotas/importar` | Hasta 1000 cuotas, cada una con `n_cuota` (entero desde 1). Si falta algún contrato, o un `(id_contrato, n_cuota)` se repite o choca con otra cuota guardada, responde 422 y no importa nada |
| `GET /api/v1/integracion` | Estado de la conexión con el servicio del modelo: `{modo, conectado, modelo, error}`. Nunca responde 5xx por una falla del servicio |
| `POST /api/v1/integracion/actualizar` | Sin cuerpo. Solo con `MODELO_MODO=api`: sincroniza contratos y cuotas desde el servicio y publica las corridas de los niveles disponibles |
| `POST /api/v1/contratos/{id}/analisis`, `POST …/decisiones` | Propuesta del agente y decisión de la persona |
| `GET` y `PUT /api/v1/reglas` | Reglas versionadas |
| `GET /api/v1/export.csv?nivel=contrato\|cuota` | CSV de la última corrida publicada del nivel |

La «última publicada» se lleva **por nivel**: publicar cuotas no reemplaza la corrida de contratos, ni al revés. Contratos, ficha, análisis y decisiones usan el nivel contrato; pedir `?corrida=` de otro nivel da 409.

El CSV de contratos es `id_contrato,fecha_corte,probabilidad` y el de cuotas `id_contrato,n_cuota,fecha_vencimiento,probabilidad`, ordenado por contrato y número de cuota. El CSV oficial con datos reales lo genera el equipo del modelo en local (ver «Cargar resultados del modelo»); el que sale de aquí solo sirve para revisar. El archivo se llama `predicciones_<nivel>_<fecha>_<origen>.csv`. Una corrida del modelo falso se rechaza salvo con `permitir_mock=true`.

## Para el equipo del modelo

Con la clave en el header `x-api-key`, implementar dos rutas:

| Nivel | Ruta | Ejemplos |
|---|---|---|
| Contrato | `POST /v1/predict` | [petición](docs/ejemplos/modelo-peticion.json), [respuesta](docs/ejemplos/modelo-respuesta.json) |
| Cuota | `POST /v1/predict-cuotas` | [petición](docs/ejemplos/modelo-cuotas-peticion.json), [respuesta](docs/ejemplos/modelo-cuotas-respuesta.json) |

Reglas comunes:

- Hasta 100 elementos por petición y hasta 10 peticiones en paralelo (1000 elementos). Cada una debe responder en menos de 30 s; se reintenta una vez ante fallas temporales.
- Devolver **exactamente** lo pedido, sin repetir, y los mismos `fecha_corte` y `umbral_dias` (en contratos también `ventana_dias`).
- `probabilidad` de 0 a 1. `dias_con_senal` es `null` si no se sabe, nunca 0 por defecto.
- Si no se soporta un umbral o ventana, responder 422; no ignorarlo.
- `modelo_id` y `version` deben ser iguales en todos los lotes, y `version` debe cambiar cuando cambie el modelo.
- No agregar campos fuera del contrato: se rechazan.
- **Respaldo:** el mismo JSON de respuesta, completo, se publica con `POST /api/v1/corridas` y `{"fecha_corte","nivel","archivo":{…}}`.

Nivel contrato: la petición es `{fecha_corte, umbral_dias, ventana_dias, contratos:[id]}`. La respuesta puede traer `datos_hasta` en la raíz (opcional); si viene debe ser menor o igual a `fecha_corte`.

Nivel cuota: la petición es `{fecha_corte, umbral_dias, cuotas:[{id_cuota, id_contrato, fecha_vencimiento}]}`. Cada predicción lleva `id_cuota`, `id_contrato` (el de esa cuota) y `datos_hasta`, que debe ser **menor o igual a `fecha_corte` y anterior a `fecha_vencimiento`** de la cuota.

Si no se cumple lo de `datos_hasta`, la corrida falla con 502 `fuga_temporal_modelo` y no se publica nada.

**Motivo e indicadores.** Cada predicción puede traer `indicadores`, un objeto con todos estos campos (cada uno admite `null`):

| Campo | Significado |
|---|---|
| `dias_observados` | Días que se pudieron observar (entero, mínimo 1) |
| `dias_sin_movimiento` | Días seguidos con señal y sin moverse |
| `uso_relativo` | 1 es su uso habitual; 0.5 es la mitad |
| `pagos_a_tiempo`, `pagos_evaluados` | Historial de pagos; los a tiempo no pueden superar a los evaluados |
| `variacion_dias_pago` | Cuánto varía el día en que paga |

`dias_con_senal` no puede superar a `dias_observados`. Con `indicadores`, el backend calcula el motivo con sus reglas y `motivo` pasa a ser opcional. Sin ellos, se usa el `motivo` del modelo; si no viene ninguno de los dos, la respuesta se rechaza (502 `modelo_respuesta_invalida`). Motivos que puede enviar: `menos_trabajo`, `unidad_detenida`, `trabaja_pero_se_atrasa`, `sin_senal`, `pagos_irregulares`, `atraso_recurrente`, `atraso_grande`, `sin_alerta`. `riesgo_por_revisar` lo asigna solo el backend y el modelo no puede enviarlo (se rechaza).

Un servidor que imita ambas rutas: `npm run modelo:falso`. Para probar contra él: `npx wrangler dev --var MODELO_MODO:api`.

## Cargar resultados del modelo (archivo)

El pipeline del equipo del modelo no expone una API: corre un proceso por lotes en Python que deja un parquet de features y un CSV de predicciones. Esos archivos se cargan por la vía de `archivo` de `POST /api/v1/corridas`, con el mismo control de validez que las demás (o por HTTP con el servicio de la siguiente sección). Los archivos con datos reales se generan y se cargan **en local** (`DATOS=reales` solo con `wrangler dev`, nunca en el despliegue público) y se borran al cierre, igual que `.wrangler/`.

El convertidor `scripts/convertir_modelo.py` necesita Python 3.10 o superior, `pandas` y `pyarrow` (no van en `package.json`). Conviene un entorno virtual fuera del repositorio:

```powershell
python -m venv $env:TEMP\venv-modelo
& $env:TEMP\venv-modelo\Scripts\python -m pip install pandas pyarrow
```
```powershell
& $env:TEMP\venv-modelo\Scripts\python scripts\convertir_modelo.py --features RUTA.parquet --predicciones RUTA.csv --nivel cuota --fecha-corte AAAA-MM-DD --modelo-usa-gps si --version V --salida datos
```

- `--nivel contrato|cuota`. Escribe en `--salida` `contratos.json`, `cuotas.json` (solo nivel cuota) y `corrida_<nivel>.json`; `datos/` ya está en `.gitignore` y nunca se versiona.
- Columnas de `--predicciones`: `probabilidad` y, por defecto, `id_contrato` (`--col-contrato`), `n_cuota` (`--col-cuota`) y `fecha_vencimiento` (`--col-fecha`); las dos últimas solo en nivel cuota. En el parquet, `contrato`, `n_cuota` y `fecha_esp` (`--features-col-contrato`, `--features-col-cuota`, `--features-col-fecha`). Opcionales: `--modelo-id` (`pipeline`), `--umbral-dias` (7), `--ventana-dias` (14).
- `--modelo-usa-gps si|no` indica si el modelo usó GPS. Con `no`, lo que llegue al vencimiento se descarta y se usa solo la fecha de pagos. El convertidor imprime solo conteos, nunca ids ni probabilidades.
- Se **niega a escribir** (código de salida 2) si encuentra una posible fuga: datos que llegan al vencimiento o después, o posteriores a la fecha de corte. Declara siempre la fecha verdadera, nunca la recorta. Con entrada inválida (columnas faltantes, duplicados, claves que no coinciden, probabilidad fuera de [0, 1], fechas o ids inválidos) sale con código 1 y no escribe nada.
- `--prefijo-demo` renombra los ids a `DEMO-0001`… de forma estable, **solo para probar con datos inventados**; no anonimiza datos reales. Un ejemplo ficticio generado así: [corrida-cuota.json](docs/ejemplos/corrida-cuota.json).

**Usar una base local separada.** Una corrida cubre todo lo cargado, así que los contratos de demostración no pueden mezclarse con los del modelo. Estos comandos crean la base dentro de `datos/` (ignorada por Git) y no tocan la de demostración:

```powershell
npx wrangler d1 migrations apply DB --local --persist-to datos/estado
```
```powershell
npx wrangler d1 execute DB --local --persist-to datos/estado --yes --file scripts/quitar-demo.sql
```
```powershell
npx wrangler dev --persist-to datos/estado --var DATOS:reales
```

Orden de carga, enviando cada JSON tal cual con la sesión iniciada: `contratos.json` a `POST /api/v1/contratos/importar`, `cuotas.json` a `POST /api/v1/cuotas/importar`, `corrida_contrato.json` y después `corrida_cuota.json` a `POST /api/v1/corridas`. Con cortes distintos, cargar primero el más antiguo: un contrato con `fecha_estado` posterior al corte impide repetir un corte anterior. Lo cargado que no sea de este lote sigue activo: con la ruta por HTTP esto se hace solo.

Lo que el pipeline no da llega como `null`: días seguidos sin movimiento, variación del día de pago, producto y rastreador. Con los umbrales de la versión 3 de las reglas (uso relativo 0.7 y cobertura 0.6, los del modelo) el motivo lo calcula el backend con los indicadores que sí llegan.

Pruebas del convertidor (con datos inventados, sin red):

```powershell
& $env:TEMP\venv-modelo\Scripts\python -m unittest scripts/test_convertir_modelo.py
```

## Integración con el pipeline de datos

El pipeline no tiene endpoints. `servicio_modelo/servidor.py` lee sus resultados (los mismos parquet y CSV del convertidor, con las mismas reglas de fuga temporal) y los publica por HTTP con el contrato que ya usa el Worker. Solo biblioteca estándar más pandas y pyarrow.

```text
parquet + CSV ──→ servicio_modelo/servidor.py ──→ Worker ──→ D1
 (pipeline)        127.0.0.1:8001, x-api-key      /api/v1/integracion/actualizar
```

El servicio escucha solo en `127.0.0.1`, exige `MODELO_API_KEY` (12 caracteres o más, la misma que usa el Worker) y no registra ids ni cuerpos. Cada nivel (contrato y cuota) se carga al iniciar; uno con posible fuga temporal o entrada inválida queda `disponible: false` sin tumbar al otro. Si ninguno queda disponible termina con código 1, o 2 si fue por fuga.

**Demostración con datos inventados** (3 terminales, en la carpeta `backend`). Los comandos de Python usan el `python` del PATH, que debe tener pandas y pyarrow: conviene activar el entorno virtual de la sección anterior en cada terminal.

```powershell
# Terminal 1: genera los datos inventados y arranca el servicio
$env:MODELO_API_KEY = "solo-local-modelo"
npm run integracion:demo
npm run integracion:servicio
```
```powershell
# Terminal 2: aplica las migraciones en datos/estado-integracion y arranca el Worker con MODELO_MODO=api
npm run dev:integracion
```
```powershell
# Terminal 3: inicia sesión (usuario y clave de .dev.vars) y actualiza
curl.exe -c cookies.txt -H "content-type: application/json" -d '{\"usuario\":\"…\",\"clave\":\"…\"}' http://localhost:8787/api/v1/sesion
curl.exe -b cookies.txt -X POST http://localhost:8787/api/v1/integracion/actualizar
```

Así el servicio escucha en el puerto 8001 (el de `MODELO_API_URL`). `.dev.vars` debe tener la misma `MODELO_API_KEY`. Para otros puertos: `npm run integracion:servicio -- --puerto 8011` y `npm run dev:integracion -- --port 8798 --var MODELO_API_URL:http://127.0.0.1:8011`. `python servicio_modelo/generar_demo.py --salida datos/demo --con-fuga` genera cuotas con fuga temporal para ver el rechazo: el nivel cuota queda `no_disponible` y el de contrato se publica igual.

`GET /api/v1/integracion` muestra el estado. `POST /api/v1/integracion/actualizar` (sin cuerpo): lee `/health`, trae los catálogos (`/v1/contratos`, `/v1/cuotas`), los sincroniza en una sola transacción y crea las corridas de los niveles disponibles, primero el corte más antiguo (si empatan, contrato). Lo que el servicio ya no publica se **desactiva** (columna `activo`), no se borra: las corridas nuevas cubren solo lo activo y las anteriores siguen mostrando su historial. Importar de nuevo un contrato o cuota lo reactiva. Un nivel que falla no impide el otro y conserva su última corrida publicada; si ninguna se publica, responde 502 con el detalle por nivel. Un catálogo inválido o vacío, o una corrida en proceso, no cambian nada.

**Con datos reales: solo en local y con autorización.** Crear `datos/servicio.json` (plantilla sin datos: `servicio_modelo/servicio.ejemplo.json`; las rutas son relativas a su carpeta) y arrancar `python servicio_modelo/servidor.py --config datos/servicio.json`. Usar una base local separada (ver la sección anterior) y el Worker con `npx wrangler dev --persist-to datos/estado --var DATOS:reales --var MODELO_MODO:api`. Con `DATOS=reales` no hay filtro de ids `DEMO-*`, por eso nunca se usa en el despliegue público.

**Errores comunes**

| Síntoma | Causa |
|---|---|
| El servicio termina con «Falta MODELO_API_KEY» | Definir la variable en esa terminal (12 caracteres o más) |
| `integracion` responde `conectado: false` con `modelo_sin_conexion` | El servicio no está en marcha o el puerto no coincide con `MODELO_API_URL` |
| `modelo_error` | La clave del Worker (`.dev.vars`) no es la del servicio |
| `modelo_simulado` (409) | Falta `--var MODELO_MODO:api` |
| `fuga_temporal_modelo` o nivel `no_disponible` con `fuga_temporal` | Los datos llegan al vencimiento o después del corte; corregir el pipeline, no se recorta |
| `datos_no_permitidos` | Con `DATOS=ficticios` solo se aceptan ids `DEMO-*` |
| `n_cuota_en_conflicto` | Una cuota guardada con otro id ya usa ese número en el contrato |

Pruebas de Python (datos inventados): `python -m unittest servicio_modelo/test_servidor.py scripts/test_convertir_modelo.py`.

**Al cierre se borra `datos/`** (ignorada por Git), junto con `.wrangler/`, `cookies.txt` y cualquier copia local.

**El Worker en la nube no puede llegar a `127.0.0.1`.** Para usar esta ruta desde un despliegue haría falta un servicio con una URL https autorizada, y solo con datos ficticios. Si no, usar el archivo (`archivo` de `POST /api/v1/corridas`) desde una instalación local.

## Cómo se decide el motivo y la acción

**Motivo.** Se revisa en este orden y gana la primera regla que se cumple:

1. Atraso grande (por defecto, 7 días o más): `atraso_grande`.
2. Señal poco confiable (faltan datos o hay menos del 60 % de los días observados, según `cobertura_senal_minima`): `sin_senal`. Sin señal no se habla de inactividad: aquí no se mira uso ni movimiento.
3. Varios días seguidos sin moverse: `unidad_detenida`.
4. Usa la unidad menos de lo habitual: `menos_trabajo`.
5. Paga en días muy variables: `pagos_irregulares`.
6. Tiene atraso, o su historial de pagos es conocido y malo: `trabaja_pero_se_atrasa`.
7. Nada de lo anterior: `sin_alerta`.

Un indicador `null` nunca activa su regla. Con pocos pagos evaluados el historial es «desconocido»: no cuenta como bueno ni como malo. Si un contrato o cuota queda en alerta con motivo `sin_alerta`, se guarda como `riesgo_por_revisar` (origen `reglas`) y la acción inicial es `revision_humana`.

En cuotas se usa el atraso de su contrato, salvo cuando el `fecha_estado` del contrato es igual o posterior al vencimiento de la cuota: ese atraso podría ser posterior al vencimiento y se trata como 0 (también en el modelo falso).

El modelo falso por defecto envía `indicadores` coherentes con sus evidencias y sin `motivo`, así la demo usa las reglas. La ficha muestra `motivo_origen` (`reglas` o `modelo`) e `indicadores`.

**Acción.** Cada motivo tiene una lista de acciones por preferencia (en `GET /api/v1/reglas`). Se filtra según el momento del caso, y la primera que queda es la propuesta:

- Solo se contacta a quien está en alerta o tiene atraso. Cuenta como alerta que el contrato lo esté o que tenga una cuota pendiente en alerta en la última corrida de cuotas vigente (no desactualizada).
- Con atraso 0 no se escribe de nuevo si hubo otro contacto aprobado hace menos de `dias_entre_mensajes` días.
- Primero un `recordatorio`; el `proponer_cambio_fecha` de quien trabaja pero se atrasa viene después de los recordatorios previos que indique el límite.
- `evaluar_pausa` solo tras una `consultar_averia` aprobada, que no se repite. Exige un `comentario` con la confirmación de la persona al aprobar o editar.
- `asignar_gestor` solo si hay atraso.
- `sin_senal` decide por pagos: historial bueno o sin atraso, solo revisión técnica; atraso corto, recordatorio; más, gestor. El análisis agrega `complementaria: "revision_tecnica"` si la acción es otra.
- Si no queda nada: `no_contactar` (sin alerta, sin atraso o por no insistir) o `revision_humana`.

Los recordatorios y contactos previos salen de las decisiones aprobadas o editadas del contrato, de cualquier corrida; los descartes no cuentan. Se leen al analizar y otra vez al decidir: un análisis cuya acción ya no corresponde se reemplaza por otro, y aprobarlo da 409 `accion_ya_no_permitida`.

`proponer_cambio_fecha`, `evaluar_pago_fraccionado` y `evaluar_pausa` requieren autorización de la empresa (`requiere_autorizacion` en análisis y decisiones). Sus mensajes no prometen nada: dicen «podemos revisar contigo…».

**Estado de la cuota.** Solo las cuotas `pendiente` pueden quedar en alerta o contar en la base del porcentaje; las `refinanciada` (no son impagas) y las `pagada` no. Conservan su predicción y salen en el CSV. Al leer (lista, `solo_alertas`, ficha), una cuota que ya no está `pendiente` no se muestra en alerta aunque la corrida la haya marcado.

## Para el frontend (Vercel)

`vercel.json` (cambiar el dominio por el del Worker):

```json
{ "rewrites": [{ "source": "/api/:path*", "destination": "https://TU-WORKER.workers.dev/api/:path*" }] }
```

- Llamar siempre a `/api/...` del propio dominio; así no hace falta CORS. En desarrollo, usar el proxy de Vite o Next hacia `http://localhost:8787`.
- Ninguna clave va en variables `NEXT_PUBLIC_` o `VITE_`.
- Mostrar `desactualizada`, `origen`, `aviso`, `motivo_origen` y `requiere_autorizacion`.

## Encender una conexión real

| Conexión | Variable en `wrangler.jsonc` | Secreto |
|---|---|---|
| Modelo | `MODELO_MODO=api`, `MODELO_API_URL` (https) | `MODELO_API_KEY` |
| Gemini | `AGENTE_MODO=api`, `GEMINI_MODELO` | `GEMINI_API_KEY` |

Un modo mal escrito o un secreto faltante da error; nunca se usa el mock en silencio. Si Gemini falla, se muestra una plantilla con `origen: plantilla` y el motivo en `aviso`.

## Desplegar (lo hace la persona responsable)

```powershell
npx wrangler login
```
```powershell
npx wrangler d1 create cobranza-preventiva
```

Copiar el `database_id` en `wrangler.jsonc` y seguir:

```powershell
npx wrangler d1 migrations apply DB --remote
```
```powershell
npx wrangler secret put DEMO_USUARIO
```
```powershell
npx wrangler secret put DEMO_CLAVE
```
```powershell
npx wrangler secret put SESSION_SECRET
```
```powershell
npx wrangler deploy
```

Para generar un `SESSION_SECRET` (mínimo 32 caracteres):

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

**Verificar al desplegar:** repetir `POST …/analisis` con `AGENTE_MODO=api`. Si `aviso` dice `gemini_error:ubicacion_no_soportada`, revisar [la ubicación del Worker](https://developers.cloudflare.com/workers/configuration/placement/) o mover esa llamada a Vercel. Revisar también el tiempo de CPU de una corrida de 1000 contratos y otra de 1000 cuotas: el plan gratis permite 10 ms.

## Datos

- `DATOS=ficticios` solo acepta ids `DEMO-*`, de contrato y de cuota. El despliegue público se queda así.
- `DATOS=reales` es solo para uso local y con autorización. Gemini queda bloqueado salvo `GEMINI_AUTORIZADO_DATOS_REALES=si`.
- Cloudflare, Vercel y Gemini necesitan autorización del dueño de los datos antes de recibir datos o predicciones reales. El modo gratuito de Gemini no es apto para datos confidenciales.
- Al cierre, borrar `.wrangler/` y toda copia local de datos.

## Límites conocidos

- Las reglas, los límites (días de atraso, cobertura, uso mínimo, etc.), las acciones y los textos iniciales son ejemplos **por validar con negocio**.
- La verificación de `datos_hasta` confía en lo que declara el modelo: el backend no puede comprobar con qué datos se calculó.
- El CSV oficial se genera en el pipeline del modelo, con su plantilla; el de este backend es para revisar.
- El pipeline por lotes no entrega días seguidos sin movimiento, variación del día de pago, producto ni rastreador: llegan como `null` y esas reglas no se activan.
- Falta medir el uso de CPU con más filas.
- El verificador detecta cifras escritas con dígitos, no en palabras. Por eso siempre revisa una persona.
- Cualquier cambio de reglas exige una corrida nueva antes de gestionar casos.
- El GPS y el modelo por defecto son simulados: sus valores no significan nada.
- Hay un solo usuario de demostración, sin roles.
- Cada corrida corresponde a una fecha de corte; si hay varias, se exporta una por una con `?corrida=`.
- Falta el archivo `LICENSE` MIT con el nombre del equipo.
- Para cada corrida, los contratos activos deben tener `fecha_estado` menor o igual a `fecha_corte`. Si se cargan estados más nuevos ya no se puede repetir un corte anterior: crear primero las corridas con el corte más antiguo (`integracion/actualizar` ya lo hace así).
- El servicio del modelo escucha solo en `127.0.0.1`: un Worker desplegado en la nube no lo alcanza.
