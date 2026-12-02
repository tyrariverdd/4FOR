/**
 * Lectura de la publicación vigente con caché en memoria del isolate.
 *
 * Todas las claves de una publicación llevan su versión (v/<version>/...) y nunca cambian: una vez leídas
 * se sirven desde memoria sin volver a KV. Solo la clave «actual» (qué versión está vigente) se relee,
 * como mucho cada TTL_ACTUAL_MS. Así, después de la primera consulta, una predicción se resuelve con
 * búsquedas en un Map: microsegundos, sin red.
 */

export interface Actual {
  version: string;
  fragmentos: number;
}

const TTL_ACTUAL_MS = 30_000;
const TTL_KV_ACTUAL_S = 60; // mínimo de Workers KV
const TTL_KV_VERSIONADA_S = 86_400;

let actual: { valor: Actual | null; leido: number } | null = null;
const cache = new Map<string, unknown>();
let versionEnCache: string | null = null;

/** Hash FNV-1a de 32 bits: el mismo que motor/publicar.py usa para repartir ids en fragmentos. */
export function fnv1a(texto: string): number {
  let h = 0x811c9dc5;
  for (const b of new TextEncoder().encode(texto)) {
    h ^= b;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export async function leerActual(kv: KVNamespace, ahora = Date.now()): Promise<Actual | null> {
  if (actual && ahora - actual.leido < TTL_ACTUAL_MS) return actual.valor;
  const valor = await kv.get<Actual>("actual", { type: "json", cacheTtl: TTL_KV_ACTUAL_S });
  actual = { valor, leido: ahora };
  if (valor && valor.version !== versionEnCache) {
    cache.clear(); // otra versión: lo anterior ya no se usará
    versionEnCache = valor.version;
  }
  return valor;
}

export async function leer<T>(kv: KVNamespace, version: string, clave: string): Promise<T | null> {
  const k = `v/${version}/${clave}`;
  if (cache.has(k)) return cache.get(k) as T;
  const valor = await kv.get<T>(k, { type: "json", cacheTtl: TTL_KV_VERSIONADA_S });
  if (valor !== null) cache.set(k, valor);
  return valor;
}

/** Predicciones de varios ids: lee solo los fragmentos que hacen falta, en paralelo. */
export async function predicciones<T>(kv: KVNamespace, a: Actual, nivel: "contrato" | "cuota", ids: string[]): Promise<Map<string, T>> {
  const porFragmento = new Map<number, string[]>();
  for (const id of ids) {
    const f = fnv1a(id) % a.fragmentos;
    porFragmento.set(f, [...(porFragmento.get(f) ?? []), id]);
  }
  const partes = await Promise.all([...porFragmento.keys()].map((f) => leer<Record<string, T>>(kv, a.version, `pred/${nivel}/${f}`)));
  const out = new Map<string, T>();
  for (const parte of partes) {
    if (!parte) continue;
    for (const id of ids) if (id in parte) out.set(id, parte[id]!);
  }
  return out;
}

/** Solo para pruebas: olvida lo leído. */
export function reiniciarCache(): void {
  actual = null;
  cache.clear();
  versionEnCache = null;
}
