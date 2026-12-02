import type { z } from "@hono/zod-openapi";
import { ErrorApp, exigirIdsPermitidos, opcion, secreto, type Entorno } from "../entorno";
import { CatalogoContratos, CatalogoCuotas, EstadoModelo, RespuestaModelo, RespuestaModeloCuotas, type Contrato, type Cuota, type PeticionCuotas, type PeticionModelo, type PrediccionCuota, type PrediccionModelo } from "../esquemas";
import { atrasoParaCuota } from "../servicios/motivos";
import { pedirJson, urlSegura } from "./http";

export type Parametros = Omit<PeticionModelo, "contratos">;
export type ParametrosCuotas = Omit<PeticionCuotas, "cuotas">;
const TAMANO_LOTE = 100;
const DIA_MS = 86_400_000;

export const modoModelo = (env: Entorno) => opcion("MODELO_MODO", env.MODELO_MODO, ["mock", "api"] as const);

export async function predecir(env: Entorno, p: Parametros, contratos: Contrato[]): Promise<RespuestaModelo> {
  return modoModelo(env) === "mock" ? predecirMock(p, contratos) : predecirApi(env, p, contratos.map((c) => c.id_contrato));
}

export async function predecirCuotas(env: Entorno, p: ParametrosCuotas, cuotas: Cuota[], contratos: Contrato[]): Promise<RespuestaModeloCuotas> {
  return modoModelo(env) === "mock" ? predecirMockCuotas(p, cuotas, contratos) : predecirApiCuotas(env, p, cuotas);
}

function leer<T>(esquema: z.ZodType<T>, crudo: unknown): T {
  const r = esquema.safeParse(crudo);
  if (r.success) return r.data;
  const problemas = r.error.issues.slice(0, 5).map((i) => ({ campo: i.path.join("."), problema: i.message }));
  throw new ErrorApp(502, "modelo_respuesta_invalida", "La respuesta del modelo no cumple el contrato", problemas);
}

function exigirParametros<K extends string>(d: Record<K, unknown>, p: Record<K, unknown>, claves: readonly K[]): void {
  for (const k of claves) if (d[k] !== p[k]) throw new ErrorApp(502, "modelo_parametros_distintos", `El modelo respondió con otro valor de ${k}`);
}

function exigirConjunto(recibidos: string[], pedidos: string[], nombre: "contratos" | "cuotas"): void {
  const r = new Set(recibidos);
  const e = new Set(pedidos);
  const faltantes = pedidos.filter((id) => !r.has(id)).length;
  const sobrantes = [...r].filter((id) => !e.has(id)).length;
  const duplicados = recibidos.length - r.size;
  if (faltantes || sobrantes || duplicados) {
    throw new ErrorApp(502, `modelo_${nombre}_no_coinciden`, `El modelo no devolvió exactamente los ${nombre} pedidos`, { faltantes, sobrantes, duplicados });
  }
}

const fuga = (n: number) => new ErrorApp(502, "fuga_temporal_modelo", "El modelo usó datos posteriores a lo permitido", { predicciones: n });

/** Rechaza cualquier respuesta incompleta o hecha con otros parámetros. Lanza antes de publicar nada. */
export function validarRespuesta(crudo: unknown, p: Parametros, ids: string[]): RespuestaModelo {
  const d = leer(RespuestaModelo, crudo);
  exigirParametros(d, p, ["fecha_corte", "umbral_dias", "ventana_dias"]);
  exigirConjunto(d.predicciones.map((x) => x.id_contrato), ids, "contratos");
  if (d.datos_hasta !== undefined && d.datos_hasta > d.fecha_corte) throw fuga(d.predicciones.length);
  return d;
}

/** Además de lo anterior: cada cuota debe corresponder a su contrato y no usar datos del vencimiento en adelante. */
export function validarRespuestaCuotas(crudo: unknown, p: ParametrosCuotas, cuotas: Pick<Cuota, "id_cuota" | "id_contrato" | "fecha_vencimiento">[]): RespuestaModeloCuotas {
  const d = leer(RespuestaModeloCuotas, crudo);
  exigirParametros(d, p, ["fecha_corte", "umbral_dias"]);
  exigirConjunto(d.predicciones.map((x) => x.id_cuota), cuotas.map((c) => c.id_cuota), "cuotas");
  const porId = new Map(cuotas.map((c) => [c.id_cuota, c]));
  const distintas = d.predicciones.filter((x) => porId.get(x.id_cuota)!.id_contrato !== x.id_contrato).length;
  if (distintas) throw new ErrorApp(502, "modelo_cuotas_no_coinciden", "El id_contrato de una cuota no corresponde", { contrato_distinto: distintas });
  const futuras = d.predicciones.filter((x) => x.datos_hasta > d.fecha_corte || x.datos_hasta >= porId.get(x.id_cuota)!.fecha_vencimiento).length;
  if (futuras) throw fuga(futuras);
  return d;
}

/** Únicos valores de `error` que el servicio puede enviar; cualquier otro texto se ignora. */
export const CODIGOS_SERVICIO = [
  "no_autorizado", "no_encontrado", "metodo_no_permitido", "cuerpo_muy_grande", "json_invalido", "fuga_temporal", "entrada_invalida", "no_configurado",
  "parametros_no_soportados", "solicitud_invalida", "ids_desconocidos", "cuotas_no_coinciden", "error_interno",
] as const;

/** Llama al servicio con la clave en el header (y sin seguir redirecciones). Un 409 por fuga temporal se traduce a fuga_temporal_modelo. */
async function llamar(env: Entorno, ruta: string, init: RequestInit, tiempoMs: number, reintentos?: number): Promise<unknown> {
  const url = `${urlSegura("MODELO_API_URL", env.MODELO_API_URL)}${ruta}`;
  const clave = secreto("MODELO_API_KEY", env.MODELO_API_KEY);
  try {
    return await pedirJson(url, { ...init, headers: { ...(init.body ? { "content-type": "application/json" } : {}), "x-api-key": clave } }, { servicio: "modelo", tiempoMs, reintentos, codigos: CODIGOS_SERVICIO });
  } catch (e) {
    const d = e instanceof ErrorApp ? (e.detalle as { estado_http?: number; codigo_servicio?: string } | undefined) : undefined;
    if (d?.estado_http === 409 && d.codigo_servicio === "fuga_temporal") {
      throw new ErrorApp(502, "fuga_temporal_modelo", "El servicio del modelo rechazó el nivel por posible uso de datos posteriores a lo permitido");
    }
    throw e;
  }
}

/** Envía los elementos en lotes en paralelo y valida cada respuesta contra su lote. */
async function porLotes<T, R>(env: Entorno, ruta: string, items: T[], cuerpo: (lote: T[]) => object, validar: (crudo: unknown, lote: T[]) => R): Promise<R[]> {
  const lotes: T[][] = [];
  for (let i = 0; i < items.length; i += TAMANO_LOTE) lotes.push(items.slice(i, i + TAMANO_LOTE));
  return Promise.all(
    lotes.map(async (lote) => validar(await llamar(env, ruta, { method: "POST", body: JSON.stringify(cuerpo(lote)) }, 30_000), lote)),
  );
}

/** Estado del servicio (5 s, sin reintento). Con la clave aunque la ruta sea de salud. */
export async function estadoModelo(env: Entorno): Promise<EstadoModelo> {
  return leer(EstadoModelo, await llamar(env, "/health", { method: "GET" }, 5_000, 0));
}

const invalido = (problema: string) => new ErrorApp(502, "modelo_respuesta_invalida", "El catálogo del modelo no cumple el contrato", [{ campo: "catalogo", problema }]);

/** Contratos y, si se pide, cuotas que publica el servicio. Valida todo antes de devolver algo. */
export async function catalogoModelo(env: Entorno, conCuotas = true): Promise<{ contratos: Contrato[]; cuotas: Cuota[] | null }> {
  const [c, q] = await Promise.all([llamar(env, "/v1/contratos", { method: "GET" }, 30_000), conCuotas ? llamar(env, "/v1/cuotas", { method: "GET" }, 30_000) : null]);
  const contratos = leer(CatalogoContratos, c).contratos;
  const cuotas = q === null ? null : leer(CatalogoCuotas, q).cuotas;
  const ids = new Set(contratos.map((x) => x.id_contrato));
  if (ids.size !== contratos.length) throw invalido("contratos_duplicados");
  if (cuotas) {
    if (new Set(cuotas.map((x) => x.id_cuota)).size !== cuotas.length) throw invalido("cuotas_duplicadas");
    if (new Set(cuotas.map((x) => `${x.id_contrato}|${x.n_cuota}`)).size !== cuotas.length) throw invalido("numero_de_cuota_repetido");
    if (cuotas.some((x) => !ids.has(x.id_contrato))) throw invalido("cuotas_de_contratos_ausentes");
  }
  exigirIdsPermitidos(env, [...ids, ...(cuotas ?? []).map((x) => x.id_cuota)]);
  return { contratos, cuotas };
}

function exigirMismaVersion(partes: { modelo_id: string; version: string; datos_hasta?: string }[]): void {
  const base = partes[0]!;
  if (partes.some((x) => x.modelo_id !== base.modelo_id || x.version !== base.version || x.datos_hasta !== base.datos_hasta)) {
    throw new ErrorApp(502, "modelo_version_mezclada", "El modelo cambió de versión o de datos durante la corrida");
  }
}

async function predecirApi(env: Entorno, p: Parametros, ids: string[]): Promise<RespuestaModelo> {
  const partes = await porLotes(env, "/v1/predict", ids, (contratos) => ({ ...p, contratos }) satisfies PeticionModelo, (crudo, lote) => validarRespuesta(crudo, p, lote));
  exigirMismaVersion(partes);
  return { ...partes[0]!, predicciones: partes.flatMap((x) => x.predicciones) };
}

async function predecirApiCuotas(env: Entorno, p: ParametrosCuotas, cuotas: Cuota[]): Promise<RespuestaModeloCuotas> {
  const partes = await porLotes(
    env,
    "/v1/predict-cuotas",
    cuotas,
    (lote) => ({ ...p, cuotas: lote.map(({ id_cuota, id_contrato, fecha_vencimiento }) => ({ id_cuota, id_contrato, fecha_vencimiento })) }) satisfies PeticionCuotas,
    (crudo, lote) => validarRespuestaCuotas(crudo, p, lote),
  );
  exigirMismaVersion(partes);
  return { ...partes[0]!, predicciones: partes.flatMap((x) => x.predicciones) };
}

/** Número estable entre 0 y 1 a partir de un texto (FNV-1a). */
function semilla(texto: string): number {
  let h = 2166136261;
  for (const c of texto) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  h ^= h >>> 15;
  h = Math.imul(h, 2246822507);
  h ^= h >>> 13;
  return (h >>> 0) / 4294967296;
}

type Generada = Omit<PrediccionModelo, "id_contrato">;
const SANOS = { dias_observados: 14, dias_sin_movimiento: 0, uso_relativo: 1, pagos_a_tiempo: 5, pagos_evaluados: 5, variacion_dias_pago: 1 };

/**
 * Números sin significado, pero coherentes: los indicadores coinciden con las evidencias y no trae motivo,
 * así la demo usa las reglas del backend. Con probabilidad baja los indicadores son sanos.
 */
function generar(id: string, p: { fecha_corte: string; umbral_dias: number; ventana_dias?: number }, diasAtraso: number): Generada {
  const s = semilla(`${id}|${p.fecha_corte}|${p.umbral_dias}|${p.ventana_dias ?? ""}`);
  const t = semilla(`${id}|motivo`);
  const probabilidad = Math.round(Math.min(0.97, s * 0.75 + Math.min(diasAtraso, 9) * 0.03) * 1000) / 1000;
  const sana = probabilidad < 0.3;
  const conSenal = sana ? 12 + Math.floor(t * 3) : t < 0.15 ? 4 : 10 + Math.floor(t * 5);
  const base = { probabilidad, dias_con_senal: conSenal, confianza: conSenal < 7 ? ("baja" as const) : conSenal < 12 ? ("media" as const) : ("alta" as const) };
  if (sana) return { ...base, evidencias: [], indicadores: SANOS };
  if (conSenal < 7) {
    return { ...base, evidencias: [{ senal: "dias_sin_senal_14d", valor: 14 - conSenal, unidad: "dias" }], indicadores: { ...SANOS, dias_sin_movimiento: null, uso_relativo: null } };
  }
  if (t < 0.4) return { ...base, evidencias: [{ senal: "dias_sin_movimiento_7d", valor: 5, habitual: 1, unidad: "dias" }], indicadores: { ...SANOS, dias_sin_movimiento: 5 } };
  if (t < 0.6) return { ...base, evidencias: [{ senal: "dias_trabajados_7d", valor: 3, habitual: 6, unidad: "dias" }], indicadores: { ...SANOS, uso_relativo: 0.5 } };
  if (t < 0.8) return { ...base, evidencias: [{ senal: "variacion_dias_pago", valor: 7, habitual: 2, unidad: "dias" }], indicadores: { ...SANOS, variacion_dias_pago: 7 } };
  return { ...base, evidencias: [{ senal: "demora_ultimo_pago", valor: 4, habitual: 1, unidad: "dias" }], indicadores: { ...SANOS, pagos_a_tiempo: 2 } };
}

/** Modelo falso y determinista. */
export function predecirMock(p: Parametros, contratos: Contrato[]): RespuestaModelo {
  const predicciones = contratos.map((c): PrediccionModelo => ({ id_contrato: c.id_contrato, ...generar(c.id_contrato, p, c.dias_atraso) }));
  return { modelo_id: "modelo-falso", version: "0", ...p, predicciones };
}

/** Su datos_hasta es el menor entre la fecha de corte y el día anterior al vencimiento. */
export function predecirMockCuotas(p: ParametrosCuotas, cuotas: Cuota[], contratos: Contrato[]): RespuestaModeloCuotas {
  const porId = new Map(contratos.map((c) => [c.id_contrato, c]));
  const predicciones = cuotas.map((q): PrediccionCuota => {
    const anterior = new Date(Date.parse(q.fecha_vencimiento) - DIA_MS).toISOString().slice(0, 10);
    const c = porId.get(q.id_contrato);
    const atraso = c ? atrasoParaCuota(c.fecha_estado, q.fecha_vencimiento, c.dias_atraso) : 0;
    return { id_cuota: q.id_cuota, id_contrato: q.id_contrato, ...generar(q.id_cuota, p, atraso), datos_hasta: anterior < p.fecha_corte ? anterior : p.fecha_corte };
  });
  return { modelo_id: "modelo-falso", version: "0", ...p, predicciones };
}
