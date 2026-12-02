import { ErrorApp, exigirIdsPermitidos, type Entorno } from "../entorno";
import { cadenaAgente, modoAgente, proponer } from "../conectores/agente";
import { modoModelo, predecir, predecirCuotas, validarRespuesta, validarRespuestaCuotas } from "../conectores/modelo";
import {
  Reglas, requiereAutorizacion,
  type Analisis, type Contrato, type Corrida, type Cuota, type Indicadores, type Motivo, type Nivel, type PrediccionModelo, type PropuestaAgente, type RespuestaModelo, type RespuestaModeloCuotas,
} from "../esquemas";
import { accionesPermitidas, atrasoParaCuota, clasificar, esContacto, historialPagos, type ContextoAcciones } from "./motivos";
import { verificar, type Prediccion } from "./verificador";

const ahora = () => new Date().toISOString();
const MINUTOS_CORRIDA_COLGADA = 5;

// ---------- Reglas ----------
export interface ReglasVersionadas {
  version: number;
  reglas: Reglas;
  nota: string;
  creada_en: string;
}
export async function reglasVigentes(db: D1Database): Promise<ReglasVersionadas> {
  const f = await db.prepare("SELECT version, contenido, nota, creada_en FROM reglas ORDER BY version DESC LIMIT 1").first<{ version: number; contenido: string; nota: string; creada_en: string }>();
  if (!f) throw new ErrorApp(503, "sin_reglas", "No hay reglas cargadas: aplica las migraciones");
  return { version: f.version, reglas: Reglas.parse(JSON.parse(f.contenido)), nota: f.nota, creada_en: f.creada_en };
}

/** Guarda una versión nueva; si otra persona cambió las reglas antes, responde 409. */
export async function cambiarReglas(db: D1Database, esperada: number, reglas: Reglas, nota: string, usuario: string): Promise<ReglasVersionadas> {
  const r = await db
    .prepare("INSERT INTO reglas (version, contenido, nota, usuario, creada_en) SELECT ?1 + 1, ?2, ?3, ?4, ?5 WHERE (SELECT max(version) FROM reglas) = ?1")
    .bind(esperada, JSON.stringify(reglas), nota, usuario, ahora())
    .run();
  if (r.meta.changes !== 1) throw new ErrorApp(409, "reglas_modificadas", "Las reglas cambiaron; vuelve a cargarlas antes de editar");
  return reglasVigentes(db);
}

// ---------- Contratos y cuotas ----------
export async function importarContratos(env: Entorno, contratos: Contrato[]): Promise<number> {
  exigirIdsPermitidos(env, contratos.map((c) => c.id_contrato));
  if (new Set(contratos.map((c) => c.id_contrato)).size !== contratos.length) {
    throw new ErrorApp(422, "contratos_duplicados", "Hay contratos repetidos");
  }
  await env.DB.prepare(
    `INSERT INTO contratos (id_contrato, producto, modelo_rastreador, fecha_estado, dias_atraso)
     SELECT value ->> 'id_contrato', value ->> 'producto', value ->> 'modelo_rastreador', value ->> 'fecha_estado', value ->> 'dias_atraso'
     FROM json_each(?1) WHERE true
     ON CONFLICT (id_contrato) DO UPDATE SET producto = excluded.producto, modelo_rastreador = excluded.modelo_rastreador,
       fecha_estado = excluded.fecha_estado, dias_atraso = excluded.dias_atraso, activo = 1`,
  )
    .bind(JSON.stringify(contratos))
    .run();
  return contratos.length;
}

/** Si algún contrato no existe, no se importa nada. */
export async function importarCuotas(env: Entorno, cuotas: Cuota[]): Promise<number> {
  exigirIdsPermitidos(env, cuotas.flatMap((q) => [q.id_cuota, q.id_contrato]));
  if (new Set(cuotas.map((q) => q.id_cuota)).size !== cuotas.length) throw new ErrorApp(422, "cuotas_duplicadas", "Hay cuotas repetidas");
  if (new Set(cuotas.map((q) => `${q.id_contrato}|${q.n_cuota}`)).size !== cuotas.length) {
    throw new ErrorApp(422, "cuotas_duplicadas", "Hay cuotas con el mismo contrato y número de cuota");
  }
  const json = JSON.stringify(cuotas);
  const sin = await env.DB.prepare("SELECT count(DISTINCT value ->> 'id_contrato') AS n FROM json_each(?1) WHERE (value ->> 'id_contrato') NOT IN (SELECT id_contrato FROM contratos)").bind(json).first<{ n: number }>();
  if (sin!.n) throw new ErrorApp(422, "contratos_inexistentes", "Hay cuotas de contratos que no existen", { contratos: sin!.n });
  // Un número de cuota ya ocupado en el contrato por otra cuota guardada también es un choque.
  const choques = await env.DB.prepare(
    `SELECT count(*) AS n FROM json_each(?1) j JOIN cuotas c ON c.id_contrato = j.value ->> 'id_contrato' AND c.n_cuota = j.value ->> 'n_cuota' AND c.id_cuota <> j.value ->> 'id_cuota'`,
  )
    .bind(json)
    .first<{ n: number }>();
  if (choques!.n) throw new ErrorApp(422, "n_cuota_en_conflicto", "Hay cuotas cuyo número ya lo usa otra cuota del mismo contrato", { cuotas: choques!.n });
  await env.DB.prepare(
    `INSERT INTO cuotas (id_cuota, id_contrato, n_cuota, fecha_vencimiento, estado)
     SELECT value ->> 'id_cuota', value ->> 'id_contrato', value ->> 'n_cuota', value ->> 'fecha_vencimiento', value ->> 'estado'
     FROM json_each(?1) WHERE true
     ON CONFLICT (id_cuota) DO UPDATE SET id_contrato = excluded.id_contrato, n_cuota = excluded.n_cuota, fecha_vencimiento = excluded.fecha_vencimiento, estado = excluded.estado, activo = 1`,
  )
    .bind(json)
    .run();
  return cuotas.length;
}

// ---------- Corridas ----------
/** Solo las columnas públicas: `activo` es interno. */
const COLUMNAS_CONTRATO = "id_contrato, producto, modelo_rastreador, fecha_estado, dias_atraso";
const COLUMNAS_CUOTA = "id_cuota, id_contrato, n_cuota, fecha_vencimiento, estado";
type FilaCorrida = Omit<Corrida, "desactualizada">;
const aCorrida = (f: FilaCorrida, versionVigente: number): Corrida => ({
  ...f,
  desactualizada: f.reglas_version !== versionVigente,
});

export async function cerrarColgadas(db: D1Database): Promise<void> {
  const corte = new Date(Date.now() - MINUTOS_CORRIDA_COLGADA * 60_000).toISOString();
  await db.prepare("UPDATE corridas SET estado = 'fallida', error = 'tiempo_agotado' WHERE estado = 'procesando' AND creada_en < ?1").bind(corte).run();
}

/**
 * Sin id devuelve la última publicada del nivel (contrato por defecto); una corrida fallida nunca la reemplaza.
 * Con id y nivel, una corrida de otro nivel responde 409.
 */
export async function obtenerCorrida(db: D1Database, id?: string, nivel?: Nivel): Promise<Corrida> {
  if (id) await cerrarColgadas(db);
  const [f, v] = await Promise.all([
    id
      ? db.prepare("SELECT * FROM corridas WHERE id = ?1").bind(id).first<FilaCorrida>()
      : db.prepare("SELECT * FROM corridas WHERE estado = 'publicada' AND nivel = ?1 ORDER BY publicada_en DESC, rowid DESC LIMIT 1").bind(nivel ?? "contrato").first<FilaCorrida>(),
    db.prepare("SELECT max(version) AS v FROM reglas").first<{ v: number }>(),
  ]);
  if (!f) throw new ErrorApp(404, id ? "corrida_no_encontrada" : "sin_corrida_publicada", id ? "La corrida no existe" : "Aún no hay predicciones: crea una corrida");
  if (nivel && f.nivel !== nivel) throw new ErrorApp(409, "nivel_incorrecto", `La corrida es de nivel ${f.nivel}, no ${nivel}`);
  return aCorrida(f, v!.v);
}

export async function corridaPublicada(db: D1Database, id?: string, nivel: Nivel = "contrato"): Promise<Corrida> {
  const c = await obtenerCorrida(db, id, nivel);
  if (c.estado !== "publicada") throw new ErrorApp(409, "corrida_no_publicada", "La corrida no está publicada");
  return c;
}

async function corridaCuotasOpcional(db: D1Database): Promise<Corrida | null> {
  try {
    return await corridaPublicada(db, undefined, "cuota");
  } catch (e) {
    if (e instanceof ErrorApp && e.codigo === "sin_corrida_publicada") return null;
    throw e;
  }
}

/** Ordena por riesgo y marca el porcentaje de alerta. Empates por clave para que el resultado sea repetible. */
function marcar<T extends { probabilidad: number }>(items: T[], clave: (x: T) => string, elegible: (x: T) => boolean, porcentaje: number) {
  const orden = [...items].sort((a, b) => b.probabilidad - a.probabilidad || (clave(a) < clave(b) ? -1 : 1));
  let cupo = Math.ceil((orden.filter(elegible).length * porcentaje) / 100);
  return orden.map((x, i) => ({ ...x, posicion: i + 1, en_alerta: elegible(x) && cupo-- > 0 ? 1 : 0 }));
}
const elegibleContrato = (c: Contrato, r: Reglas) => !(c.producto !== null && r.productos_excluidos.includes(c.producto)) && (r.base_alerta === "todos" || c.dias_atraso < r.umbral_dias);

export function priorizar<T extends { id_contrato: string; probabilidad: number }>(predicciones: T[], contratos: Contrato[], r: Reglas) {
  const porId = new Map(contratos.map((c) => [c.id_contrato, c]));
  return marcar(predicciones, (x) => x.id_contrato, (x) => elegibleContrato(porId.get(x.id_contrato)!, r), r.porcentaje_alerta);
}

/** Solo las cuotas pendientes pueden quedar en alerta o contar en la base del porcentaje (no las refinanciadas ni las pagadas). */
export function priorizarCuotas<T extends { id_cuota: string; probabilidad: number }>(predicciones: T[], cuotas: Pick<Cuota, "id_cuota" | "id_contrato" | "estado">[], contratos: Contrato[], r: Reglas) {
  const q = new Map(cuotas.map((c) => [c.id_cuota, c]));
  const c = new Map(contratos.map((x) => [x.id_contrato, x]));
  const elegible = (x: T) => {
    const cuota = q.get(x.id_cuota)!;
    return cuota.estado === "pendiente" && elegibleContrato(c.get(cuota.id_contrato)!, r);
  };
  return marcar(predicciones, (x) => x.id_cuota, elegible, r.porcentaje_alerta);
}

/** Con indicadores el motivo lo calcula el backend; si no vienen, se usa el del modelo. */
function resolverMotivo(x: { motivo?: Motivo; dias_con_senal: number | null; indicadores?: Indicadores }, diasAtraso: number, reglas: Reglas): { motivo: Motivo; motivo_origen: "reglas" | "modelo" } {
  if (x.indicadores) return { motivo: clasificar(x.indicadores, x.dias_con_senal, diasAtraso, reglas), motivo_origen: "reglas" };
  if (x.motivo) return { motivo: x.motivo, motivo_origen: "modelo" };
  throw new ErrorApp(502, "modelo_respuesta_invalida", "La predicción no trae indicadores ni motivo");
}

/** Una alerta no puede quedar sin motivo: se deja para revisión humana. */
function riesgoSinMotivo<T extends { en_alerta: number; motivo: Motivo; motivo_origen: "reglas" | "modelo" }>(f: T): T {
  return f.en_alerta === 1 && f.motivo === "sin_alerta" ? { ...f, motivo: "riesgo_por_revisar", motivo_origen: "reglas" } : f;
}

const INSERTAR_CONTRATOS = `INSERT INTO predicciones (corrida_id, id_contrato, posicion, en_alerta, probabilidad, confianza, dias_con_senal, motivo, motivo_origen, indicadores, evidencias)
  SELECT ?1, value ->> 'id_contrato', value ->> 'posicion', value ->> 'en_alerta', value ->> 'probabilidad', value ->> 'confianza',
    value ->> 'dias_con_senal', value ->> 'motivo', value ->> 'motivo_origen', value -> 'indicadores', value -> 'evidencias'
  FROM json_each(?2)`;
const INSERTAR_CUOTAS = `INSERT INTO predicciones_cuota (corrida_id, id_cuota, id_contrato, posicion, en_alerta, probabilidad, confianza, dias_con_senal, motivo, motivo_origen, indicadores, evidencias, datos_hasta)
  SELECT ?1, value ->> 'id_cuota', value ->> 'id_contrato', value ->> 'posicion', value ->> 'en_alerta', value ->> 'probabilidad', value ->> 'confianza',
    value ->> 'dias_con_senal', value ->> 'motivo', value ->> 'motivo_origen', value -> 'indicadores', value -> 'evidencias', value ->> 'datos_hasta'
  FROM json_each(?2)`;

export async function crearCorrida(env: Entorno, fecha_corte: string, nivel: Nivel, archivo?: RespuestaModelo | RespuestaModeloCuotas): Promise<Corrida> {
  const db = env.DB;
  const origen = archivo ? "archivo" : modoModelo(env);
  await cerrarColgadas(db);
  const { version, reglas } = await reglasVigentes(db);
  const { results: contratos } = await db.prepare(`SELECT ${COLUMNAS_CONTRATO} FROM contratos WHERE activo = 1 ORDER BY id_contrato`).all<Contrato>();
  if (!contratos.length) throw new ErrorApp(409, "sin_contratos", "No hay contratos cargados");
  if (contratos.length > 1000) throw new ErrorApp(422, "demasiados_contratos", "El máximo es 1000 contratos por corrida");
  const ids = contratos.map((c) => c.id_contrato);
  exigirIdsPermitidos(env, ids);
  const futuros = contratos.filter((c) => c.fecha_estado > fecha_corte).length;
  if (futuros) {
    throw new ErrorApp(422, "fuga_temporal", "Hay contratos con información posterior a la fecha de corte", { contratos: futuros });
  }
  let cuotas: Cuota[] = [];
  if (nivel === "cuota") {
    ({ results: cuotas } = await db.prepare(`SELECT ${COLUMNAS_CUOTA} FROM cuotas WHERE activo = 1 AND id_contrato IN (SELECT id_contrato FROM contratos WHERE activo = 1) ORDER BY id_cuota`).all<Cuota>());
    if (!cuotas.length) throw new ErrorApp(409, "sin_cuotas", "No hay cuotas cargadas");
    if (cuotas.length > 1000) throw new ErrorApp(422, "demasiadas_cuotas", "El máximo es 1000 cuotas por corrida");
    exigirIdsPermitidos(env, cuotas.map((q) => q.id_cuota));
  }
  // El archivo también debe cumplir la regla de datos ficticios, aunque luego se compare con lo cargado.
  if (archivo) exigirIdsPermitidos(env, (archivo.predicciones as { id_cuota?: string; id_contrato: string }[]).flatMap((x) => (x.id_cuota ? [x.id_cuota, x.id_contrato] : [x.id_contrato])));
  const total = nivel === "cuota" ? cuotas.length : ids.length;
  const id = crypto.randomUUID();
  try {
    await db
      .prepare("INSERT INTO corridas (id, nivel, fecha_corte, reglas_version, origen, estado, total, creada_en) VALUES (?1, ?2, ?3, ?4, ?5, 'procesando', ?6, ?7)")
      .bind(id, nivel, fecha_corte, version, origen, total, ahora())
      .run();
  } catch (e) {
    if (String(e).includes("UNIQUE")) throw new ErrorApp(409, "corrida_en_proceso", "Ya hay una corrida en proceso");
    throw e;
  }
  try {
    const atraso = new Map(contratos.map((c) => [c.id_contrato, c.dias_atraso]));
    let insertar: D1PreparedStatement;
    let modelo: { modelo_id: string; version: string };
    // Se valida todo el conjunto, venga de donde venga.
    if (nivel === "contrato") {
      const p = { fecha_corte, umbral_dias: reglas.umbral_dias, ventana_dias: reglas.ventana_dias };
      const r = validarRespuesta(archivo ?? (await predecir(env, p, contratos)), p, ids);
      const resueltas = r.predicciones.map((x) => ({ ...x, ...resolverMotivo(x, atraso.get(x.id_contrato)!, reglas) }));
      insertar = db.prepare(INSERTAR_CONTRATOS).bind(id, JSON.stringify(priorizar(resueltas, contratos, reglas).map(riesgoSinMotivo)));
      modelo = r;
    } else {
      const p = { fecha_corte, umbral_dias: reglas.umbral_dias };
      const r = validarRespuestaCuotas(archivo ?? (await predecirCuotas(env, p, cuotas, contratos)), p, cuotas);
      const porCuota = new Map(cuotas.map((q) => [q.id_cuota, q]));
      const porContrato = new Map(contratos.map((c) => [c.id_contrato, c]));
      const resueltas = r.predicciones.map((x) => {
        const c = porContrato.get(x.id_contrato)!;
        return { ...x, ...resolverMotivo(x, atrasoParaCuota(c.fecha_estado, porCuota.get(x.id_cuota)!.fecha_vencimiento, c.dias_atraso), reglas) };
      });
      insertar = db.prepare(INSERTAR_CUOTAS).bind(id, JSON.stringify(priorizarCuotas(resueltas, cuotas, contratos, reglas).map(riesgoSinMotivo)));
      modelo = r;
    }
    // batch es una transacción: o se publica todo, o nada.
    const [, cambio] = await db.batch([
      insertar,
      db
        .prepare("UPDATE corridas SET estado = 'publicada', modelo_id = ?2, modelo_version = ?3, publicada_en = ?4 WHERE id = ?1 AND estado = 'procesando'")
        .bind(id, modelo.modelo_id, modelo.version, ahora()),
    ]);
    if (cambio!.meta.changes !== 1) throw new ErrorApp(409, "corrida_vencida", "La corrida tardó demasiado y se descartó");
  } catch (e) {
    const err = e instanceof ErrorApp ? e : new ErrorApp(500, "error_interno", "No se pudo completar la corrida");
    await db.prepare("UPDATE corridas SET estado = 'fallida', error = ?2 WHERE id = ?1 AND estado = 'procesando'").bind(id, err.codigo).run();
    if (!(e instanceof ErrorApp)) console.error("corrida_fallida", (e as Error).name);
    throw new ErrorApp(err.estado, err.codigo, err.message, { corrida_id: id, causa: err.detalle });
  }
  return obtenerCorrida(db, id);
}

// ---------- Contratos con riesgo ----------
export interface FilaRiesgo extends Contrato {
  posicion: number;
  en_alerta: number;
  probabilidad: number;
  confianza: "alta" | "media" | "baja";
  dias_con_senal: number | null;
  motivo: Motivo;
  motivo_origen: "reglas" | "modelo";
  indicadores: string | null;
  evidencias: string;
  ultima_decision: "aprobar" | "editar" | "descartar" | null;
}
const SELECT_RIESGO = `SELECT c.id_contrato, c.producto, c.modelo_rastreador, c.fecha_estado, c.dias_atraso, p.posicion, p.en_alerta, p.probabilidad, p.confianza, p.dias_con_senal, p.motivo, p.motivo_origen, p.indicadores, p.evidencias,
  (SELECT d.tipo FROM decisiones d JOIN analisis a ON a.id = d.analisis_id
   WHERE d.id_contrato = p.id_contrato AND a.corrida_id = p.corrida_id ORDER BY d.creada_en DESC, d.rowid DESC LIMIT 1) AS ultima_decision
  FROM predicciones p JOIN contratos c ON c.id_contrato = p.id_contrato`;

export async function listar(db: D1Database, corridaId: string, f: { desde: number; limite: number; solo_alertas: boolean; motivo?: string }) {
  const { results } = await db
    .prepare(`${SELECT_RIESGO} WHERE p.corrida_id = ?1 AND p.posicion > ?2 AND (?3 = 0 OR p.en_alerta = 1) AND (?4 IS NULL OR p.motivo = ?4) ORDER BY p.posicion LIMIT ?5`)
    .bind(corridaId, f.desde, f.solo_alertas ? 1 : 0, f.motivo ?? null, f.limite + 1)
    .all<FilaRiesgo>();
  const filas = results.slice(0, f.limite);
  return { filas, siguiente: results.length > f.limite ? filas.at(-1)!.posicion : null };
}

export async function ficha(db: D1Database, corridaId: string, id: string): Promise<FilaRiesgo> {
  const f = await db.prepare(`${SELECT_RIESGO} WHERE p.corrida_id = ?1 AND p.id_contrato = ?2`).bind(corridaId, id).first<FilaRiesgo>();
  if (!f) throw new ErrorApp(404, "contrato_no_encontrado", "El contrato no está en esta corrida");
  return f;
}

// ---------- Cuotas con riesgo ----------
export interface FilaCuota extends Cuota {
  posicion: number;
  en_alerta: number;
  probabilidad: number;
  confianza: "alta" | "media" | "baja";
  dias_con_senal: number | null;
  motivo: Motivo;
  motivo_origen: "reglas" | "modelo";
  datos_hasta: string;
}

export async function listarCuotas(db: D1Database, corridaId: string, f: { desde: number; limite: number; solo_alertas: boolean; motivo?: string; id_contrato?: string }) {
  const { results } = await db
    .prepare(
      `SELECT q.id_cuota, q.id_contrato, q.n_cuota, q.fecha_vencimiento, q.estado, p.posicion, (p.en_alerta = 1 AND q.estado = 'pendiente') AS en_alerta, p.probabilidad, p.confianza, p.dias_con_senal, p.motivo, p.motivo_origen, p.datos_hasta
       FROM predicciones_cuota p JOIN cuotas q ON q.id_cuota = p.id_cuota
       WHERE p.corrida_id = ?1 AND p.posicion > ?2 AND (?3 = 0 OR (p.en_alerta = 1 AND q.estado = 'pendiente')) AND (?4 IS NULL OR p.motivo = ?4) AND (?5 IS NULL OR p.id_contrato = ?5)
       ORDER BY p.posicion LIMIT ?6`,
    )
    .bind(corridaId, f.desde, f.solo_alertas ? 1 : 0, f.motivo ?? null, f.id_contrato ?? null, f.limite + 1)
    .all<FilaCuota>();
  const filas = results.slice(0, f.limite);
  return { filas, siguiente: results.length > f.limite ? filas.at(-1)!.posicion : null };
}

interface FilaCuotaFicha {
  id_cuota: string;
  n_cuota: number;
  fecha_vencimiento: string;
  estado: Cuota["estado"];
  posicion: number | null;
  en_alerta: number | null;
  probabilidad: number | null;
  confianza: "alta" | "media" | "baja" | null;
  dias_con_senal: number | null;
  motivo: Motivo | null;
  motivo_origen: "reglas" | "modelo" | null;
  datos_hasta: string | null;
  indicadores: string | null;
  evidencias: string | null;
}

/** Cuotas del contrato con su predicción en la última corrida de cuotas (o null). */
export async function cuotasDeContrato(db: D1Database, id: string) {
  const corrida = await corridaCuotasOpcional(db);
  const { results } = await db
    .prepare(
      `SELECT q.id_cuota, q.n_cuota, q.fecha_vencimiento, q.estado, p.posicion, (p.en_alerta = 1 AND q.estado = 'pendiente') AS en_alerta, p.probabilidad, p.confianza, p.dias_con_senal, p.motivo, p.motivo_origen, p.datos_hasta, p.indicadores, p.evidencias
       FROM cuotas q LEFT JOIN predicciones_cuota p ON p.id_cuota = q.id_cuota AND p.corrida_id = ?2
       WHERE q.id_contrato = ?1 ORDER BY q.fecha_vencimiento, q.id_cuota`,
    )
    .bind(id, corrida?.id ?? "")
    .all<FilaCuotaFicha>();
  const cuotas = results.map((f) => ({
    id_cuota: f.id_cuota,
    n_cuota: f.n_cuota,
    fecha_vencimiento: f.fecha_vencimiento,
    estado: f.estado,
    prediccion:
      f.posicion === null
        ? null
        : {
            posicion: f.posicion,
            en_alerta: f.en_alerta === 1,
            probabilidad: f.probabilidad!,
            confianza: f.confianza!,
            dias_con_senal: f.dias_con_senal,
            motivo: f.motivo!,
            motivo_origen: f.motivo_origen!,
            datos_hasta: f.datos_hasta!,
            indicadores: f.indicadores ? (JSON.parse(f.indicadores) as Indicadores) : null,
            evidencias: JSON.parse(f.evidencias!) as PrediccionModelo["evidencias"],
          },
  }));
  return { corrida_cuotas: corrida, cuotas };
}

// ---------- Análisis del agente ----------
interface FilaAnalisis {
  id: string;
  corrida_id: string;
  id_contrato: string;
  reglas_version: number;
  origen: Analisis["origen"];
  contenido: string;
  creado_en: string;
}
const aAnalisis = (f: FilaAnalisis): Analisis => {
  const x = JSON.parse(f.contenido) as PropuestaAgente & { aviso: string | null; proveedor?: Analisis["proveedor"]; intentos?: Analisis["intentos"] };
  return {
    // Los análisis anteriores a la cadena de proveedores no traen estos campos.
    proveedor: null,
    intentos: [],
    id: f.id,
    corrida_id: f.corrida_id,
    id_contrato: f.id_contrato,
    reglas_version: f.reglas_version,
    origen: f.origen,
    creado_en: f.creado_en,
    requiere_revision: true,
    requiere_autorizacion: requiereAutorizacion(x.accion),
    complementaria: x.motivo === "sin_senal" && x.accion !== "revision_tecnica" ? "revision_tecnica" : null,
    ...x,
  };
};

export async function ultimoAnalisis(db: D1Database, corridaId: string, id: string, version: number): Promise<Analisis | null> {
  const f = await db
    .prepare("SELECT * FROM analisis WHERE corrida_id = ?1 AND id_contrato = ?2 AND reglas_version = ?3 ORDER BY creado_en DESC, rowid DESC LIMIT 1")
    .bind(corridaId, id, version)
    .first<FilaAnalisis>();
  return f && aAnalisis(f);
}

export async function corridaParaGestion(db: D1Database): Promise<Corrida> {
  const c = await corridaPublicada(db);
  if (c.desactualizada) throw new ErrorApp(409, "corrida_desactualizada", "Las reglas cambiaron: crea una corrida nueva antes de gestionar casos");
  return c;
}

/** Lo ya gestionado con el contrato (de cualquier corrida) determina qué acciones siguen siendo oportunas. */
export async function contextoAccion(db: D1Database, f: FilaRiesgo, reglas: Reglas): Promise<ContextoAcciones> {
  const { results } = await db
    .prepare("SELECT accion, creada_en FROM decisiones WHERE id_contrato = ?1 AND tipo IN ('aprobar', 'editar') AND accion IS NOT NULL ORDER BY creada_en, rowid")
    .bind(f.id_contrato)
    .all<{ accion: string; creada_en: string }>();
  // También cuenta una cuota pendiente en alerta en la última corrida de cuotas vigente.
  const cuotas = await corridaCuotasOpcional(db);
  const cuotaEnAlerta =
    !!cuotas &&
    !cuotas.desactualizada &&
    !!(await db
      .prepare("SELECT 1 AS x FROM predicciones_cuota p JOIN cuotas q ON q.id_cuota = p.id_cuota WHERE p.corrida_id = ?1 AND p.id_contrato = ?2 AND p.en_alerta = 1 AND q.estado = 'pendiente' AND q.activo = 1 LIMIT 1")
      .bind(cuotas.id, f.id_contrato)
      .first());
  return {
    en_alerta: f.en_alerta === 1 || cuotaEnAlerta,
    dias_atraso: f.dias_atraso,
    historial: historialPagos(f.indicadores ? (JSON.parse(f.indicadores) as Indicadores) : null, reglas),
    recordatorios_previos: results.filter((r) => r.accion === "recordatorio").length,
    averia_consultada: results.some((r) => r.accion === "consultar_averia"),
    ultimo_contacto: results.filter((r) => esContacto(r.accion)).at(-1)?.creada_en ?? null,
    ahora: ahora(),
  };
}

export async function analizar(env: Entorno, id: string, antesDeLlamar: () => Promise<void>): Promise<Analisis> {
  const db = env.DB;
  const modo = modoAgente(env);
  const corrida = await corridaParaGestion(db);
  const [f, { version, reglas }] = await Promise.all([ficha(db, corrida.id, id), reglasVigentes(db)]);
  const [previo, contexto] = await Promise.all([ultimoAnalisis(db, corrida.id, id, version), contextoAccion(db, f, reglas)]);
  // Un análisis ya decidido puede quedar obsoleto: se reutiliza solo si su acción sigue permitida.
  if (previo && previo.origen === modo && accionesPermitidas(previo.motivo, contexto, reglas).includes(previo.accion)) return previo;
  await antesDeLlamar();

  const { probabilidad, confianza, dias_con_senal, motivo } = f;
  const prediccion: Prediccion = { probabilidad, confianza, dias_con_senal, motivo, evidencias: JSON.parse(f.evidencias) as PrediccionModelo["evidencias"] };
  const caso = { prediccion, producto: f.producto, dias_atraso: f.dias_atraso, reglas, contexto };
  // Una cadena mal escrita es un error de configuración: no se oculta con la plantilla.
  if (modo === "api") cadenaAgente(env);
  const { propuesta: x, origen, proveedor, intentos, aviso } = await proponer(env, caso);
  const errores = verificar(x, prediccion, reglas, contexto);
  if (errores.length) throw new ErrorApp(422, "sin_propuesta_valida", "Ninguna propuesta cumple las reglas vigentes; revisa el caso manualmente", errores);
  const fila: FilaAnalisis = {
    id: crypto.randomUUID(),
    corrida_id: corrida.id,
    id_contrato: id,
    reglas_version: version,
    origen,
    contenido: JSON.stringify({ ...x, aviso, proveedor, intentos }),
    creado_en: ahora(),
  };
  await db
    .prepare("INSERT INTO analisis (id, corrida_id, id_contrato, reglas_version, origen, contenido, creado_en) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)")
    .bind(fila.id, fila.corrida_id, fila.id_contrato, fila.reglas_version, fila.origen, fila.contenido, fila.creado_en)
    .run();
  return aAnalisis(fila);
}
