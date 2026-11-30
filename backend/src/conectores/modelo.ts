import { ErrorApp, opcion, secreto, type Entorno } from "../entorno";
import { RespuestaModelo, type Contrato, type PeticionModelo, type PrediccionModelo } from "../esquemas";
import { pedirJson, urlSegura } from "./http";

export type Parametros = Omit<PeticionModelo, "contratos">;
const TAMANO_LOTE = 100;

export const modoModelo = (env: Entorno) => opcion("MODELO_MODO", env.MODELO_MODO, ["mock", "api"] as const);

export async function predecir(env: Entorno, p: Parametros, contratos: Contrato[]): Promise<RespuestaModelo> {
  return modoModelo(env) === "mock" ? predecirMock(p, contratos) : predecirApi(env, p, contratos.map((c) => c.id_contrato));
}

/** Rechaza cualquier respuesta incompleta o hecha con otros parámetros. Lanza antes de publicar nada. */
export function validarRespuesta(crudo: unknown, p: Parametros, ids: string[]): RespuestaModelo {
  const r = RespuestaModelo.safeParse(crudo);
  if (!r.success) {
    const problemas = r.error.issues.slice(0, 5).map((i) => ({ campo: i.path.join("."), problema: i.message }));
    throw new ErrorApp(502, "modelo_respuesta_invalida", "La respuesta del modelo no cumple el contrato", problemas);
  }
  const d = r.data;
  for (const k of ["fecha_corte", "umbral_dias", "ventana_dias"] as const) {
    if (d[k] !== p[k]) throw new ErrorApp(502, "modelo_parametros_distintos", `El modelo respondió con otro valor de ${k}`);
  }
  const recibidos = new Set(d.predicciones.map((x) => x.id_contrato));
  const esperados = new Set(ids);
  const faltantes = ids.filter((id) => !recibidos.has(id)).length;
  const sobrantes = [...recibidos].filter((id) => !esperados.has(id)).length;
  const duplicados = d.predicciones.length - recibidos.size;
  if (faltantes || sobrantes || duplicados) {
    throw new ErrorApp(502, "modelo_contratos_no_coinciden", "El modelo no devolvió exactamente los contratos pedidos", {
      faltantes,
      sobrantes,
      duplicados,
    });
  }
  return d;
}

async function predecirApi(env: Entorno, p: Parametros, ids: string[]): Promise<RespuestaModelo> {
  const url = `${urlSegura("MODELO_API_URL", env.MODELO_API_URL)}/v1/predict`;
  const clave = secreto("MODELO_API_KEY", env.MODELO_API_KEY);
  const lotes: string[][] = [];
  for (let i = 0; i < ids.length; i += TAMANO_LOTE) lotes.push(ids.slice(i, i + TAMANO_LOTE));
  const partes = await Promise.all(
    lotes.map(async (contratos) => {
      const crudo = await pedirJson(
        url,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": clave },
          body: JSON.stringify({ ...p, contratos } satisfies PeticionModelo),
        },
        { servicio: "modelo", tiempoMs: 30_000 },
      );
      return validarRespuesta(crudo, p, contratos);
    }),
  );
  const base = partes[0]!;
  if (partes.some((x) => x.modelo_id !== base.modelo_id || x.version !== base.version)) {
    throw new ErrorApp(502, "modelo_version_mezclada", "El modelo cambió de versión durante la corrida");
  }
  return { ...base, predicciones: partes.flatMap((x) => x.predicciones) };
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

/** Modelo falso y determinista. Sus números no significan nada: solo sirven para probar conexiones y pantallas. */
export function predecirMock(p: Parametros, contratos: Contrato[]): RespuestaModelo {
  const predicciones = contratos.map((c): PrediccionModelo => {
    const s = semilla(`${c.id_contrato}|${p.fecha_corte}|${p.umbral_dias}|${p.ventana_dias}`);
    const t = semilla(`${c.id_contrato}|motivo`);
    const probabilidad = Math.round(Math.min(0.97, s * 0.75 + Math.min(c.dias_atraso, 9) * 0.03) * 1000) / 1000;
    const conSenal = t < 0.15 ? 4 : 10 + Math.floor(t * 5);
    const base = { id_contrato: c.id_contrato, probabilidad, dias_con_senal: conSenal };
    const confianza = conSenal < 7 ? "baja" : conSenal < 12 ? "media" : "alta";
    if (probabilidad < 0.3) return { ...base, confianza, motivo: "sin_alerta", evidencias: [] };
    if (conSenal < 7) {
      return { ...base, confianza, motivo: "sin_senal", evidencias: [{ senal: "dias_sin_senal_14d", valor: 14 - conSenal, unidad: "dias" }] };
    }
    if (t < 0.45) {
      return { ...base, confianza, motivo: "menos_trabajo", evidencias: [{ senal: "dias_trabajados_7d", valor: 3, habitual: 6, unidad: "dias" }] };
    }
    if (t < 0.6) {
      return { ...base, confianza, motivo: "unidad_detenida", evidencias: [{ senal: "dias_sin_movimiento_7d", valor: 5, habitual: 1, unidad: "dias" }] };
    }
    if (t < 0.85) {
      return { ...base, confianza, motivo: "trabaja_pero_se_atrasa", evidencias: [{ senal: "demora_ultimo_pago", valor: 4, habitual: 1, unidad: "dias" }] };
    }
    return { ...base, confianza, motivo: "atraso_recurrente", evidencias: [{ senal: "pagos_tardios_4_cuotas", valor: 3, unidad: "cuotas" }] };
  });
  return { modelo_id: "modelo-falso", version: "0", ...p, predicciones };
}
