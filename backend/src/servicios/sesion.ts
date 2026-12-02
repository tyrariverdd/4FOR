import type { Context } from "hono";
import { deleteCookie, getSignedCookie, setSignedCookie } from "hono/cookie";
import { ErrorApp, secreto, type Entorno } from "../entorno";

export type App = { Bindings: Entorno; Variables: { solicitudId: string; usuario: string } };

const COOKIE = "sesion";
const DURACION_S = 8 * 60 * 60;

function claveSesion(env: Entorno): string {
  const s = secreto("SESSION_SECRET", env.SESSION_SECRET);
  if (s.length < 32) throw new ErrorApp(503, "configuracion_invalida", "SESSION_SECRET debe tener al menos 32 caracteres");
  return s;
}

/** Comparación de tiempo constante; el resumen iguala los largos. */
async function iguales(a: string, b: string): Promise<boolean> {
  const e = new TextEncoder();
  const [x, y] = await Promise.all([crypto.subtle.digest("SHA-256", e.encode(a)), crypto.subtle.digest("SHA-256", e.encode(b))]);
  return crypto.subtle.timingSafeEqual(x, y);
}

const opciones = (c: Context<App>) => ({
  path: "/",
  httpOnly: true,
  sameSite: "Strict" as const,
  secure: new URL(c.req.url).protocol === "https:",
});

export async function iniciar(c: Context<App>, usuario: string, clave: string): Promise<void> {
  const secretoSesion = claveSesion(c.env);
  const [u, k] = await Promise.all([
    iguales(usuario, secreto("DEMO_USUARIO", c.env.DEMO_USUARIO)),
    iguales(clave, secreto("DEMO_CLAVE", c.env.DEMO_CLAVE)),
  ]);
  if (!u || !k) throw new ErrorApp(401, "credenciales_invalidas", "Usuario o clave incorrectos");
  const vence = Math.floor(Date.now() / 1000) + DURACION_S;
  await setSignedCookie(c, COOKIE, `${vence}.${usuario}`, secretoSesion, { ...opciones(c), maxAge: DURACION_S });
}

export const cerrar = (c: Context<App>) => deleteCookie(c, COOKIE, opciones(c));

export async function exigirSesion(c: Context<App>): Promise<void> {
  const valor = await getSignedCookie(c, claveSesion(c.env), COOKIE);
  const punto = valor ? valor.indexOf(".") : -1;
  if (!valor || punto < 1 || Number(valor.slice(0, punto)) <= Date.now() / 1000) {
    throw new ErrorApp(401, "sesion_requerida", "Inicia sesión para continuar");
  }
  c.set("usuario", valor.slice(punto + 1));
}

export async function limitar(limite: RateLimit, llave: string): Promise<void> {
  const { success } = await limite.limit({ key: llave });
  if (!success) throw new ErrorApp(429, "demasiadas_solicitudes", "Espera un minuto antes de volver a intentar");
}
