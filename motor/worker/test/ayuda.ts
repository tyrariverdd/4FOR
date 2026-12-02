import { env as envBase } from "cloudflare:workers";
import publicacion from "./fixtures/publicacion.json";
import { reiniciarCache } from "../src/almacen";
import { app, type Env } from "../src/index";

export const CLAVE = "clave-de-prueba-123456";
export const env = envBase as unknown as Env;
export const pub = publicacion as { actual: { version: string; fragmentos: number }; claves: Record<string, unknown> };
export const V = pub.actual.version;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const clave = <T = any>(k: string) => pub.claves[`v/${V}/${k}`] as T;

export async function cargarKv(): Promise<void> {
  reiniciarCache();
  await Promise.all(Object.entries(pub.claves).map(([k, v]) => env.DATOS.put(k, JSON.stringify(v))));
  await env.DATOS.put("actual", JSON.stringify(pub.actual));
}

export const pedir = (ruta: string, metodo = "GET", cuerpo?: unknown, llave: string | null = CLAVE, crudo?: string) =>
  app.request(
    `https://motor.test${ruta}`,
    {
      method: metodo,
      headers: { ...(llave ? { "x-api-key": llave } : {}), ...(cuerpo !== undefined || crudo ? { "content-type": "application/json" } : {}) },
      body: crudo ?? (cuerpo !== undefined ? JSON.stringify(cuerpo) : undefined),
    },
    env,
  );
