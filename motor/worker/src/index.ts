/**
 * Motor 4FOR: sirve las predicciones del pipeline semanal con el contrato que espera el backend.
 *
 * Mismas rutas, validaciones y códigos de error que backend/servicio_modelo/servidor.py, pero en un Worker:
 *   GET  /health             estado y niveles disponibles (sin clave)
 *   GET  /v1/contratos       catálogo de contratos
 *   GET  /v1/cuotas          catálogo de cuotas
 *   POST /v1/predict         predicciones por contrato (lotes de 1 a 100)
 *   POST /v1/predict-cuotas  predicciones por cuota (lotes de 1 a 100)
 *   GET  /v1/monitoreo       deriva y desempeño de la última corrida (no lo usa el backend)
 * Nada se calcula al responder: las probabilidades ya están hechas; el Worker solo valida y busca.
 * Nunca registra ids, cuerpos ni probabilidades.
 */
import { Hono } from "hono";
import { leer, leerActual, predicciones, type Actual } from "./almacen";

export interface Env {
  DATOS: KVNamespace;
  MODELO_API_KEY: string;
  MODELO_ID?: string;
}

const MAX_CUERPO = 1 << 20;
const MAX_LOTE = 100;
const MIN_CLAVE = 12;
const RUTAS: Record<string, "GET" | "POST"> = {
  "/health": "GET",
  "/v1/contratos": "GET",
  "/v1/cuotas": "GET",
  "/v1/predict": "POST",
  "/v1/predict-cuotas": "POST",
  "/v1/monitoreo": "GET",
};

interface Nivel {
  disponible: boolean;
  fecha_corte?: string;
  total?: number;
  motivo?: string;
}
interface Estado {
  estado: "ok";
  modelo_id: string;
  version: string;
  niveles: { contrato: Nivel; cuota: Nivel };
}
interface Cabecera {
  modelo_id: string;
  version: string;
  fecha_corte: string;
  umbral_dias: number;
  ventana_dias?: number;
  datos_hasta?: string;
}
interface Prediccion {
  id_contrato: string;
  id_cuota?: string;
}

class Rechazo extends Error {
  constructor(
    readonly estado: 400 | 401 | 404 | 405 | 409 | 413 | 422,
    readonly codigo: string,
  ) {
    super(codigo);
  }
}

const enteroJson = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);
const mismasClaves = (o: object, claves: string[]) => {
  const k = Object.keys(o);
  return k.length === claves.length && claves.every((c) => k.includes(c));
};

/** Comparación en tiempo constante de la clave. */
function claveValida(recibida: string | undefined, esperada: string | undefined): boolean {
  if (!recibida || !esperada || esperada.length < MIN_CLAVE) return false;
  const a = new TextEncoder().encode(recibida);
  const b = new TextEncoder().encode(esperada);
  if (a.length !== b.length) return false;
  const sutil = crypto.subtle as SubtleCrypto & { timingSafeEqual?: (x: ArrayBufferView, y: ArrayBufferView) => boolean };
  if (sutil.timingSafeEqual) return sutil.timingSafeEqual(a, b);
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i]! ^ b[i]!;
  return d === 0;
}

async function leerCuerpo(req: Request): Promise<unknown> {
  const largo = req.headers.get("content-length");
  if (largo !== null && Number(largo) > MAX_CUERPO) throw new Rechazo(413, "cuerpo_muy_grande");
  const texto = await req.text();
  if (texto.length > MAX_CUERPO) throw new Rechazo(413, "cuerpo_muy_grande");
  try {
    return JSON.parse(texto);
  } catch {
    throw new Rechazo(400, "json_invalido");
  }
}

async function vigente(env: Env): Promise<{ a: Actual; estado: Estado }> {
  const a = await leerActual(env.DATOS);
  if (!a) throw new Rechazo(409, "no_configurado");
  const estado = await leer<Estado>(env.DATOS, a.version, "estado");
  if (!estado) throw new Rechazo(409, "no_configurado");
  return { a, estado };
}

function lista(d: Record<string, unknown>, clave: string): unknown[] {
  const x = d[clave];
  if (!Array.isArray(x) || x.length < 1 || x.length > MAX_LOTE) throw new Rechazo(422, "solicitud_invalida");
  return x;
}

function exigirParametros(d: Record<string, unknown>, c: Cabecera, conVentana: boolean): void {
  let ok = d.fecha_corte === c.fecha_corte && enteroJson(d.umbral_dias) && d.umbral_dias === c.umbral_dias;
  if (conVentana) ok = ok && enteroJson(d.ventana_dias) && d.ventana_dias === c.ventana_dias;
  if (!ok) throw new Rechazo(422, "parametros_no_soportados");
}

export const app = new Hono<{ Bindings: Env }>();

app.use("*", async (c, next) => {
  const t0 = performance.now();
  const ruta = c.req.path;
  if (!(ruta in RUTAS)) return c.json({ error: "no_encontrado" }, 404);
  if (ruta !== "/health" && !claveValida(c.req.header("x-api-key"), c.env.MODELO_API_KEY)) return c.json({ error: "no_autorizado" }, 401);
  if (c.req.method !== RUTAS[ruta]) return c.json({ error: "metodo_no_permitido" }, 405, { Allow: RUTAS[ruta]! });
  await next();
  c.res.headers.set("Cache-Control", "no-store");
  c.res.headers.set("Server-Timing", `motor;dur=${(performance.now() - t0).toFixed(2)}`);
});

app.onError((e, c) => {
  if (e instanceof Rechazo) return c.json({ error: e.codigo }, e.estado);
  return c.json({ error: "error_interno" }, 500); // sin detalle: podría contener datos
});

app.get("/health", async (c) => {
  const a = await leerActual(c.env.DATOS);
  const estado = a ? await leer<Estado>(c.env.DATOS, a.version, "estado") : null;
  if (estado) return c.json(estado);
  const no = { disponible: false, motivo: "no_configurado" };
  return c.json({ estado: "ok", modelo_id: c.env.MODELO_ID ?? "motor-4for", version: "sin-publicar", niveles: { contrato: no, cuota: no } });
});

app.get("/v1/contratos", async (c) => {
  const { a } = await vigente(c.env);
  return c.json((await leer(c.env.DATOS, a.version, "catalogo/contratos")) ?? { contratos: [] });
});

app.get("/v1/cuotas", async (c) => {
  const { a } = await vigente(c.env);
  return c.json((await leer(c.env.DATOS, a.version, "catalogo/cuotas")) ?? { cuotas: [] });
});

app.get("/v1/monitoreo", async (c) => {
  const { a } = await vigente(c.env);
  return c.json((await leer(c.env.DATOS, a.version, "monitoreo")) ?? {});
});

app.post("/v1/predict", async (c) => {
  const d = await leerCuerpo(c.req.raw);
  const { a, estado } = await vigente(c.env);
  if (!estado.niveles.contrato.disponible) throw new Rechazo(409, estado.niveles.contrato.motivo ?? "no_configurado");
  if (typeof d !== "object" || d === null || Array.isArray(d) || !mismasClaves(d, ["fecha_corte", "umbral_dias", "ventana_dias", "contratos"])) {
    throw new Rechazo(422, "solicitud_invalida");
  }
  const o = d as Record<string, unknown>;
  const ids = lista(o, "contratos");
  if (!ids.every((i): i is string => typeof i === "string") || new Set(ids).size !== ids.length) throw new Rechazo(422, "solicitud_invalida");
  const cab = (await leer<Cabecera>(c.env.DATOS, a.version, "cabecera/contrato"))!;
  exigirParametros(o, cab, true);
  const p = await predicciones<Prediccion>(c.env.DATOS, a, "contrato", ids);
  if (ids.some((i) => !p.has(i))) throw new Rechazo(422, "ids_desconocidos");
  return c.json({ ...cab, predicciones: ids.map((i) => p.get(i)!) });
});

app.post("/v1/predict-cuotas", async (c) => {
  const d = await leerCuerpo(c.req.raw);
  const { a, estado } = await vigente(c.env);
  if (!estado.niveles.cuota.disponible) throw new Rechazo(409, estado.niveles.cuota.motivo ?? "no_configurado");
  if (typeof d !== "object" || d === null || Array.isArray(d) || !mismasClaves(d, ["fecha_corte", "umbral_dias", "cuotas"])) {
    throw new Rechazo(422, "solicitud_invalida");
  }
  const o = d as Record<string, unknown>;
  const pedidas = lista(o, "cuotas");
  const forma = pedidas.every(
    (q): q is Record<string, string> =>
      typeof q === "object" && q !== null && !Array.isArray(q) && mismasClaves(q, ["id_cuota", "id_contrato", "fecha_vencimiento"]) &&
      Object.values(q).every((v) => typeof v === "string"),
  );
  if (!forma || new Set(pedidas.map((q) => (q as Record<string, string>).id_cuota)).size !== pedidas.length) throw new Rechazo(422, "solicitud_invalida");
  const qs = pedidas as Record<string, string>[];
  const cab = (await leer<Cabecera>(c.env.DATOS, a.version, "cabecera/cuota"))!;
  exigirParametros(o, cab, false);
  const ids = qs.map((q) => q.id_cuota!);
  const [p, venc] = await Promise.all([predicciones<Prediccion>(c.env.DATOS, a, "cuota", ids), leer<Record<string, string>>(c.env.DATOS, a.version, "vencimientos")]);
  if (ids.some((i) => !p.has(i))) throw new Rechazo(422, "ids_desconocidos");
  if (qs.some((q) => p.get(q.id_cuota!)!.id_contrato !== q.id_contrato || venc?.[q.id_cuota!] !== q.fecha_vencimiento)) {
    throw new Rechazo(422, "cuotas_no_coinciden");
  }
  const { ventana_dias: _v, datos_hasta: _d, ...cabecera } = cab;
  return c.json({ ...cabecera, predicciones: ids.map((i) => p.get(i)!) });
});

export default app;
