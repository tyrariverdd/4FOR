export type Estado = 400 | 401 | 404 | 409 | 413 | 422 | 429 | 500 | 501 | 502 | 503 | 504;

/** Error apto para mostrar al cliente. Nunca incluir claves ni respuestas crudas de terceros. */
export class ErrorApp extends Error {
  constructor(
    public estado: Estado,
    public codigo: string,
    mensaje: string,
    public detalle?: unknown,
  ) {
    super(mensaje);
  }
}

export interface Entorno {
  DB: D1Database;
  LIMITE_LOGIN: RateLimit;
  LIMITE_COSTOSO: RateLimit;
  DATOS: string;
  MODELO_MODO: string;
  MODELO_API_URL: string;
  AGENTE_MODO: string;
  GEMINI_MODELO: string;
  GEMINI_AUTORIZADO_DATOS_REALES?: string;
  AGENTE_AUTORIZADO_DATOS_REALES?: string;
  AGENTE_CADENA?: string;
  AGENTE_PRINCIPAL?: string;
  AGENTE_MODELO_GEMINI?: string;
  AGENTE_MODELO_GROQ?: string;
  AGENTE_MODELO_DEEPSEEK?: string;
  AGENTE_MODELO_OPENROUTER?: string;
  GPS_MODO: string;
  DEMO_USUARIO?: string;
  DEMO_CLAVE?: string;
  SESSION_SECRET?: string;
  MODELO_API_KEY?: string;
  GEMINI_API_KEY?: string;
  GROQ_API_KEY?: string;
  DEEPSEEK_API_KEY?: string;
  OPENROUTER_API_KEY?: string;
}

/** Lee una variable con valores cerrados: un valor mal escrito falla, nunca cae en mock. */
export function opcion<T extends string>(nombre: string, valor: string | undefined, permitidos: readonly T[]): T {
  if (!permitidos.includes(valor as T)) {
    throw new ErrorApp(503, "configuracion_invalida", `${nombre} debe ser uno de: ${permitidos.join(", ")}`);
  }
  return valor as T;
}

export function secreto(nombre: string, valor: string | undefined): string {
  if (!valor) throw new ErrorApp(503, "falta_secreto", `Falta configurar ${nombre}`);
  return valor;
}

export const modoDatos = (env: Entorno) => opcion("DATOS", env.DATOS, ["ficticios", "reales"] as const);

/** Con datos ficticios solo se aceptan ids DEMO-* (contratos y cuotas): el despliegue público no puede recibir datos reales. */
export function exigirIdsPermitidos(env: Entorno, ids: string[]): void {
  if (modoDatos(env) === "ficticios" && ids.some((id) => !id.startsWith("DEMO-"))) {
    throw new ErrorApp(422, "datos_no_permitidos", "Con DATOS=ficticios solo se aceptan ids de contrato y de cuota con prefijo DEMO-");
  }
}
