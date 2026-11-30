import { ErrorApp, exigirIdsPermitidos, type Entorno } from "../entorno";
import { modoAgente, plantilla, proponer } from "../conectores/agente";
import { modoModelo, predecir, validarRespuesta } from "../conectores/modelo";
import { Reglas, type Analisis, type Contrato, type Corrida, type PrediccionModelo, type PropuestaAgente, type RespuestaModelo } from "../esquemas";
import { verificar } from "./verificador";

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

// ---------- Contratos ----------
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
       fecha_estado = excluded.fecha_estado, dias_atraso = excluded.dias_atraso`,
  )
    .bind(JSON.stringify(contratos))
    .run();
  return contratos.length;
}

// ---------- Corridas ----------
type FilaCorrida = Omit<Corrida, "desactualizada">;
const aCorrida = (f: FilaCorrida, versionVigente: number): Corrida => ({
  ...f,
  desactualizada: f.reglas_version !== versionVigente,
});

async function cerrarColgadas(db: D1Database): Promise<void> {
  const corte = new Date(Date.now() - MINUTOS_CORRIDA_COLGADA * 60_000).toISOString();
  await db.prepare("UPDATE corridas SET estado = 'fallida', error = 'tiempo_agotado' WHERE estado = 'procesando' AND creada_en < ?1").bind(corte).run();
}

/** Sin id devuelve la última publicada; una corrida fallida nunca la reemplaza. */
export async function obtenerCorrida(db: D1Database, id?: string): Promise<Corrida> {
  if (id) await cerrarColgadas(db);
  const [f, v] = await Promise.all([
    id
      ? db.prepare("SELECT * FROM corridas WHERE id = ?1").bind(id).first<FilaCorrida>()
      : db.prepare("SELECT * FROM corridas WHERE estado = 'publicada' ORDER BY publicada_en DESC, rowid DESC LIMIT 1").first<FilaCorrida>(),
    db.prepare("SELECT max(version) AS v FROM reglas").first<{ v: number }>(),
  ]);
  if (!f) throw new ErrorApp(404, id ? "corrida_no_encontrada" : "sin_corrida_publicada", id ? "La corrida no existe" : "Aún no hay predicciones: crea una corrida");
  return aCorrida(f, v!.v);
}

export async function corridaPublicada(db: D1Database, id?: string): Promise<Corrida> {
  const c = await obtenerCorrida(db, id);
  if (c.estado !== "publicada") throw new ErrorApp(409, "corrida_no_publicada", "La corrida no está publicada");
  return c;
}

/** Ordena por riesgo y marca el porcentaje de alerta. Empates por id para que el resultado sea repetible. */
export function priorizar(predicciones: PrediccionModelo[], contratos: Contrato[], r: Reglas) {
  const porId = new Map(contratos.map((c) => [c.id_contrato, c]));
  const elegible = (id: string) => {
    const c = porId.get(id)!;
    return !r.productos_excluidos.includes(c.producto) && (r.base_alerta === "todos" || c.dias_atraso < r.umbral_dias);
  };
  const orden = [...predicciones].sort((a, b) => b.probabilidad - a.probabilidad || (a.id_contrato < b.id_contrato ? -1 : 1));
  let cupo = Math.ceil((orden.filter((x) => elegible(x.id_contrato)).length * r.porcentaje_alerta) / 100);
  return orden.map((x, i) => ({ ...x, posicion: i + 1, en_alerta: elegible(x.id_contrato) && cupo-- > 0 ? 1 : 0 }));
}

export async function crearCorrida(env: Entorno, fecha_corte: string, archivo?: RespuestaModelo): Promise<Corrida> {
  const db = env.DB;
  const origen = archivo ? "archivo" : modoModelo(env);
  await cerrarColgadas(db);
  const { version, reglas } = await reglasVigentes(db);
  const { results: contratos } = await db.prepare("SELECT * FROM contratos ORDER BY id_contrato").all<Contrato>();
  if (!contratos.length) throw new ErrorApp(409, "sin_contratos", "No hay contratos cargados");
  if (contratos.length > 1000) throw new ErrorApp(422, "demasiados_contratos", "El máximo es 1000 contratos por corrida");
  const ids = contratos.map((c) => c.id_contrato);
  exigirIdsPermitidos(env, ids);
  const futuros = contratos.filter((c) => c.fecha_estado > fecha_corte).length;
  if (futuros) {
    throw new ErrorApp(422, "fuga_temporal", "Hay contratos con información posterior a la fecha de corte", { contratos: futuros });
  }
  const id = crypto.randomUUID();
  try {
    await db
      .prepare("INSERT INTO corridas (id, fecha_corte, reglas_version, origen, estado, total, creada_en) VALUES (?1, ?2, ?3, ?4, 'procesando', ?5, ?6)")
      .bind(id, fecha_corte, version, origen, ids.length, ahora())
      .run();
  } catch (e) {
    if (String(e).includes("UNIQUE")) throw new ErrorApp(409, "corrida_en_proceso", "Ya hay una corrida en proceso");
    throw e;
  }
  try {
    const p = { fecha_corte, umbral_dias: reglas.umbral_dias, ventana_dias: reglas.ventana_dias };
    // Se valida todo el conjunto, venga de donde venga.
    const r = validarRespuesta(archivo ?? (await predecir(env, p, contratos)), p, ids);
    const filas = priorizar(r.predicciones, contratos, reglas);
    // batch es una transacción: o se publica todo, o nada.
    const [, cambio] = await db.batch([
      db
        .prepare(
          `INSERT INTO predicciones (corrida_id, id_contrato, posicion, en_alerta, probabilidad, confianza, dias_con_senal, motivo, evidencias)
           SELECT ?1, value ->> 'id_contrato', value ->> 'posicion', value ->> 'en_alerta', value ->> 'probabilidad',
             value ->> 'confianza', value ->> 'dias_con_senal', value ->> 'motivo', value -> 'evidencias'
           FROM json_each(?2)`,
        )
        .bind(id, JSON.stringify(filas)),
      db
        .prepare("UPDATE corridas SET estado = 'publicada', modelo_id = ?2, modelo_version = ?3, publicada_en = ?4 WHERE id = ?1 AND estado = 'procesando'")
        .bind(id, r.modelo_id, r.version, ahora()),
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
  motivo: PrediccionModelo["motivo"];
  evidencias: string;
  ultima_decision: "aprobar" | "editar" | "descartar" | null;
}
const SELECT_RIESGO = `SELECT c.*, p.posicion, p.en_alerta, p.probabilidad, p.confianza, p.dias_con_senal, p.motivo, p.evidencias,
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
const aAnalisis = (f: FilaAnalisis): Analisis => ({
  id: f.id,
  corrida_id: f.corrida_id,
  id_contrato: f.id_contrato,
  reglas_version: f.reglas_version,
  origen: f.origen,
  creado_en: f.creado_en,
  requiere_revision: true,
  ...(JSON.parse(f.contenido) as PropuestaAgente & { aviso: string | null }),
});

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

export async function analizar(env: Entorno, id: string, antesDeLlamar: () => Promise<void>): Promise<Analisis> {
  const db = env.DB;
  const modo = modoAgente(env);
  const corrida = await corridaParaGestion(db);
  const [f, { version, reglas }] = await Promise.all([ficha(db, corrida.id, id), reglasVigentes(db)]);
  const previo = await ultimoAnalisis(db, corrida.id, id, version);
  if (previo && previo.origen === modo) return previo;
  await antesDeLlamar();

  const { probabilidad, confianza, dias_con_senal, motivo } = f;
  const prediccion = { probabilidad, confianza, dias_con_senal, motivo, evidencias: JSON.parse(f.evidencias) as PrediccionModelo["evidencias"] };
  const caso = { prediccion, producto: f.producto, dias_atraso: f.dias_atraso, reglas };
  let origen: Analisis["origen"] = modo;
  let aviso: string | null = null;
  let x: PropuestaAgente;
  try {
    x = await proponer(env, caso);
  } catch (e) {
    if (!(e instanceof ErrorApp)) throw e;
    const pista = (e.detalle as { pista?: string } | undefined)?.pista;
    origen = "plantilla";
    aviso = pista ? `${e.codigo}:${pista}` : e.codigo;
    x = plantilla(caso);
  }
  const errores = verificar(x, prediccion, reglas);
  if (errores.length) throw new ErrorApp(422, "sin_propuesta_valida", "Ninguna propuesta cumple las reglas vigentes; revisa el caso manualmente", errores);
  const fila: FilaAnalisis = {
    id: crypto.randomUUID(),
    corrida_id: corrida.id,
    id_contrato: id,
    reglas_version: version,
    origen,
    contenido: JSON.stringify({ ...x, aviso }),
    creado_en: ahora(),
  };
  await db
    .prepare("INSERT INTO analisis (id, corrida_id, id_contrato, reglas_version, origen, contenido, creado_en) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)")
    .bind(fila.id, fila.corrida_id, fila.id_contrato, fila.reglas_version, fila.origen, fila.contenido, fila.creado_en)
    .run();
  return aAnalisis(fila);
}
