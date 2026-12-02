/**
 * De punta a punta con el conector real del backend: el backend en modo api lee /health, el catálogo y pide las
 * predicciones en lotes de 100 al Worker. Si el contrato no calza, el conector lanza el error que vería el backend.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { catalogoModelo, estadoModelo, predecir, predecirCuotas } from "../../../backend/src/conectores/modelo";
import type { Entorno } from "../../../backend/src/entorno";
import { app } from "../src/index";
import { CLAVE, cargarKv, env } from "./ayuda";

const BASE = "https://motor-4for.ejemplo.workers.dev";
const backend = { MODELO_MODO: "api", MODELO_API_URL: BASE, MODELO_API_KEY: CLAVE, DATOS: "ficticios" } as unknown as Entorno;

beforeAll(async () => {
  await cargarKv();
  // Las llamadas del backend a la URL del motor se atienden con el Worker en este mismo proceso
  vi.spyOn(globalThis, "fetch").mockImplementation(async (u, i) => {
    const url = new URL(String(u));
    if (url.origin !== BASE) throw new Error(`fetch inesperado a ${url.origin}`);
    return app.request(url.pathname + url.search, i as RequestInit, env);
  });
});
afterAll(() => vi.restoreAllMocks());

describe("backend (conector real) contra el motor", () => {
  it("lee el estado, el catálogo y todas las predicciones sin que el conector rechace nada", async () => {
    const estado = await estadoModelo(backend);
    expect(estado.niveles.contrato.disponible && estado.niveles.cuota.disponible).toBe(true);
    const { contratos, cuotas } = await catalogoModelo(backend);
    expect(cuotas).not.toBeNull();
    const fc = estado.niveles.contrato.disponible ? estado.niveles.contrato.fecha_corte : "";
    const fq = estado.niveles.cuota.disponible ? estado.niveles.cuota.fecha_corte : "";

    const rc = await predecir(backend, { fecha_corte: fc, umbral_dias: 7, ventana_dias: 14 }, contratos);
    expect(rc.predicciones).toHaveLength(contratos.length);
    expect(rc.modelo_id).toBe("motor-4for");

    const rq = await predecirCuotas(backend, { fecha_corte: fq, umbral_dias: 7 }, cuotas!, contratos);
    expect(rq.predicciones).toHaveLength(cuotas!.length);
    // datos_hasta nunca pasa el corte del nivel ni llega al vencimiento (la regla que valida el backend)
    const venc = new Map(cuotas!.map((q) => [q.id_cuota, q.fecha_vencimiento]));
    expect(rq.predicciones.every((p) => p.datos_hasta <= fq && p.datos_hasta < venc.get(p.id_cuota)!)).toBe(true);
  });
  it("si el backend pide otro corte, el motor responde parametros_no_soportados y el conector lo rechaza", async () => {
    const { contratos } = await catalogoModelo(backend, false);
    await expect(predecir(backend, { fecha_corte: "2020-01-05", umbral_dias: 7, ventana_dias: 14 }, contratos)).rejects.toMatchObject({ codigo: "modelo_error" });
  });
});
