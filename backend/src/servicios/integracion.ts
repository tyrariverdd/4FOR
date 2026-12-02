import { ErrorApp, exigirIdsPermitidos, type Entorno } from "../entorno";
import { catalogoModelo, estadoModelo, modoModelo } from "../conectores/modelo";
import { NIVELES, type Actualizacion, type Contrato, type Cuota, type Integracion, type Nivel, type ResultadoCorrida } from "../esquemas";
import { cerrarColgadas, crearCorrida, obtenerCorrida } from "./datos";

type Sincronizados = Actualizacion["sincronizados"];
const CERO: Sincronizados = { contratos: 0, cuotas: 0, desactivados: { contratos: 0, cuotas: 0 } };
// Cada instrucción del lote solo actúa si no hay una corrida en curso.
const SIN_CORRIDA = "NOT EXISTS (SELECT 1 FROM corridas WHERE estado = 'procesando')";

/** Estado para mostrar: nunca responde con error 5xx por una falla del servicio. */
export async function estadoIntegracion(env: Entorno): Promise<Integracion> {
  const modo = modoModelo(env);
  if (modo === "mock") return { modo, conectado: false, modelo: null, error: "modelo_simulado" };
  try {
    const e = await estadoModelo(env);
    return { modo, conectado: true, modelo: { modelo_id: e.modelo_id, version: e.version, niveles: e.niveles }, error: null };
  } catch (e) {
    if (e instanceof ErrorApp) return { modo, conectado: false, modelo: null, error: e.codigo };
    throw e;
  }
}

/**
 * Deja activo exactamente lo recibido y desactiva lo demás, en una sola transacción. Valida antes de escribir.
 * Con cuotas null no toca las cuotas. Nada se borra: el historial de lo inactivo sigue en las corridas anteriores.
 */
export async function sincronizar(env: Entorno, contratos: Contrato[], cuotas: Cuota[] | null): Promise<Sincronizados> {
  const db = env.DB;
  if (!contratos.length) throw new ErrorApp(502, "catalogo_vacio", "El servicio no publicó contratos; no se cambió nada");
  exigirIdsPermitidos(env, [...contratos.map((c) => c.id_contrato), ...(cuotas ?? []).map((q) => q.id_cuota)]);
  const ids = new Set(contratos.map((c) => c.id_contrato));
  if (ids.size !== contratos.length) throw new ErrorApp(422, "contratos_duplicados", "Hay contratos repetidos");
  if (cuotas) {
    if (new Set(cuotas.map((q) => q.id_cuota)).size !== cuotas.length) throw new ErrorApp(422, "cuotas_duplicadas", "Hay cuotas repetidas");
    if (new Set(cuotas.map((q) => `${q.id_contrato}|${q.n_cuota}`)).size !== cuotas.length) throw new ErrorApp(422, "cuotas_duplicadas", "Hay cuotas con el mismo contrato y número de cuota");
    if (cuotas.some((q) => !ids.has(q.id_contrato))) throw new ErrorApp(422, "contratos_inexistentes", "Hay cuotas de contratos que no están en el catálogo");
  }
  await cerrarColgadas(db);
  const enCurso = () => new ErrorApp(409, "corrida_en_proceso", "Hay una corrida en proceso; espera a que termine");
  if (await db.prepare("SELECT 1 AS x FROM corridas WHERE estado = 'procesando' LIMIT 1").first()) throw enCurso();
  const cj = JSON.stringify(cuotas ?? []);
  if (cuotas) {
    const choques = await db
      .prepare(`SELECT count(*) AS n FROM json_each(?1) j JOIN cuotas c ON c.id_contrato = j.value ->> 'id_contrato' AND c.n_cuota = j.value ->> 'n_cuota' AND c.id_cuota <> j.value ->> 'id_cuota'`)
      .bind(cj)
      .first<{ n: number }>();
    if (choques!.n) throw new ErrorApp(409, "n_cuota_en_conflicto", "Hay cuotas cuyo número ya lo usa otra cuota guardada del mismo contrato", { cuotas: choques!.n });
  }

  const contratosJson = JSON.stringify(contratos);
  const lote = [
    db
      .prepare(
        `INSERT INTO contratos (id_contrato, producto, modelo_rastreador, fecha_estado, dias_atraso, activo)
         SELECT value ->> 'id_contrato', value ->> 'producto', value ->> 'modelo_rastreador', value ->> 'fecha_estado', value ->> 'dias_atraso', 1
         FROM json_each(?1) WHERE ${SIN_CORRIDA}
         ON CONFLICT (id_contrato) DO UPDATE SET producto = excluded.producto, modelo_rastreador = excluded.modelo_rastreador,
           fecha_estado = excluded.fecha_estado, dias_atraso = excluded.dias_atraso, activo = 1`,
      )
      .bind(contratosJson),
    db
      .prepare(`UPDATE contratos SET activo = 0 WHERE activo = 1 AND id_contrato NOT IN (SELECT value ->> 'id_contrato' FROM json_each(?1)) AND ${SIN_CORRIDA}`)
      .bind(contratosJson),
  ];
  if (cuotas) {
    lote.push(
      db
        .prepare(
          `INSERT INTO cuotas (id_cuota, id_contrato, n_cuota, fecha_vencimiento, estado, activo)
           SELECT value ->> 'id_cuota', value ->> 'id_contrato', value ->> 'n_cuota', value ->> 'fecha_vencimiento', value ->> 'estado', 1
           FROM json_each(?1) WHERE ${SIN_CORRIDA}
           ON CONFLICT (id_cuota) DO UPDATE SET id_contrato = excluded.id_contrato, n_cuota = excluded.n_cuota,
             fecha_vencimiento = excluded.fecha_vencimiento, estado = excluded.estado, activo = 1`,
        )
        .bind(cj),
      db.prepare(`UPDATE cuotas SET activo = 0 WHERE activo = 1 AND id_cuota NOT IN (SELECT value ->> 'id_cuota' FROM json_each(?1)) AND ${SIN_CORRIDA}`).bind(cj),
    );
  }
  // batch es una transacción: o se aplica todo, o nada.
  const r = await db.batch(lote);
  if (r[0]!.meta.changes !== contratos.length) throw enCurso();
  return {
    contratos: contratos.length,
    cuotas: cuotas?.length ?? 0,
    desactivados: { contratos: r[1]!.meta.changes, cuotas: cuotas ? r[3]!.meta.changes : 0 },
  };
}

/**
 * Trae el catálogo del servicio, lo sincroniza y publica las corridas de los niveles disponibles,
 * primero el corte más antiguo (si empatan, contrato): un contrato con estado posterior al corte impediría repetir uno anterior.
 */
export async function actualizarDesdeModelo(env: Entorno): Promise<Actualizacion> {
  if (modoModelo(env) === "mock") throw new ErrorApp(409, "modelo_simulado", "El modelo está en modo simulado: no hay servicio al que conectarse");
  const estado = await estadoModelo(env);
  const cortes = new Map<Nivel, string>();
  const corridas: ResultadoCorrida[] = [];
  for (const n of NIVELES) {
    const x = estado.niveles[n];
    if (x.disponible) cortes.set(n, x.fecha_corte);
    else corridas.push({ nivel: n, estado: "no_disponible", corrida: null, error: x.motivo });
  }
  if (!cortes.size) throw new ErrorApp(502, "sin_corridas_publicadas", "El servicio no tiene ningún nivel disponible", { sincronizados: CERO, corridas });

  const catalogo = await catalogoModelo(env, cortes.has("cuota"));
  const sincronizados = await sincronizar(env, catalogo.contratos, catalogo.cuotas);

  const orden = [...cortes].sort(([a, fa], [b, fb]) => (fa < fb ? -1 : fa > fb ? 1 : NIVELES.indexOf(a) - NIVELES.indexOf(b)));
  const hechas: ResultadoCorrida[] = [];
  for (const [nivel, fecha] of orden) {
    try {
      hechas.push({ nivel, estado: "publicada", corrida: await crearCorrida(env, fecha, nivel), error: null });
    } catch (e) {
      if (!(e instanceof ErrorApp)) throw e;
      const id = (e.detalle as { corrida_id?: string } | undefined)?.corrida_id;
      hechas.push({ nivel, estado: "fallida", corrida: id ? await obtenerCorrida(env.DB, id) : null, error: e.codigo });
    }
  }
  const resultado = { sincronizados, corridas: [...hechas, ...corridas] };
  if (!hechas.some((h) => h.estado === "publicada")) throw new ErrorApp(502, "sin_corridas_publicadas", "No se publicó ninguna corrida", resultado);
  return resultado;
}
