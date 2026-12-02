# 4FOR · Cobranza preventiva con predicción de atraso

Solución del equipo 4FOR para el reto de Millennium en HACK[CIS] 2026. La solución:

- predice qué contratos y qué cuotas llegarán a 7 o más días de atraso en los próximos 14 días, con el historial de pagos y el GPS de la unidad;
- propone una gestión para cada caso según el protocolo de cobranza del equipo;
- deja la decisión a una persona, que aprueba cada gestión antes de ejecutarla.

## Componentes

| Parte | Dónde | Qué hace |
|---|---|---|
| Modelo | [`modelo/`](modelo/README.md) | Notebook ejecutado que genera los dos entregables, descarga del GPS y parámetros guardados para reproducirlos |
| Predicciones | [`predicciones/`](predicciones/README.md) | Los dos CSV entregados: por contrato (492) y por cuota (702) |
| Motor | [`motor/`](motor/README.md) | Pipeline semanal que calcula las variables y puntúa con los modelos del notebook. Un Worker de Cloudflare sirve las predicciones al backend en milisegundos |
| Backend | [`backend/`](backend/README.md) | API en Cloudflare Workers + D1: trae las predicciones, decide el motivo y la acción con reglas versionadas, prioriza y registra la decisión de la persona |
| Agente | [`agente/`](agente/README.md) y `backend/src/conectores/agente.ts` | Propone motivo, acción y mensaje con una cadena de proveedores de IA, verificador y plantilla de respaldo. En `agente/` está la versión por lotes (Python y TypeScript) |
| Interfaz | Vercel ([backend/README.md](backend/README.md#frontend)) | Consume la API del backend en `/api/*` |

```
pagos + GPS ─► motor (cada lunes) ─► Worker del motor ─► backend ─► agente ─► interfaz ─► persona que aprueba
               notebook: variables     /v1/predict        reglas y      propuesta   bandeja
               y modelos               /v1/predict-cuotas  prioridad     y mensaje
```

## Resultados del modelo

Medidos con datos reales en el corte reservado del 11 oct. El modelo de cada entregable se entrenó sin ver ese corte, con 21 días de separación para que las etiquetas no se solapen.

| Entregable | Modelo | Recall en el 20 % de mayor riesgo | Precisión en ese 20 % | PR-AUC |
|---|---|---|---|---|
| 1 · por contrato | CatBoost, 27 variables | 0,619 (máximo posible 0,678) | 0,91 | 0,823 |
| 2 · por cuota | KAN aditiva B-spline, 21 variables | 0,736 | 0,54 | 0,637 |

Hipótesis del GPS:
- **Entregable 1, refutada:** quitar las variables de GPS no cambia los casos encontrados, y un GPS barajado da lo mismo.
- **Entregable 2, apoyo débil:** el PR-AUC mejora con GPS en 8 de 9 modelos. El recall cambia dentro del ruido.

El detalle está en el notebook de [`modelo/`](modelo/README.md).

## Pruebas

| Parte | Comando | Pruebas |
|---|---|---|
| Backend | `cd backend && npm ci && npm test` | 179 |
| Agente | `cd agente && python test_agente.py` y `node --experimental-strip-types --test agente.test.ts` | 18 y 34 |
| Motor | `cd motor && python -m pytest -q tests` y `cd motor/worker && npm ci && npm test` | 7 y 15 |

GitHub Actions las corre en cada pull request (`.github/workflows/pruebas.yml`).

## Despliegue

En orden. Cada paso está detallado en el README de su carpeta.

1. **Backend:** base D1, migraciones, secretos de sesión y `wrangler deploy`.
2. **Motor**, en la misma cuenta de Cloudflare: espacio KV, secreto `MODELO_API_KEY`, `wrangler deploy` y secretos `CLOUDFLARE_API_TOKEN` y `CLOUDFLARE_ACCOUNT_ID` en GitHub. Luego se corre una vez a mano la tarea «Motor semanal».
3. **Conexión:** en el backend, `MODELO_MODO=api`, `MODELO_API_URL` con la URL del motor y el secreto `MODELO_API_KEY`. Después, `POST /api/v1/integracion/actualizar`.
4. **Agente:** `AGENTE_MODO=api` y las claves de los proveedores como secretos del backend.
5. **Interfaz:** reenvío de `/api/*` a la URL del backend en Vercel.

## Datos y privacidad

- **Datos del reto:** son confidenciales (Ley 29733). No están en esta repo ni se suben a ningún servicio. Siguiendo las indicaciones de Millennium, el notebook no muestra filas de los insumos ni datos crudos de la API, y los CSV de predicciones solo tienen el código anonimizado, la fecha y la probabilidad. El despliegue público usa solo datos sintéticos con ids `DEMO-`, los únicos que acepta el backend con `DATOS=ficticios`.
- **Datos sintéticos:** el motor los genera con estadísticas agregadas de la población (cuantiles sin extremos, proporciones y correlaciones), nunca con filas de clientes.
- **Proveedores de IA:** no reciben el identificador del contrato.
- **Decisión humana:** ninguna gestión se ejecuta sin la aprobación de una persona.

## Equipo

Tyra (interfaz y datos), Richard (backend), Maffer (agente) y Brian (ciencia de datos y motor).
