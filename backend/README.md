# Backend: cobranza preventiva

API en Cloudflare Workers (TypeScript, Hono, D1). Funciona con datos ficticios y deja listas las conexiones con el modelo y Gemini.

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

## Primer recorrido

1. `POST /api/v1/sesion` con `{"usuario","clave"}`: deja una cookie `HttpOnly`.
2. `POST /api/v1/corridas` con `{"fecha_corte":"2026-06-15"}`.
3. `GET /api/v1/contratos?solo_alertas=true` y `GET /api/v1/contratos/DEMO-001`.
4. `POST /api/v1/contratos/DEMO-001/analisis`: propuesta del agente.
5. `POST /api/v1/contratos/DEMO-001/decisiones` con `{"analisis_id":"…","tipo":"aprobar"}`.
6. `GET` y `PUT /api/v1/reglas`, `GET /api/v1/export.csv`.

Todas las respuestas indican su `origen`. Los errores tienen la forma `{"error":{"codigo","mensaje","detalle"},"solicitud_id"}`.

## Para el equipo del modelo

Implementar `POST /v1/predict`, con la clave en el header `x-api-key`.
Ejemplos: [petición](docs/ejemplos/modelo-peticion.json) y [respuesta](docs/ejemplos/modelo-respuesta.json).

- Hasta 100 contratos por petición y hasta 5 peticiones en paralelo con 500 contratos. Cada una debe responder en menos de 30 s.
- Devolver **exactamente** los contratos pedidos, sin repetir, y los mismos `fecha_corte`, `umbral_dias` y `ventana_dias`.
- `probabilidad` de 0 a 1. `dias_con_senal` es `null` si no se sabe, nunca 0 por defecto.
- Si no se soporta un umbral o ventana, responder 422; no ignorarlo.
- `version` debe cambiar cuando cambie el modelo.
- No agregar campos fuera del contrato: se rechazan. Si falta alguno, lo acordamos.
- Motivos: `menos_trabajo`, `unidad_detenida`, `trabaja_pero_se_atrasa`, `sin_senal`, `atraso_recurrente`, `sin_alerta`.
- **Respaldo:** el mismo JSON de respuesta, con todos los contratos, se publica con `POST /api/v1/corridas` y `{"fecha_corte","archivo":{…}}`.

Un servidor que imita esta API: `npm run modelo:falso`. Para probar contra él: `npx wrangler dev --var MODELO_MODO:api`.

## Para el frontend (Vercel)

`vercel.json` (cambiar el dominio por el del Worker):

```json
{ "rewrites": [{ "source": "/api/:path*", "destination": "https://TU-WORKER.workers.dev/api/:path*" }] }
```

- Llamar siempre a `/api/...` del propio dominio; así no hace falta CORS. En desarrollo, usar el proxy de Vite o Next hacia `http://localhost:8787`.
- Ninguna clave va en variables `NEXT_PUBLIC_` o `VITE_`.
- Mostrar `desactualizada`, `origen` y `aviso`.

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

**Verificar al desplegar:** repetir `POST …/analisis` con `AGENTE_MODO=api`. Si `aviso` dice `gemini_error:ubicacion_no_soportada`, revisar [la ubicación del Worker](https://developers.cloudflare.com/workers/configuration/placement/) o mover esa llamada a Vercel. Revisar también el tiempo de CPU de una corrida de 500 contratos: el plan gratis permite 10 ms.

## Datos

- `DATOS=ficticios` solo acepta contratos `DEMO-*`. El despliegue público se queda así.
- `DATOS=reales` es solo para uso local y con autorización. Gemini queda bloqueado salvo `GEMINI_AUTORIZADO_DATOS_REALES=si`.
- Cloudflare, Vercel y Gemini necesitan autorización del dueño de los datos antes de recibir datos o predicciones reales. El modo gratuito de Gemini no es apto para datos confidenciales.
- Al cierre, borrar `.wrangler/` y toda copia local de datos.

## Límites conocidos

- Las reglas, acciones y textos iniciales son ejemplos por validar con negocio.
- El verificador detecta cifras escritas con dígitos, no en palabras. Por eso siempre revisa una persona.
- Cualquier cambio de reglas exige una corrida nueva antes de gestionar casos.
- El GPS y el modelo por defecto son simulados: sus valores no significan nada.
- Hay un solo usuario de demostración, sin roles.
- Cada corrida corresponde a una fecha de corte; si hay varias, se exporta una por una con `?corrida=`.
- Falta el archivo `LICENSE` MIT con el nombre del equipo.
