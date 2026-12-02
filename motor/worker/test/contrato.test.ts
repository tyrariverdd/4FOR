import { beforeAll, describe, expect, it } from "vitest";
import { validarRespuesta, validarRespuestaCuotas } from "../../../backend/src/conectores/modelo";
import { CatalogoContratos, CatalogoCuotas, EstadoModelo } from "../../../backend/src/esquemas";
import { reiniciarCache } from "../src/almacen";
import { CLAVE, cargarKv, clave, env, pedir, pub } from "./ayuda";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const leer = async (r: Response) => (await r.json()) as any;
type Q = { id_cuota: string; id_contrato: string; fecha_vencimiento: string };

const estado = clave("estado");
const cabC = clave("cabecera/contrato");
const cabQ = clave("cabecera/cuota");
const contratos: { id_contrato: string }[] = clave("catalogo/contratos").contratos;
const cuotas: Q[] = clave("catalogo/cuotas").cuotas;
const P = { fecha_corte: cabC.fecha_corte, umbral_dias: cabC.umbral_dias, ventana_dias: cabC.ventana_dias };
const PQ = { fecha_corte: cabQ.fecha_corte, umbral_dias: cabQ.umbral_dias };
const pedidas = (qs: Q[]) => qs.map(({ id_cuota, id_contrato, fecha_vencimiento }) => ({ id_cuota, id_contrato, fecha_vencimiento }));

beforeAll(cargarKv);

describe("rutas y autenticación (mismo comportamiento que servidor.py)", () => {
  it("/health responde sin clave y cumple el esquema del backend", async () => {
    const r = await pedir("/health", "GET", undefined, null);
    expect(r.status).toBe(200);
    const d = await leer(r);
    expect(EstadoModelo.safeParse(d).success).toBe(true);
    expect(d.niveles.contrato).toEqual({ disponible: true, fecha_corte: cabC.fecha_corte, total: contratos.length });
  });
  it("sin clave o con otra clave: 401", async () => {
    expect((await pedir("/v1/contratos", "GET", undefined, null)).status).toBe(401);
    expect((await pedir("/v1/contratos", "GET", undefined, "otra-clave-cualquiera")).status).toBe(401);
    expect(await leer(await pedir("/v1/predict", "POST", P, "x"))).toEqual({ error: "no_autorizado" });
  });
  it("ruta desconocida: 404 · método equivocado: 405 con Allow", async () => {
    expect((await pedir("/v1/otra")).status).toBe(404);
    const r = await pedir("/v1/predict", "GET");
    expect(r.status).toBe(405);
    expect(r.headers.get("Allow")).toBe("POST");
  });
  it("no deja guardar respuestas en caché y mide el tiempo", async () => {
    const r = await pedir("/v1/contratos");
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.headers.get("server-timing")).toMatch(/^motor;dur=/);
  });
});

describe("catálogo", () => {
  it("contratos y cuotas cumplen los esquemas del backend y usan ids DEMO-", async () => {
    const c = await leer(await pedir("/v1/contratos"));
    const q = await leer(await pedir("/v1/cuotas"));
    expect(CatalogoContratos.safeParse(c).success).toBe(true);
    expect(CatalogoCuotas.safeParse(q).success).toBe(true);
    expect([...c.contratos.map((x: { id_contrato: string }) => x.id_contrato), ...q.cuotas.map((x: Q) => x.id_cuota)].every((id: string) => id.startsWith("DEMO-"))).toBe(true);
  });
});

describe("predicciones por contrato", () => {
  it("devuelve exactamente los pedidos, en orden, y pasa la validación del backend", async () => {
    const ids = contratos.slice(0, 100).map((c) => c.id_contrato).reverse();
    const d = await leer(await pedir("/v1/predict", "POST", { ...P, contratos: ids }));
    expect(d.predicciones.map((x: { id_contrato: string }) => x.id_contrato)).toEqual(ids);
    expect(() => validarRespuesta(d, P, ids)).not.toThrow();
    expect(d.datos_hasta <= d.fecha_corte).toBe(true);
  });
  it("rechaza lo mismo que servidor.py", async () => {
    const id = contratos[0]!.id_contrato;
    const casos: [unknown, number, string][] = [
      [{ ...P, contratos: [id], extra: 1 }, 422, "solicitud_invalida"],
      [{ ...P, contratos: [] }, 422, "solicitud_invalida"],
      [{ ...P, contratos: Array.from({ length: 101 }, (_, i) => `DEMO-${i}`) }, 422, "solicitud_invalida"],
      [{ ...P, contratos: [id, id] }, 422, "solicitud_invalida"],
      [{ ...P, fecha_corte: "2026-01-04", contratos: [id] }, 422, "parametros_no_soportados"],
      [{ ...P, umbral_dias: 7.5, contratos: [id] }, 422, "parametros_no_soportados"],
      [{ ...P, contratos: ["DEMO-NO-EXISTE"] }, 422, "ids_desconocidos"],
      [[1, 2], 422, "solicitud_invalida"],
    ];
    for (const [cuerpo, estadoHttp, codigo] of casos) {
      const r = await pedir("/v1/predict", "POST", cuerpo);
      expect([r.status, (await leer(r)).error]).toEqual([estadoHttp, codigo]);
    }
    const r = await pedir("/v1/predict", "POST", undefined, CLAVE, "{no es json");
    expect([r.status, (await leer(r)).error]).toEqual([400, "json_invalido"]);
    const grande = await pedir("/v1/predict", "POST", undefined, CLAVE, JSON.stringify({ x: "a".repeat(1 << 20) }));
    expect([grande.status, (await leer(grande)).error]).toEqual([413, "cuerpo_muy_grande"]);
  });
});

describe("predicciones por cuota", () => {
  it("pasa la validación del backend, incluida la regla de datos_hasta (sin fuga temporal)", async () => {
    const lote = pedidas(cuotas.slice(0, 100));
    const d = await leer(await pedir("/v1/predict-cuotas", "POST", { ...PQ, cuotas: lote }));
    expect(d.predicciones.map((x: Q) => x.id_cuota)).toEqual(lote.map((q) => q.id_cuota));
    expect(() => validarRespuestaCuotas(d, PQ, lote)).not.toThrow();
    for (const x of d.predicciones) expect(x.datos_hasta < cuotas.find((q) => q.id_cuota === x.id_cuota)!.fecha_vencimiento).toBe(true);
  });
  it("rechaza cuotas que no coinciden con el catálogo", async () => {
    const q = pedidas(cuotas.slice(0, 1))[0]!;
    const otro = contratos.find((c) => c.id_contrato !== q.id_contrato)!.id_contrato;
    for (const cambio of [{ id_contrato: otro }, { fecha_vencimiento: "2027-01-01" }]) {
      const r = await pedir("/v1/predict-cuotas", "POST", { ...PQ, cuotas: [{ ...q, ...cambio }] });
      expect([r.status, (await leer(r)).error]).toEqual([422, "cuotas_no_coinciden"]);
    }
    const r = await pedir("/v1/predict-cuotas", "POST", { ...PQ, ventana_dias: 14, cuotas: [q] });
    expect([r.status, (await leer(r)).error]).toEqual([422, "solicitud_invalida"]);
  });
});

describe("publicación nueva", () => {
  it("cambia de versión de forma atómica al escribir la clave «actual»", async () => {
    const nueva = `${pub.actual.version}-b`;
    for (const [k, v] of Object.entries(pub.claves)) await env.DATOS.put(k.replace(pub.actual.version, nueva), JSON.stringify(k.endsWith("/estado") ? { ...(v as object), version: nueva } : v));
    // Antes de mover «actual», se sigue sirviendo la versión anterior
    reiniciarCache();
    expect((await leer(await pedir("/health", "GET", undefined, null))).version).toBe(pub.actual.version);
    await env.DATOS.put("actual", JSON.stringify({ ...pub.actual, version: nueva }));
    reiniciarCache(); // en producción: a lo más 30 s de caché del isolate + 60 s de KV
    expect((await leer(await pedir("/health", "GET", undefined, null))).version).toBe(nueva);
    await env.DATOS.put("actual", JSON.stringify(pub.actual));
    reiniciarCache();
  });
  it("sin publicación: /health dice no_configurado y las predicciones responden 409", async () => {
    await env.DATOS.delete("actual");
    reiniciarCache();
    const h = await leer(await pedir("/health", "GET", undefined, null));
    expect(h.niveles.contrato).toEqual({ disponible: false, motivo: "no_configurado" });
    expect(EstadoModelo.safeParse(h).success).toBe(true);
    expect((await pedir("/v1/predict", "POST", { ...P, contratos: ["DEMO-0001"] })).status).toBe(409);
    await cargarKv();
  });
  it("/v1/monitoreo expone la deriva y el desempeño de la corrida", async () => {
    const m = await leer(await pedir("/v1/monitoreo"));
    expect(m.puntuacion.contrato.deriva).toBeDefined();
    expect(m.referencia_entrenamiento.contrato.recall_top20).toBeGreaterThan(0);
    expect(estado.version).toBe(pub.actual.version);
  });
});
