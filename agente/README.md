# Agente de gestion de cobranzas

Toma cada alerta del modelo (`alertas.parquet`) y devuelve **motivo + accion de cobranza + mensaje sugerido**
para el gestor. Siempre requiere revision humana; nunca propone sanciones.

## Como funciona
1. Las senales (km, cambio de km, eventos del rastreador, historial de pagos) llegan ya calculadas; el LLM no calcula.
2. Perfil honesto: "Sin senal prolongada" solo con eventos reales de desconexion. Si casi no hay GPS,
   el perfil es "Sin GPS suficiente" y la accion se decide con el historial de pagos.
3. Cadena de modelos con fallback: Gemini -> Groq -> DeepSeek -> reglas locales (nunca se cae).
4. Guardrails: accion solo del catalogo, sin lenguaje de sancion, coherente con el perfil.
5. Privacidad: al LLM solo viajan un alias (hash) y frases agregadas, nunca ids ni codigos de unidad.

## Uso (PowerShell, dentro de esta carpeta)
```powershell
pip install requests pandas pyarrow
copy .env.example .env        # pega tus claves; guarda como ".env", no ".env.txt"
python test_agente.py         # pruebas, sin internet
python evaluar_agente.py      # examen: 20 casos + 3 trampas de seguridad, nota minima 90 %
python ejecutar_agente.py --entrada ..\data\alertas.parquet --top 40
```
Salida: `data\gestiones.json` y `data\gestiones.csv` (confidenciales: no se versionan).
Entregable 1 (por contrato): `--entrada ..\data\alertas_contrato.parquet`. Entregable 2 (por cuota): `alertas.parquet`.

## Examen y trazas (calidad comprobable)
- `python evaluar_agente.py` toma un examen al agente: 20 casos con accion esperada por perfil, mas 3 trampas
  (orden escondida en un dato, jailbreak directo y accion sin permiso). Aprueba con 90 %; sin internet evalua
  las reglas locales y todos los guardrails, y con `--con-ia` pasa los casos por los modelos reales.
- Si alguien rompe un guardrail, el examen reprueba (se comprobo rompiendolos a proposito).
- Cada gestion incluye `version_instrucciones` (hash del prompt) y `modelo_usado`, para saber con que version se genero.
- Trazas opcionales: `AGENTE_TRAZAS=data\trazas.jsonl` guarda por gestion modelo, intentos, latencia y tokens (solo alias).
- Las senales son datos, no ordenes: cualquier texto que parezca una instruccion se descarta antes de llegar al modelo.

## Claves (nunca en el repo)
Gemini (aistudio.google.com) y Groq (console.groq.com) son gratis. Con una sola clave ya funciona.
Variables: `GEMINI_API_KEY`, `GROQ_API_KEY`, `DEEPSEEK_API_KEY`; orden en `AGENTE_CADENA`.
Los IDs de modelo cambian: verifica los vigentes con la API de cada proveedor.

## Limites conocidos
- El equipo de datos ya cuenta con el GPS completo de las 498 unidades (31 ago - 8 nov). El perfil "Sin GPS suficiente"
  solo se usa cuando de verdad no hay senal ni km (caso raro, p. ej. una semana sin datos); ahi la accion se apoya en el historial de pagos.
- Acepta tambien las columnas de `alertas_contrato.csv` / `alertas_cuota.csv` (motivo_1..3, caso, accion_sugerida,
  gps_antes_del_vencimiento): se tratan como datos, nunca como ordenes, y la decision final sigue siendo de una persona.
- Si la alerta trae `caso` (protocolo del equipo de datos), las reglas locales usan ese caso para elegir la accion
  (p. ej. "Km bajos" -> fraccionar cuota; "Falla de senal GPS - buen pagador" -> verificar el equipo, sin cobrar).
  Con IA, el caso llega como dato y los guardrails siguen mandando.
- Las dos cuotas de un cliente pueden recibir acciones distintas (es una sugerencia, decide el gestor).
- Antes de usar una API de LLM con datos del reto, confirmar con los organizadores que esta permitido.

## Ver el resultado (demo)
Abre `bandeja_demo.html` con doble clic y arrastra `data\gestiones_por_contrato.json`. Funciona sin internet
y no envia nada a ningun lado. Incluye filtros, busqueda, copiar mensaje y marcar como gestionada.

## Version TypeScript (para el backend / Cloudflare Workers)
`agente.ts` es el mismo agente que `agente.py`: mismo catalogo de 8 acciones, mismas instrucciones (misma
`version_instrucciones`), mismos guardrails y misma salida. Sin dependencias (solo `fetch` y Web Crypto), asi que corre
en Workers, Node 22+ y Bun. Se comparo contra Python con 844 casos (las alertas reales y 600 aleatorios): 3.377
comparaciones, 0 diferencias.
```ts
import { Agente } from "./agente";
const agente = new Agente({ env });              // env = bindings del Worker (GEMINI_API_KEY, AGENTE_CADENA...)
const gestion = await agente.gestionar(alerta);  // alerta = una fila de alertas (objeto)
```
- Solo reglas locales (no sale nada a ninguna IA): `AGENTE_CADENA=""`.

### Para el backend: `gestionarCaso` (el LLM solo elige entre las acciones que permite el protocolo)
```ts
const g = await agente.gestionarCaso({
  alerta,                                         // la fila con las senales
  acciones_permitidas: ["recordatorio", "mensaje_apoyo"],   // las calcula el backend, en orden de preferencia
  textos_prohibidos: reglas.textos_prohibidos,    // opcional
  max_caracteres_mensaje: reglas.max_caracteres_mensaje,    // opcional
});
// g.accion (siempre una de las permitidas), g.mensaje, g.explicacion, g.urgencia, g.es_interna, g.modelo_usado
```
- Si la IA propone una accion que no esta en `acciones_permitidas`, se descarta y responde la siguiente IA o, al final, las reglas locales (la primera permitida).
- Las acciones internas (`evaluar_pausa`, `revision_tecnica`, `revision_humana`, `asignar_gestor`, `no_contactar`) llevan el **mensaje vacio** y no contactan al cliente. Si todas las permitidas son internas, ni siquiera se llama a una IA.
- El mensaje al cliente nunca menciona GPS, senal, rastreador, kilometros, uso del vehiculo, probabilidad ni dias de atraso; no lleva cifras ni enlaces y respeta `textos_prohibidos` y el largo maximo. Si la IA lo incumple, se rechaza.
- `explicacion` es un texto para el gestor; el `motivo` del backend lo sigue definiendo el modelo.
- `gestionar()` (las 8 acciones, para la demo y el examen) no cambia y sigue identico a `agente.py`. `gestionarCaso` solo existe en TypeScript.
- Pruebas (34, sin internet): `node --experimental-strip-types --test agente.test.ts` (Node 22.6+) o `bun test agente.test.ts`.
- Si cambias una instruccion o regla, cambiala en `agente.py` **y** en `agente.ts`: la prueba "version de las instrucciones" avisa si quedan distintos.

## Para el backend
`api.py` ya trae los endpoints (`pip install fastapi uvicorn`, luego `uvicorn api:app --port 8000`, docs en `/docs`).
Ejemplo minimo:
```python
from fastapi import FastAPI
from agente import Agente
app, ag = FastAPI(), Agente()

@app.post("/gestion")
def gestion(alerta: dict):
    return ag.gestionar(alerta)
```
