import { ErrorApp } from "../entorno";

const MAX_CARACTERES = 5_000_000;

interface Opciones {
  servicio: string;
  tiempoMs: number;
  reintentos?: number;
  /** Códigos que el servicio puede enviar en el campo `error` del cuerpo; solo uno de estos se expone. */
  codigos?: readonly string[];
}

/** Devuelve el código del cuerpo solo si es exactamente uno de la lista cerrada; nunca texto libre. */
function codigoConocido(texto: string, codigos: readonly string[] | undefined): string | null {
  if (!codigos) return null;
  try {
    const e = (JSON.parse(texto) as { error?: unknown } | null)?.error;
    return typeof e === "string" && codigos.includes(e) ? e : null;
  } catch {
    return null;
  }
}

/**
 * Llama a una API externa con tiempo límite y un reintento ante fallas temporales.
 * Los errores no incluyen el cuerpo recibido: podría contener datos o claves.
 */
export async function pedirJson(url: string, init: RequestInit, o: Opciones): Promise<unknown> {
  const intentos = (o.reintentos ?? 1) + 1;
  let ultimo: ErrorApp | undefined;
  for (let i = 0; i < intentos; i++) {
    let r: Response;
    let texto: string;
    try {
      // redirect manual: una redirección no debe llevarse la clave a otro dominio.
      r = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(o.tiempoMs) });
      texto = await r.text();
    } catch (e) {
      const nombre = (e as Error).name;
      ultimo =
        nombre === "TimeoutError" || nombre === "AbortError"
          ? new ErrorApp(504, `${o.servicio}_tiempo_agotado`, `${o.servicio} no respondió a tiempo`)
          : new ErrorApp(502, `${o.servicio}_sin_conexion`, `No se pudo conectar con ${o.servicio}`);
      continue;
    }
    if (r.ok) {
      if (texto.length > MAX_CARACTERES) throw new ErrorApp(502, `${o.servicio}_respuesta_invalida`, `${o.servicio} devolvió demasiados datos`);
      try {
        return JSON.parse(texto);
      } catch {
        throw new ErrorApp(502, `${o.servicio}_respuesta_invalida`, `${o.servicio} no devolvió JSON válido`);
      }
    }
    const detalle: Record<string, unknown> = { estado_http: r.status };
    if (/location is not supported/i.test(texto)) detalle.pista = "ubicacion_no_soportada";
    const codigo = codigoConocido(texto, o.codigos);
    if (codigo) detalle.codigo_servicio = codigo;
    if (r.status === 429) {
      // Insistir de inmediato gasta cuota compartida.
      const espera = r.headers.get("retry-after");
      if (espera) detalle.reintentar_en = espera;
      throw new ErrorApp(503, `${o.servicio}_limite_alcanzado`, `${o.servicio} alcanzó su límite de uso`, detalle);
    }
    ultimo = new ErrorApp(502, `${o.servicio}_error`, `${o.servicio} respondió con error`, detalle);
    if (r.status < 500) throw ultimo;
  }
  throw ultimo!;
}

/** Exige https salvo para servicios en esta misma computadora. */
export function urlSegura(nombre: string, valor: string): string {
  let u: URL;
  try {
    u = new URL(valor);
  } catch {
    throw new ErrorApp(503, "configuracion_invalida", `${nombre} no es una URL válida`);
  }
  const local = ["localhost", "127.0.0.1"].includes(u.hostname);
  if (u.protocol !== "https:" && !(local && u.protocol === "http:")) {
    throw new ErrorApp(503, "configuracion_invalida", `${nombre} debe usar https`);
  }
  return valor.replace(/\/+$/, "");
}
