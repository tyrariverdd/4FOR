# Backend: cobranza preventiva

API en Cloudflare Workers (TypeScript, Hono, D1). Funciona con datos ficticios y deja listas las conexiones con el modelo y Gemini. Predice por contrato y por cuota.

```text
Navegador → Vercel (reenvía /api/*) → Worker ─┬→ D1
                                              ├→ Modelo  (mock | api | archivo)
                                              └→ Gemini  (mock | api | plantilla)
```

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

Otros comandos: `npm test`, `npm run check` (tipos), `npm run build` (empaqueta sin desplegar).

**Al actualizar desde una versión anterior:** aplicar las migraciones (`npm run db:local`, o `wrangler d1 migrations apply DB --remote` al desplegar) y crear corridas nuevas de ambos niveles. La migración 0003 agrega una versión de reglas nueva, así que las corridas anteriores quedan `desactualizada`.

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
| `POST /api/v1/contratos/importar` | Hasta 1000 contratos |
| `GET /api/v1/cuotas` | Lista priorizada de cuotas: `solo_alertas`, `motivo`, `id_contrato`, `corrida`, `desde`, `limite` |
| `POST /api/v1/cuotas/importar` | Hasta 1000 cuotas. Si falta algún contrato responde 422 con la cuenta y no importa nada |
| `POST /api/v1/contratos/{id}/analisis`, `POST …/decisiones` | Propuesta del agente y decisión de la persona |
| `GET` y `PUT /api/v1/reglas` | Reglas versionadas |
| `GET /api/v1/export.csv?nivel=contrato\|cuota` | CSV de la última corrida publicada del nivel |

La «última publicada» se lleva **por nivel**: publicar cuotas no reemplaza la corrida de contratos, ni al revés. Contratos, ficha, análisis y decisiones usan el nivel contrato; pedir `?corrida=` de otro nivel da 409.

El CSV de contratos es `id_contrato,fecha_corte,probabilidad` y el de cuotas `id_cuota,fecha_corte,probabilidad`. El archivo se llama `predicciones_<nivel>_<fecha>_<origen>.csv`. Una corrida del modelo falso se rechaza salvo con `permitir_mock=true`.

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

## Cómo se decide el motivo y la acción

**Motivo.** Se revisa en este orden y gana la primera regla que se cumple:

1. Atraso grande (por defecto, 7 días o más): `atraso_grande`.
2. Señal poco confiable (faltan datos o hay menos de la mitad de los días observados): `sin_senal`. Sin señal no se habla de inactividad: aquí no se mira uso ni movimiento.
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
- Las columnas del CSV de cuotas y el evento por cuota están por confirmar con la plantilla oficial.
- Falta medir el uso de CPU con más filas.
- El verificador detecta cifras escritas con dígitos, no en palabras. Por eso siempre revisa una persona.
- Cualquier cambio de reglas exige una corrida nueva antes de gestionar casos.
- El GPS y el modelo por defecto son simulados: sus valores no significan nada.
- Hay un solo usuario de demostración, sin roles.
- Cada corrida corresponde a una fecha de corte; si hay varias, se exporta una por una con `?corrida=`.
- Falta el archivo `LICENSE` MIT con el nombre del equipo.
- Para cada corrida, los contratos deben tener `fecha_estado` menor o igual a `fecha_corte`. Si se cargan estados más nuevos ya no se puede repetir un corte anterior: crear primero las corridas con el corte más antiguo.
