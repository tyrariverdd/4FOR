/**
 * Latencia dentro del Worker (sin la red): primera consulta (lee KV) y consultas siguientes (memoria del isolate).
 * Cada consulta pide un lote completo de 100 contratos, como el backend.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { reiniciarCache } from "../src/almacen";
import { cargarKv, clave, pedir } from "./ayuda";

const cab = clave("cabecera/contrato");
const ids: string[] = clave("catalogo/contratos").contratos.slice(0, 100).map((c: { id_contrato: string }) => c.id_contrato);
const cuerpo = { fecha_corte: cab.fecha_corte, umbral_dias: cab.umbral_dias, ventana_dias: cab.ventana_dias, contratos: ids };
const pct = (xs: number[], p: number) => xs.slice().sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))]!;

beforeAll(cargarKv);

describe("latencia", () => {
  it("lote de 100 contratos: en frío y en caliente", async () => {
    reiniciarCache();
    let t = performance.now();
    expect((await pedir("/v1/predict", "POST", cuerpo)).status).toBe(200);
    const frio = performance.now() - t;
    const tiempos: number[] = [];
    for (let i = 0; i < 500; i++) {
      t = performance.now();
      const r = await pedir("/v1/predict", "POST", cuerpo);
      await r.arrayBuffer();
      tiempos.push(performance.now() - t);
    }
    const r = await pedir("/v1/predict", "POST", cuerpo);
    const servidor = Number(r.headers.get("server-timing")!.split("dur=")[1]);
    console.log(`Latencia lote de 100 · frío ${frio.toFixed(1)} ms · caliente p50 ${pct(tiempos, 0.5).toFixed(2)} ms · p95 ${pct(tiempos, 0.95).toFixed(2)} ms · p99 ${pct(tiempos, 0.99).toFixed(2)} ms · Server-Timing ${servidor} ms`);
    expect(pct(tiempos, 0.99)).toBeLessThan(50);
  });
});
