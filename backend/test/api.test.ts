import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env as envBase } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ejemploCorridaCuota from "../docs/ejemplos/corrida-cuota.json";
import ejemploCorridaNotebook from "../docs/ejemplos/corrida-cuota-notebook.json";
import ejemploCuotasPeticion from "../docs/ejemplos/modelo-cuotas-peticion.json";
import ejemploCuotasRespuesta from "../docs/ejemplos/modelo-cuotas-respuesta.json";
import ejemploPeticion from "../docs/ejemplos/modelo-peticion.json";
import ejemploRespuesta from "../docs/ejemplos/modelo-respuesta.json";
import { MENSAJES } from "../src/conectores/agente";
import { predecirMock, predecirMockCuotas } from "../src/conectores/modelo";
import type { Entorno } from "../src/entorno";
import { PeticionCuotas, PeticionModelo, RespuestaModelo, RespuestaModeloCuotas, type Contrato, type Cuota, type PrediccionModelo, type Reglas } from "../src/esquemas";
import { app } from "../src/index";
import { priorizar, priorizarCuotas } from "../src/servicios/datos";
import type { ContextoAcciones } from "../src/servicios/motivos";
import { verificar } from "../src/servicios/verificador";

const libre = { limit: async () => ({ success: true }) } as RateLimit;
let env: Entorno;
let cookie: string;

const pedir = (ruta: string, metodo = "GET", cuerpo?: unknown, galleta = cookie) =>
  app.request(
    `https://api.test/api${ruta}`,
    {
      method: metodo,
      headers: { ...(galleta ? { cookie: galleta } : {}), ...(cuerpo ? { "content-type": "application/json" } : {}) },
      body: cuerpo ? JSON.stringify(cuerpo) : undefined,
    },
    env,
  );
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const leer = async (r: Response) => (await r.json()) as any;
const correr = () => pedir("/v1/corridas", "POST", { fecha_corte: "2026-06-15" });
const correrCuotas = (fecha_corte = "2026-06-15", extra: object = {}) => pedir("/v1/corridas", "POST", { fecha_corte, nivel: "cuota", ...extra });
const contratos = async () => (await env.DB.prepare("SELECT * FROM contratos ORDER BY id_contrato").all<Contrato>()).results;
const cuotas = async () => (await env.DB.prepare("SELECT * FROM cuotas ORDER BY id_cuota").all<Cuota>()).results;
const P = { fecha_corte: "2026-06-15", umbral_dias: 7, ventana_dias: 14 };
const PC = { fecha_corte: "2026-06-15", umbral_dias: 7 };
const simularFetch = (f: (url: string, init: RequestInit) => Response | Promise<Response>) =>
  vi.spyOn(globalThis, "fetch").mockImplementation(async (u, i) => f(String(u), i as RequestInit));

const limpiarBase = async () => {
  const { results } = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").all<{ name: string }>();
  const orden = ["decisiones", "analisis", "predicciones_cuota", "predicciones", "cuotas", "corridas", "reglas", "contratos", "d1_migrations"];
  for (const t of orden) if (results.some((r) => r.name === t)) await env.DB.exec(`DROP TABLE ${t}`);
};
const migraciones = () => (envBase as unknown as { MIGRACIONES: D1Migration[] }).MIGRACIONES;

beforeEach(async () => {
  env = {
    ...(envBase as unknown as Entorno),
    LIMITE_LOGIN: libre,
    LIMITE_COSTOSO: libre,
    DEMO_USUARIO: "revisor",
    DEMO_CLAVE: "clave-de-prueba",
    SESSION_SECRET: "secreto-de-prueba-con-mas-de-32-caracteres",
    MODELO_API_KEY: "k-modelo",
    GEMINI_API_KEY: "k-gemini",
    AGENTE_PRINCIPAL: "backend",
  };
  // Cada prueba parte de una base limpia.
  await limpiarBase();
  await applyD1Migrations(env.DB, migraciones());
  const r = await pedir("/v1/sesion", "POST", { usuario: "revisor", clave: "clave-de-prueba" }, "");
  cookie = r.headers.get("set-cookie")!.split(";")[0]!;
});
afterEach(() => vi.restoreAllMocks());

describe("sesión", () => {
  it("protege la API y deja pública solo la salud", async () => {
    expect((await pedir("/health", "GET", undefined, "")).status).toBe(200);
    for (const ruta of ["/v1/contratos", "/v1/cuotas", "/v1/reglas", "/v1/export.csv", "/v1/contratos/DEMO-001"]) {
      expect((await pedir(ruta, "GET", undefined, "")).status).toBe(401);
    }
    expect((await pedir("/v1/corridas", "POST", { fecha_corte: "2026-06-15" }, "")).status).toBe(401);
    expect((await pedir("/v1/cuotas/importar", "POST", { cuotas: [] }, "")).status).toBe(401);
  });
  it("usa cookie segura, rechaza clave incorrecta y cookies alteradas", async () => {
    const r = await pedir("/v1/sesion", "POST", { usuario: "revisor", clave: "clave-de-prueba" }, "");
    expect(r.headers.get("set-cookie")).toMatch(/HttpOnly/);
    expect(r.headers.get("set-cookie")).toMatch(/Secure/);
    expect(r.headers.get("set-cookie")).toMatch(/SameSite=Strict/);
    expect((await pedir("/v1/sesion", "POST", { usuario: "revisor", clave: "x" }, "")).status).toBe(401);
    expect((await pedir("/v1/reglas", "GET", undefined, cookie.replace("revisor", "otro"))).status).toBe(401);
  });
  it("una sesión vencida no sirve", async () => {
    vi.useFakeTimers({ now: Date.now() + 9 * 3600_000, toFake: ["Date"] });
    expect((await pedir("/v1/reglas")).status).toBe(401);
    vi.useRealTimers();
  });
  it("aplica el límite de intentos", async () => {
    env.LIMITE_LOGIN = { limit: async () => ({ success: false }) } as RateLimit;
    expect((await pedir("/v1/sesion", "POST", { usuario: "revisor", clave: "x" }, "")).status).toBe(429);
  });
  it("falla si falta un secreto o es débil", async () => {
    env.SESSION_SECRET = "corto";
    expect((await pedir("/v1/reglas")).status).toBe(503);
  });
});

describe("corridas con el modelo falso", () => {
  it("publica, prioriza y marca exactamente el 20 %", async () => {
    const r = await correr();
    expect(r.status).toBe(201);
    expect(await leer(r)).toMatchObject({ estado: "publicada", origen: "mock", nivel: "contrato", total: 50, desactualizada: false });
    const l = await leer(await pedir("/v1/contratos?limite=100"));
    expect(l.contratos).toHaveLength(50);
    expect(l.contratos.filter((c: { en_alerta: boolean }) => c.en_alerta)).toHaveLength(10);
    const p = l.contratos.map((c: { probabilidad: number }) => c.probabilidad);
    expect(p).toEqual([...p].sort((a: number, b: number) => b - a));
    expect(l.contratos.every((c: { motivo_origen: string }) => c.motivo_origen === "reglas")).toBe(true);
  });
  it("pagina sin repetir ni perder contratos", async () => {
    await correr();
    const vistos: string[] = [];
    let desde: number | null = 0;
    while (desde !== null) {
      const l = await leer(await pedir(`/v1/contratos?limite=15&desde=${desde}`));
      vistos.push(...l.contratos.map((c: Contrato) => c.id_contrato));
      desde = l.siguiente;
    }
    expect(new Set(vistos).size).toBe(50);
    expect(vistos).toHaveLength(50);
  });
  it("bloquea fuga temporal y fechas inválidas", async () => {
    const r = await pedir("/v1/corridas", "POST", { fecha_corte: "2026-06-14" });
    expect(r.status).toBe(422);
    expect((await leer(r)).error.codigo).toBe("fuga_temporal");
    expect((await pedir("/v1/corridas", "POST", { fecha_corte: "2026-02-31" })).status).toBe(422);
    expect((await correrCuotas("2026-06-14")).status).toBe(422);
  });
  it("impide dos corridas a la vez y libera una colgada", async () => {
    const meter = (creada: string) =>
      env.DB.prepare("INSERT INTO corridas (id, fecha_corte, reglas_version, origen, estado, total, creada_en) VALUES ('x', '2026-06-15', 1, 'mock', 'procesando', 50, ?1)").bind(creada).run();
    await meter(new Date().toISOString());
    expect((await correr()).status).toBe(409);
    expect((await correrCuotas()).status).toBe(409);
    await env.DB.exec("DELETE FROM corridas");
    await meter("2026-01-01T00:00:00.000Z");
    expect((await correr()).status).toBe(201);
  });
  it("un modo mal escrito falla en vez de usar el mock", async () => {
    env.MODELO_MODO = "apii";
    expect((await correr()).status).toBe(503);
    expect((await correrCuotas()).status).toBe(503);
  });
  it("exporta el CSV del reto y no confunde simulación con entrega", async () => {
    await correr();
    expect((await pedir("/v1/export.csv")).status).toBe(409);
    const r = await pedir("/v1/export.csv?permitir_mock=true");
    expect(r.headers.get("content-disposition")).toContain("predicciones_contrato_2026-06-15_mock.csv");
    const lineas = (await r.text()).trim().split("\n");
    expect(lineas[0]).toBe("id_contrato,fecha_corte,probabilidad");
    expect(lineas).toHaveLength(51);
    expect(lineas[1]).toMatch(/^DEMO-001,2026-06-15,0\.\d{6}$/);
  });
});

describe("corridas con la API del modelo", () => {
  beforeEach(() => {
    env.MODELO_MODO = "api";
    env.MODELO_API_URL = "https://modelo.test";
  });
  const responder = async (init: RequestInit, cambio: (r: RespuestaModelo) => unknown = (r) => r) => {
    const pedido = JSON.parse(init.body as string) as { contratos: string[] };
    const elegidos = (await contratos()).filter((c) => pedido.contratos.includes(c.id_contrato));
    return Response.json(cambio(predecirMock(P, elegidos)));
  };
  it("envía el contrato acordado con la clave en el header", async () => {
    const f = simularFetch((_, i) => responder(i));
    expect((await correr()).status).toBe(201);
    expect(f.mock.calls[0]![0]).toBe("https://modelo.test/v1/predict");
    const init = f.mock.calls[0]![1]!;
    expect((init.headers as Record<string, string>)["x-api-key"]).toBe("k-modelo");
    expect(JSON.parse(init.body as string)).toMatchObject(P);
    expect((await pedir("/v1/export.csv")).status).toBe(200);
  });
  it("divide 500 contratos en lotes de 100", async () => {
    const nuevos = Array.from({ length: 450 }, (_, i) => ({ id_contrato: `DEMO-X${i}`, producto: "A", modelo_rastreador: "r", fecha_estado: "2026-06-15", dias_atraso: 0 }));
    expect((await pedir("/v1/contratos/importar", "POST", { contratos: nuevos })).status).toBe(200);
    const f = simularFetch((_, i) => responder(i));
    expect(await leer(await correr())).toMatchObject({ estado: "publicada", total: 500 });
    expect(f).toHaveBeenCalledTimes(5);
  });
  const malas: [string, (r: RespuestaModelo) => unknown][] = [
    ["probabilidad fuera de rango", (r) => ({ ...r, predicciones: r.predicciones.map((p, i) => (i ? p : { ...p, probabilidad: 1.2 })) })],
    ["contrato faltante", (r) => ({ ...r, predicciones: r.predicciones.slice(1) })],
    ["contrato duplicado", (r) => ({ ...r, predicciones: [...r.predicciones, r.predicciones[0]] })],
    ["otra fecha de corte", (r) => ({ ...r, fecha_corte: "2026-06-16" })],
    ["ignora el umbral", (r) => ({ ...r, umbral_dias: 5 })],
    ["campo no acordado", (r) => ({ ...r, nombre: "x" })],
    ["motivo riesgo_por_revisar enviado por el modelo", (r) => ({ ...r, predicciones: r.predicciones.map((p, i) => (i ? p : { ...p, motivo: "riesgo_por_revisar" })) })],
    ["datos_hasta posterior a la fecha de corte", (r) => ({ ...r, datos_hasta: "2026-06-16" })],
    ["ni motivo ni indicadores", (r) => ({ ...r, predicciones: r.predicciones.map((p, i) => (i ? p : { ...p, motivo: undefined, indicadores: undefined })) })],
    ["pagos a tiempo mayores a los evaluados", (r) => ({ ...r, predicciones: r.predicciones.map((p, i) => (i ? p : { ...p, indicadores: { ...INDICADORES, pagos_a_tiempo: 6, pagos_evaluados: 5 } })) })],
    ["más días con señal que observados", (r) => ({ ...r, predicciones: r.predicciones.map((p, i) => (i ? p : { ...p, dias_con_senal: 14, indicadores: { ...INDICADORES, dias_observados: 10 } })) })],
    ["indicadores con un campo no acordado", (r) => ({ ...r, predicciones: r.predicciones.map((p, i) => (i ? p : { ...p, indicadores: { ...INDICADORES, extra: 1 } })) })],
    ["indicadores incompletos", (r) => ({ ...r, predicciones: r.predicciones.map((p, i) => (i ? p : { ...p, indicadores: { dias_observados: 14 } })) })],
  ];
  it.each(malas)("no publica si hay %s y conserva la corrida anterior", async (_, cambio) => {
    env.MODELO_MODO = "mock";
    const previa = await leer(await correr());
    env.MODELO_MODO = "api";
    simularFetch((_u, i) => responder(i, cambio));
    const r = await correr();
    expect(r.status).toBe(502);
    const fallida = (await leer(r)).error.detalle.corrida_id;
    expect(await leer(await pedir(`/v1/corridas/${fallida}`))).toMatchObject({ estado: "fallida" });
    expect((await leer(await pedir("/v1/contratos"))).corrida.id).toBe(previa.id);
  });
  it("distingue la fuga temporal del modelo y acepta datos_hasta igual a la fecha de corte", async () => {
    simularFetch((_, i) => responder(i, (r) => ({ ...r, datos_hasta: "2026-06-16" })));
    expect((await leer(await correr())).error.codigo).toBe("fuga_temporal_modelo");
    simularFetch((_, i) => responder(i, (r) => ({ ...r, datos_hasta: "2026-06-15" })));
    expect((await correr()).status).toBe(201);
  });
  it("calcula el motivo con las reglas cuando vienen indicadores y conserva el del modelo si no", async () => {
    simularFetch((_, i) =>
      responder(i, (r) => ({
        ...r,
        predicciones: r.predicciones.map((p) => ({ ...p, motivo: p.id_contrato === "DEMO-002" ? "menos_trabajo" : undefined, dias_con_senal: 12, indicadores: { ...INDICADORES, dias_sin_movimiento: 5 } })),
      })),
    );
    expect((await correr()).status).toBe(201);
    const ficha = await leer(await pedir("/v1/contratos/DEMO-001"));
    expect(ficha.contrato).toMatchObject({ motivo: "unidad_detenida", motivo_origen: "reglas", indicadores: { ...INDICADORES, dias_sin_movimiento: 5 } });
    expect((await leer(await pedir("/v1/contratos/DEMO-017"))).contrato.motivo).toBe("atraso_grande");
    // DEMO-002 trae indicadores: el motivo del modelo se ignora.
    expect((await leer(await pedir("/v1/contratos/DEMO-002"))).contrato).toMatchObject({ motivo: "unidad_detenida", motivo_origen: "reglas" });
    expect((await leer(await pedir("/v1/contratos?motivo=atraso_grande&limite=100"))).contratos.map((c: Contrato) => c.id_contrato)).toEqual(expect.arrayContaining(["DEMO-017", "DEMO-034"]));
  });
  it("reintenta una falla temporal y no insiste ante 429 ni filtra el cuerpo", async () => {
    let n = 0;
    const f = simularFetch((_, i) => (n++ === 0 ? new Response("secreto-interno", { status: 500 }) : responder(i)));
    expect((await correr()).status).toBe(201);
    expect(f).toHaveBeenCalledTimes(2);
    f.mockClear();
    f.mockImplementation(async () => new Response("secreto-interno", { status: 429, headers: { "retry-after": "30" } }));
    const r = await correr();
    expect(r.status).toBe(503);
    expect(f).toHaveBeenCalledTimes(1);
    expect(await r.text()).not.toContain("secreto-interno");
  });
  it("informa el tiempo agotado y exige https", async () => {
    simularFetch(() => { throw new DOMException("x", "TimeoutError"); });
    expect((await correr()).status).toBe(504);
    env.MODELO_API_URL = "http://modelo.test";
    expect((await correr()).status).toBe(503);
  });
  it("rechaza lotes con datos o versión distintos", async () => {
    const nuevos = Array.from({ length: 140 }, (_, i) => ({ id_contrato: `DEMO-X${i}`, producto: "A", modelo_rastreador: "r", fecha_estado: "2026-06-15", dias_atraso: 0 }));
    await pedir("/v1/contratos/importar", "POST", { contratos: nuevos });
    let n = 0;
    simularFetch((_, i) => responder(i, (r) => (n++ ? { ...r, datos_hasta: "2026-06-14" } : r)));
    expect((await leer(await correr())).error.codigo).toBe("modelo_version_mezclada");
    n = 0;
    simularFetch((_, i) => responder(i, (r) => (n++ ? { ...r, version: "9" } : r)));
    expect((await leer(await correr())).error.codigo).toBe("modelo_version_mezclada");
  });
  it("publica el archivo de respaldo y lo valida igual", async () => {
    const archivo = predecirMock(P, await contratos());
    const r = await pedir("/v1/corridas", "POST", { fecha_corte: "2026-06-15", archivo });
    expect(await leer(r)).toMatchObject({ estado: "publicada", origen: "archivo", nivel: "contrato" });
    archivo.predicciones.pop();
    expect((await pedir("/v1/corridas", "POST", { fecha_corte: "2026-06-15", archivo })).status).toBe(502);
  });
  it("los ejemplos documentados cumplen el esquema", () => {
    expect(RespuestaModelo.safeParse(ejemploRespuesta).success).toBe(true);
    expect(ejemploRespuesta.predicciones[0]).toHaveProperty("indicadores");
    expect(RespuestaModeloCuotas.safeParse(ejemploCuotasRespuesta).success).toBe(true);
    expect(PeticionModelo.safeParse(ejemploPeticion).success).toBe(true);
    expect(PeticionCuotas.safeParse(ejemploCuotasPeticion).success).toBe(true);
  });
});

const INDICADORES = { dias_observados: 14, dias_sin_movimiento: 0, uso_relativo: 1, pagos_a_tiempo: 4, pagos_evaluados: 4, variacion_dias_pago: 1 };

describe("predicción por cuota", () => {
  const importarExtra = async (n: number, id_contrato = "DEMO-001", vence = "2026-06-20") => {
    const nuevas = Array.from({ length: n }, (_, i) => ({ id_cuota: `DEMO-Q${i}`, id_contrato, n_cuota: 100 + i, fecha_vencimiento: vence, estado: "pendiente" }));
    return pedir("/v1/cuotas/importar", "POST", { cuotas: nuevas });
  };
  const responderCuotas = async (init: RequestInit, cambio: (r: RespuestaModeloCuotas) => unknown = (r) => r) => {
    const pedido = JSON.parse(init.body as string) as { fecha_corte: string; umbral_dias: number; cuotas: { id_cuota: string }[] };
    const ids = new Set(pedido.cuotas.map((q) => q.id_cuota));
    const elegidas = (await cuotas()).filter((q) => ids.has(q.id_cuota));
    return Response.json(cambio(predecirMockCuotas({ fecha_corte: pedido.fecha_corte, umbral_dias: pedido.umbral_dias }, elegidas, await contratos())));
  };

  it("trae 75 cuotas ficticias y publica la corrida de cuotas con el modelo falso", async () => {
    expect(await cuotas()).toHaveLength(75);
    const r = await correrCuotas();
    expect(r.status).toBe(201);
    expect(await leer(r)).toMatchObject({ estado: "publicada", origen: "mock", nivel: "cuota", total: 75 });
    const l = await leer(await pedir("/v1/cuotas?limite=100"));
    expect(l.cuotas).toHaveLength(75);
    expect(l.cuotas[0]).toMatchObject({ motivo_origen: "reglas", datos_hasta: "2026-06-15" });
    const p = l.cuotas.map((c: { probabilidad: number }) => c.probabilidad);
    expect(p).toEqual([...p].sort((a: number, b: number) => b - a));
    expect((await leer(await pedir("/v1/cuotas?id_contrato=DEMO-002"))).cuotas).toHaveLength(2);
  });
  it("pagina cuotas sin repetir ni perder", async () => {
    await correrCuotas();
    const vistos: string[] = [];
    let desde: number | null = 0;
    while (desde !== null) {
      const l = await leer(await pedir(`/v1/cuotas?limite=20&desde=${desde}`));
      vistos.push(...l.cuotas.map((c: Cuota) => c.id_cuota));
      desde = l.siguiente;
    }
    expect(new Set(vistos).size).toBe(75);
  });
  it("una cuota refinanciada nunca queda en alerta, no cuenta en la base y sí sale en el CSV", async () => {
    await correrCuotas();
    const refinanciadas = (await env.DB.prepare("SELECT id_cuota FROM cuotas WHERE estado = 'refinanciada'").all<{ id_cuota: string }>()).results.map((r) => r.id_cuota);
    expect(refinanciadas.length).toBeGreaterThan(0);
    const l = await leer(await pedir("/v1/cuotas?limite=100"));
    const alertas = l.cuotas.filter((c: { en_alerta: boolean }) => c.en_alerta);
    expect(alertas).toHaveLength(Math.ceil(((75 - refinanciadas.length) * 20) / 100));
    expect(alertas.some((c: Cuota) => refinanciadas.includes(c.id_cuota))).toBe(false);
    expect(l.cuotas.filter((c: Cuota) => refinanciadas.includes(c.id_cuota))).toHaveLength(refinanciadas.length);
    expect((await pedir("/v1/export.csv?nivel=cuota")).status).toBe(409);
    const csv = await pedir("/v1/export.csv?nivel=cuota&permitir_mock=true");
    expect(csv.headers.get("content-disposition")).toContain("predicciones_cuota_2026-06-15_mock.csv");
    const lineas = (await csv.text()).trim().split("\n");
    expect(lineas[0]).toBe("id_contrato,n_cuota,fecha_vencimiento,probabilidad");
    expect(lineas).toHaveLength(76);
    expect(lineas[1]).toMatch(/^DEMO-001,1,2026-06-\d\d,0\.\d{6}$/);
    expect(lineas.slice(1).map((x) => x.split(",").slice(0, 2).join(","))).toEqual(
      (await cuotas()).map((q) => `${q.id_contrato},${q.n_cuota}`).sort((a, b) => (a.split(",")[0]! === b.split(",")[0]! ? Number(a.split(",")[1]) - Number(b.split(",")[1]) : a < b ? -1 : 1)),
    );
    for (const q of (await cuotas()).filter((x) => x.estado === "refinanciada")) expect(lineas.some((x) => x.startsWith(`${q.id_contrato},${q.n_cuota},${q.fecha_vencimiento},`))).toBe(true);
  });
  it("también aplica la exclusión por producto y la base de elegibles", async () => {
    const { reglas } = (await leer(await pedir("/v1/reglas"))) as { reglas: Reglas };
    const cs = await contratos();
    const qs = await cuotas();
    const filas = priorizarCuotas(predecirMockCuotas(PC, qs, cs).predicciones, qs, cs, { ...reglas, base_alerta: "elegibles", productos_excluidos: ["A"] });
    const porId = new Map(cs.map((c) => [c.id_contrato, c]));
    const elegible = (q: Cuota) => q.estado !== "refinanciada" && porId.get(q.id_contrato)!.producto !== "A" && porId.get(q.id_contrato)!.dias_atraso < 7;
    const alertas = filas.filter((f) => f.en_alerta).map((f) => qs.find((q) => q.id_cuota === f.id_cuota)!);
    expect(alertas).toHaveLength(Math.ceil((qs.filter(elegible).length * 20) / 100));
    expect(alertas.every(elegible)).toBe(true);
  });
  it("la última publicada se lleva por nivel", async () => {
    const c1 = await leer(await correr());
    const q1 = await leer(await correrCuotas());
    expect((await leer(await pedir("/v1/contratos"))).corrida.id).toBe(c1.id);
    expect((await leer(await pedir("/v1/cuotas"))).corrida.id).toBe(q1.id);
    const c2 = await leer(await correr());
    expect((await leer(await pedir("/v1/contratos"))).corrida.id).toBe(c2.id);
    expect((await leer(await pedir("/v1/cuotas"))).corrida.id).toBe(q1.id);
    const q2 = await leer(await correrCuotas());
    expect((await leer(await pedir("/v1/contratos"))).corrida.id).toBe(c2.id);
    expect((await leer(await pedir("/v1/cuotas"))).corrida.id).toBe(q2.id);
  });
  it("pedir la corrida de otro nivel responde 409", async () => {
    const c = await leer(await correr());
    const q = await leer(await correrCuotas());
    expect((await pedir(`/v1/contratos?corrida=${q.id}`)).status).toBe(409);
    expect((await pedir(`/v1/contratos/DEMO-001?corrida=${q.id}`)).status).toBe(409);
    expect((await pedir(`/v1/cuotas?corrida=${c.id}`)).status).toBe(409);
    expect((await pedir(`/v1/export.csv?permitir_mock=true&corrida=${q.id}`)).status).toBe(409);
    expect((await pedir(`/v1/export.csv?nivel=cuota&permitir_mock=true&corrida=${c.id}`)).status).toBe(409);
    expect((await pedir(`/v1/corridas/${q.id}`)).status).toBe(200);
  });
  it("sin corrida de cuotas la lista responde 404 aunque haya corrida de contratos", async () => {
    await correr();
    expect((await pedir("/v1/cuotas")).status).toBe(404);
  });
  it("la ficha del contrato muestra sus cuotas con su predicción o null", async () => {
    await correr();
    let ficha = await leer(await pedir("/v1/contratos/DEMO-002"));
    expect(ficha.corrida_cuotas).toBeNull();
    expect(ficha.cuotas).toHaveLength(2);
    expect(ficha.cuotas.every((q: { prediccion: unknown }) => q.prediccion === null)).toBe(true);
    await correrCuotas();
    ficha = await leer(await pedir("/v1/contratos/DEMO-002"));
    expect(ficha.corrida_cuotas).toMatchObject({ nivel: "cuota" });
    expect(ficha.cuotas[0].prediccion).toMatchObject({ datos_hasta: "2026-06-15", motivo_origen: "reglas" });
    expect(ficha.cuotas[0].prediccion.evidencias).toBeInstanceOf(Array);
    expect((await leer(await pedir("/v1/contratos/DEMO-001"))).cuotas).toHaveLength(1);
  });

  describe("con la API del modelo", () => {
    beforeEach(() => {
      env.MODELO_MODO = "api";
      env.MODELO_API_URL = "https://modelo.test";
    });
    it("usa la ruta de cuotas, envía solo los campos acordados y acepta datos_hasta en el límite", async () => {
      const f = simularFetch((_, i) => responderCuotas(i));
      expect((await correrCuotas()).status).toBe(201);
      expect(f.mock.calls[0]![0]).toBe("https://modelo.test/v1/predict-cuotas");
      const init = f.mock.calls[0]![1]!;
      expect((init.headers as Record<string, string>)["x-api-key"]).toBe("k-modelo");
      const cuerpo = JSON.parse(init.body as string);
      expect(Object.keys(cuerpo).sort()).toEqual(["cuotas", "fecha_corte", "umbral_dias"]);
      expect(Object.keys(cuerpo.cuotas[0]).sort()).toEqual(["fecha_vencimiento", "id_contrato", "id_cuota"]);
      // El mock usa datos_hasta = fecha de corte cuando el vencimiento es posterior.
      expect((await leer(await pedir("/v1/cuotas"))).cuotas[0].datos_hasta).toBe("2026-06-15");
    });
    it("divide 1000 cuotas en lotes de 100", async () => {
      expect((await importarExtra(925)).status).toBe(200);
      const f = simularFetch((_, i) => responderCuotas(i));
      expect(await leer(await correrCuotas())).toMatchObject({ estado: "publicada", nivel: "cuota", total: 1000 });
      expect(f).toHaveBeenCalledTimes(10);
      expect((await leer(await pedir("/v1/cuotas?limite=100&desde=950"))).cuotas).toHaveLength(50);
    });
    it("rechaza más de 1000 cuotas", async () => {
      expect((await importarExtra(926)).status).toBe(200);
      const r = await correrCuotas();
      expect(r.status).toBe(422);
      expect((await leer(r)).error.codigo).toBe("demasiadas_cuotas");
    });
    const fugas: [string, string, (r: RespuestaModeloCuotas) => RespuestaModeloCuotas][] = [
      ["datos_hasta un día después de la fecha de corte", "2026-06-15", (r) => ({ ...r, predicciones: r.predicciones.map((p, i) => (i ? p : { ...p, datos_hasta: "2026-06-16" })) })],
      // DEMO-001-C1 vence el 2026-06-24.
      ["datos_hasta igual al vencimiento", "2026-06-30", (r) => ({ ...r, predicciones: r.predicciones.map((p) => (p.id_cuota === "DEMO-001-C1" ? { ...p, datos_hasta: "2026-06-24" } : p)) })],
      ["datos_hasta posterior al vencimiento", "2026-06-30", (r) => ({ ...r, predicciones: r.predicciones.map((p) => (p.id_cuota === "DEMO-001-C1" ? { ...p, datos_hasta: "2026-06-25" } : p)) })],
    ];
    it.each(fugas)("no publica con fuga temporal: %s", async (_, corte, cambio) => {
      env.MODELO_MODO = "mock";
      const previa = await leer(await correrCuotas());
      env.MODELO_MODO = "api";
      simularFetch((_u, i) => responderCuotas(i, cambio));
      const r = await correrCuotas(corte);
      expect(r.status).toBe(502);
      expect((await leer(r)).error.codigo).toBe("fuga_temporal_modelo");
      expect((await leer(await pedir("/v1/cuotas"))).corrida.id).toBe(previa.id);
    });
    it("acepta datos_hasta un día antes del vencimiento", async () => {
      simularFetch((_, i) => responderCuotas(i, (r) => ({ ...r, predicciones: r.predicciones.map((p) => (p.id_cuota === "DEMO-001-C1" ? { ...p, datos_hasta: "2026-06-23" } : p)) })));
      expect((await correrCuotas("2026-06-30")).status).toBe(201);
    });
    const malas: [string, (r: RespuestaModeloCuotas) => unknown][] = [
      ["una cuota faltante", (r) => ({ ...r, predicciones: r.predicciones.slice(1) })],
      ["una cuota duplicada", (r) => ({ ...r, predicciones: [...r.predicciones, r.predicciones[0]] })],
      ["un contrato que no corresponde a la cuota", (r) => ({ ...r, predicciones: r.predicciones.map((p, i) => (i ? p : { ...p, id_contrato: "DEMO-050" })) })],
      ["otro umbral", (r) => ({ ...r, umbral_dias: 5 })],
      ["sin datos_hasta", (r) => ({ ...r, predicciones: r.predicciones.map(({ datos_hasta: _, ...p }, i) => (i ? { ...p, datos_hasta: "2026-06-15" } : p)) })],
      ["ni motivo ni indicadores", (r) => ({ ...r, predicciones: r.predicciones.map((p, i) => (i ? p : { ...p, motivo: undefined, indicadores: undefined })) })],
      ["campo no acordado", (r) => ({ ...r, ventana_dias: 14 })],
      ["motivo riesgo_por_revisar enviado por el modelo", (r) => ({ ...r, predicciones: r.predicciones.map((p, i) => (i ? p : { ...p, motivo: "riesgo_por_revisar" })) })],
      ["versiones mezcladas", (r) => ({ ...r, version: "x" })],
    ];
    it.each(malas)("no publica si hay %s", async (nombre, cambio) => {
      if (nombre === "versiones mezcladas") await importarExtra(60);
      let n = 0;
      simularFetch((_, i) => responderCuotas(i, (r) => (nombre === "versiones mezcladas" && !n++ ? r : (cambio(r) as RespuestaModeloCuotas))));
      const r = await correrCuotas();
      expect(r.status).toBe(502);
      expect((await pedir("/v1/cuotas")).status).toBe(404);
    });
    it("calcula el motivo de cada cuota con el atraso de su contrato", async () => {
      env.MODELO_MODO = "mock";
      await correr();
      env.MODELO_MODO = "api";
      simularFetch((_, i) =>
        responderCuotas(i, (r) => ({ ...r, predicciones: r.predicciones.map((p) => ({ ...p, motivo: undefined, dias_con_senal: 12, indicadores: { ...INDICADORES, uso_relativo: 0.5 } })) })),
      );
      expect((await correrCuotas()).status).toBe(201);
      const l = (await leer(await pedir("/v1/cuotas?limite=100"))).cuotas as { id_cuota: string; motivo: string; motivo_origen: string }[];
      expect(l.find((c) => c.id_cuota === "DEMO-001-C1")).toMatchObject({ motivo: "menos_trabajo", motivo_origen: "reglas" });
      // DEMO-017 tiene 9 días de atraso.
      expect(l.find((c) => c.id_cuota === "DEMO-017-C1")!.motivo).toBe("atraso_grande");
      const ficha = await leer(await pedir("/v1/contratos/DEMO-001"));
      expect(ficha.cuotas[0].prediccion.indicadores).toMatchObject({ uso_relativo: 0.5 });
    });
  });

  it("el archivo debe tener el esquema de su nivel", async () => {
    const archivoContratos = predecirMock(P, await contratos());
    const archivoCuotas = predecirMockCuotas(PC, await cuotas(), await contratos());
    expect((await correrCuotas("2026-06-15", { archivo: archivoContratos })).status).toBe(422);
    expect((await pedir("/v1/corridas", "POST", { fecha_corte: "2026-06-15", archivo: archivoCuotas })).status).toBe(422);
    expect((await pedir("/v1/corridas", "POST", { fecha_corte: "2026-06-15", nivel: "contrato", archivo: archivoCuotas })).status).toBe(422);
    expect((await pedir("/v1/corridas", "POST", { fecha_corte: "2026-06-15", nivel: "otro" })).status).toBe(422);
    expect(await leer(await correrCuotas("2026-06-15", { archivo: archivoCuotas }))).toMatchObject({ nivel: "cuota", origen: "archivo", total: 75 });
    // Se valida como cualquier respuesta: una fuga en el archivo no se publica.
    archivoCuotas.predicciones[0]!.datos_hasta = "2026-06-30";
    expect((await leer(await correrCuotas("2026-06-15", { archivo: archivoCuotas }))).error.codigo).toBe("fuga_temporal_modelo");
  });

  describe("importar cuotas", () => {
    it("carga y actualiza cuotas", async () => {
      const r = await pedir("/v1/cuotas/importar", "POST", { cuotas: [{ id_cuota: "DEMO-001-C1", id_contrato: "DEMO-001", n_cuota: 1, fecha_vencimiento: "2026-06-27", estado: "pagada" }] });
      expect(await leer(r)).toEqual({ importadas: 1 });
      expect(await cuotas()).toHaveLength(75);
      expect((await env.DB.prepare("SELECT estado FROM cuotas WHERE id_cuota = 'DEMO-001-C1'").first<{ estado: string }>())!.estado).toBe("pagada");
    });
    it("rechaza contratos inexistentes con la cuenta y no importa nada", async () => {
      const buena = { id_cuota: "DEMO-NUEVA-1", id_contrato: "DEMO-001", n_cuota: 5, fecha_vencimiento: "2026-06-27", estado: "pendiente" };
      const r = await pedir("/v1/cuotas/importar", "POST", {
        cuotas: [buena, { ...buena, id_cuota: "DEMO-NUEVA-2", id_contrato: "DEMO-900" }, { ...buena, id_cuota: "DEMO-NUEVA-3", id_contrato: "DEMO-900", n_cuota: 6 }, { ...buena, id_cuota: "DEMO-NUEVA-4", id_contrato: "DEMO-901" }],
      });
      expect(r.status).toBe(422);
      expect(await leer(r)).toMatchObject({ error: { codigo: "contratos_inexistentes", detalle: { contratos: 2 } } });
      expect(await cuotas()).toHaveLength(75);
    });
    it("en modo ficticio exige ids DEMO tanto de cuota como de contrato, y rechaza repetidas", async () => {
      const q = { id_cuota: "DEMO-NUEVA-1", id_contrato: "DEMO-001", n_cuota: 5, fecha_vencimiento: "2026-06-27", estado: "pendiente" };
      expect((await leer(await pedir("/v1/cuotas/importar", "POST", { cuotas: [{ ...q, id_cuota: "C-1" }] }))).error.codigo).toBe("datos_no_permitidos");
      expect((await leer(await pedir("/v1/cuotas/importar", "POST", { cuotas: [{ ...q, id_contrato: "C-1" }] }))).error.codigo).toBe("datos_no_permitidos");
      expect((await leer(await pedir("/v1/cuotas/importar", "POST", { cuotas: [q, q] }))).error.codigo).toBe("cuotas_duplicadas");
      expect((await pedir("/v1/cuotas/importar", "POST", { cuotas: [{ ...q, estado: "vencida" }] })).status).toBe(422);
    });
    it("exige n_cuota entero desde 1", async () => {
      const q = { id_cuota: "DEMO-NUEVA-1", id_contrato: "DEMO-001", n_cuota: 5, fecha_vencimiento: "2026-06-27", estado: "pendiente" };
      const { n_cuota: _, ...sin } = q;
      for (const malo of [sin, { ...q, n_cuota: 0 }, { ...q, n_cuota: 1.5 }, { ...q, n_cuota: "5" }]) {
        expect((await pedir("/v1/cuotas/importar", "POST", { cuotas: [malo] })).status).toBe(422);
      }
      expect(await cuotas()).toHaveLength(75);
    });
    it("rechaza (id_contrato, n_cuota) repetidos, también contra una cuota guardada, sin importar nada", async () => {
      const q = { id_cuota: "DEMO-NUEVA-1", id_contrato: "DEMO-001", n_cuota: 5, fecha_vencimiento: "2026-06-27", estado: "pendiente" };
      const repetida = await pedir("/v1/cuotas/importar", "POST", { cuotas: [q, { ...q, id_cuota: "DEMO-NUEVA-2" }] });
      expect(repetida.status).toBe(422);
      expect((await leer(repetida)).error.codigo).toBe("cuotas_duplicadas");
      // DEMO-001 ya tiene la cuota número 1 con otro id.
      const choque = await pedir("/v1/cuotas/importar", "POST", { cuotas: [q, { ...q, id_cuota: "DEMO-NUEVA-3", n_cuota: 1 }] });
      expect(choque.status).toBe(422);
      expect(await leer(choque)).toMatchObject({ error: { codigo: "n_cuota_en_conflicto", detalle: { cuotas: 1 } } });
      expect(await cuotas()).toHaveLength(75);
      // El mismo número en otro contrato, o la misma cuota con su propio número, sí se acepta.
      expect((await pedir("/v1/cuotas/importar", "POST", { cuotas: [q, { ...q, id_cuota: "DEMO-NUEVA-4", id_contrato: "DEMO-002" }, { ...q, id_cuota: "DEMO-001-C1", n_cuota: 1 }] })).status).toBe(200);
      expect(await cuotas()).toHaveLength(77);
    });
    it("lista y ficha muestran n_cuota", async () => {
      await correr();
      await correrCuotas();
      const l = await leer(await pedir("/v1/cuotas?id_contrato=DEMO-002"));
      expect(l.cuotas.map((c: Cuota) => c.n_cuota).sort()).toEqual([1, 2]);
      const f = await leer(await pedir("/v1/contratos/DEMO-002"));
      expect(f.cuotas.map((c: Cuota) => c.n_cuota).sort()).toEqual([1, 2]);
    });
    it("no corre sobre datos que no sean DEMO aunque estén en la base", async () => {
      await env.DB.exec("INSERT INTO cuotas (id_cuota, id_contrato, fecha_vencimiento, estado) VALUES ('REAL-1', 'DEMO-001', '2026-06-20', 'pendiente')");
      const r = await correrCuotas();
      expect((await leer(r)).error.codigo).toBe("datos_no_permitidos");
    });
  });
});

describe("migraciones 0003 y 0004", () => {
  it("conserva el umbral, el porcentaje y los demás valores de las reglas vigentes", async () => {
    await limpiarBase();
    await applyD1Migrations(env.DB, migraciones().filter((m) => !["0003", "0004", "0005", "0006", "0007"].some((n) => m.name.includes(n))));
    const v1 = JSON.parse((await env.DB.prepare("SELECT contenido FROM reglas WHERE version = 1").first<{ contenido: string }>())!.contenido);
    expect(v1.limites).toBeUndefined();
    const modificadas = { ...v1, umbral_dias: 5, ventana_dias: 10, porcentaje_alerta: 12.5, base_alerta: "elegibles", productos_excluidos: ["B"], max_caracteres_mensaje: 200, textos_prohibidos: ["algo"] };
    await env.DB.prepare("INSERT INTO reglas (version, contenido, nota, usuario, creada_en) VALUES (2, ?1, 'ajuste', 'otra-persona', '2026-06-16T00:00:00.000Z')").bind(JSON.stringify(modificadas)).run();
    await applyD1Migrations(env.DB, migraciones());
    const { version, reglas } = await leer(await pedir("/v1/reglas"));
    expect(version).toBe(6);
    expect(reglas).toMatchObject({
      umbral_dias: 5, ventana_dias: 10, porcentaje_alerta: 12.5, base_alerta: "elegibles", productos_excluidos: ["B"], max_caracteres_mensaje: 200,
      limites: { atraso_poco_dias: 6, atraso_grande_dias: 7, dias_entre_mensajes: 7, recordatorios_antes_de_cambio_fecha: 1, puntualidad_buena: 0.75, uso_relativo_minimo: 0.6, cobertura_senal_minima: 0.5, variacion_dias_pago_maxima: 5, dias_sin_movimiento: 4 },
      acciones_por_motivo: { atraso_grande: ["asignar_gestor"], unidad_detenida: ["evaluar_pausa", "consultar_averia"], sin_alerta: ["no_contactar"] },
    });
    expect(Object.keys(reglas.acciones_por_motivo)).toHaveLength(9);
    expect((await env.DB.prepare("SELECT usuario FROM reglas WHERE version >= 3 ORDER BY version").all<{ usuario: string }>()).results.map((r) => r.usuario)).toEqual(["sistema", "sistema", "sistema", "sistema"]);
    expect((await env.DB.prepare("SELECT count(*) AS n FROM cuotas").first<{ n: number }>())!.n).toBe(75);
    expect(await leer(await correr())).toMatchObject({ reglas_version: 6, nivel: "contrato", desactualizada: false });
  });
  it("las reglas iniciales cumplen el esquema y las cuotas ficticias son las esperadas", async () => {
    const { version, reglas } = await leer(await pedir("/v1/reglas"));
    expect(version).toBe(5);
    expect(reglas.limites).toMatchObject({ uso_relativo_minimo: 0.6, cobertura_senal_minima: 0.5, puntualidad_buena: 0.75, variacion_dias_pago_maxima: 5 });
    expect(reglas.limites.atraso_poco_dias).toBeLessThan(reglas.limites.atraso_grande_dias);
    const q = await cuotas();
    expect(q.filter((x) => x.id_cuota.endsWith("-C2"))).toHaveLength(25);
    expect(q.every((x) => x.fecha_vencimiento >= "2026-06-16" && x.fecha_vencimiento <= "2026-06-28")).toBe(true);
    expect(q.some((x) => x.estado === "refinanciada")).toBe(true);
  });
  it("0004 actualiza una base ya poblada sin romper claves foráneas ni perder filas", async () => {
    await limpiarBase();
    await applyD1Migrations(env.DB, migraciones().filter((m) => !["0004", "0005", "0006", "0007"].some((n) => m.name.includes(n))));
    const aplicar = (sql: string, ...v: unknown[]) => env.DB.prepare(sql).bind(...v).run();
    await aplicar("INSERT INTO cuotas (id_cuota, id_contrato, fecha_vencimiento, estado) VALUES ('DEMO-001-XA', 'DEMO-001', '2026-06-30', 'pendiente'), ('DEMO-001-XB', 'DEMO-001', '2026-06-20', 'pagada')");
    await aplicar("INSERT INTO corridas (id, nivel, fecha_corte, reglas_version, origen, estado, total, creada_en, publicada_en) VALUES ('c1', 'contrato', '2026-06-15', 2, 'mock', 'publicada', 1, '2026-06-15T00:00:00.000Z', '2026-06-15T00:00:00.000Z'), ('c2', 'cuota', '2026-06-15', 2, 'mock', 'publicada', 1, '2026-06-15T00:00:00.000Z', '2026-06-15T00:00:00.000Z')");
    await aplicar("INSERT INTO predicciones (corrida_id, id_contrato, posicion, en_alerta, probabilidad, confianza, dias_con_senal, motivo, evidencias) VALUES ('c1', 'DEMO-001', 1, 1, 0.5, 'alta', 12, 'menos_trabajo', '[]')");
    await aplicar("INSERT INTO predicciones_cuota (corrida_id, id_cuota, id_contrato, posicion, en_alerta, probabilidad, confianza, dias_con_senal, motivo, motivo_origen, evidencias, datos_hasta) VALUES ('c2', 'DEMO-001-C1', 'DEMO-001', 1, 1, 0.5, 'alta', 12, 'menos_trabajo', 'reglas', '[]', '2026-06-15')");
    await aplicar("INSERT INTO analisis (id, corrida_id, id_contrato, reglas_version, origen, contenido, creado_en) VALUES ('a1', 'c1', 'DEMO-001', 2, 'mock', '{}', 't')");
    await aplicar("INSERT INTO decisiones (id, analisis_id, id_contrato, tipo, usuario, creada_en) VALUES ('d1', 'a1', 'DEMO-001', 'aprobar', 'u', 't')");
    const antes = (await env.DB.prepare("SELECT * FROM contratos ORDER BY id_contrato").all()).results;

    await applyD1Migrations(env.DB, migraciones());

    expect((await env.DB.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
    expect((await env.DB.prepare("SELECT id_contrato, producto, modelo_rastreador, fecha_estado, dias_atraso FROM contratos ORDER BY id_contrato").all()).results).toEqual(antes);
    const cuenta = async (t: string) => (await env.DB.prepare(`SELECT count(*) AS n FROM ${t}`).first<{ n: number }>())!.n;
    expect([await cuenta("contratos"), await cuenta("cuotas"), await cuenta("corridas"), await cuenta("predicciones"), await cuenta("predicciones_cuota"), await cuenta("analisis"), await cuenta("decisiones")]).toEqual([50, 77, 2, 1, 1, 1, 1]);
    // Las ficticias toman su sufijo; las demás siguen desde el 3 por vencimiento.
    const n = Object.fromEntries((await cuotas()).map((q) => [q.id_cuota, q.n_cuota]));
    expect(n).toMatchObject({ "DEMO-001-C1": 1, "DEMO-002-C1": 1, "DEMO-002-C2": 2, "DEMO-001-XB": 3, "DEMO-001-XA": 4 });
    expect(Object.values(n).every((x) => Number.isInteger(x) && x >= 1)).toBe(true);
    // El esquema de arriba permite null y mantiene los controles.
    await aplicar("INSERT INTO contratos (id_contrato, producto, modelo_rastreador, fecha_estado, dias_atraso) VALUES ('DEMO-NULO', NULL, NULL, '2026-06-15', 0)");
    await expect(aplicar("INSERT INTO contratos (id_contrato, producto, modelo_rastreador, fecha_estado, dias_atraso) VALUES ('DEMO-MALO', 'Z', NULL, '2026-06-15', 0)")).rejects.toThrow();
    await expect(aplicar("INSERT INTO cuotas (id_cuota, id_contrato, n_cuota, fecha_vencimiento, estado) VALUES ('DEMO-X', 'DEMO-NO-EXISTE', 1, '2026-06-30', 'pendiente')")).rejects.toThrow();
    await expect(aplicar("INSERT INTO cuotas (id_cuota, id_contrato, n_cuota, fecha_vencimiento, estado) VALUES ('DEMO-X', 'DEMO-001', 1, '2026-06-30', 'pendiente')")).rejects.toThrow();
    const v = (await env.DB.prepare("SELECT version, usuario FROM reglas ORDER BY version").all<{ version: number; usuario: string }>()).results;
    expect(v.map((r) => r.version)).toEqual([1, 2, 3, 4, 5]);
    expect(v[2]!.usuario).toBe("sistema");
    // Sigue funcionando de punta a punta.
    expect((await pedir("/v1/contratos/importar", "POST", { contratos: [{ id_contrato: "DEMO-NULO", producto: null, modelo_rastreador: null, fecha_estado: "2026-06-15", dias_atraso: 0 }] })).status).toBe(200);
    expect(await leer(await correr())).toMatchObject({ estado: "publicada", total: 51 });
    const ficha = await leer(await pedir("/v1/contratos/DEMO-NULO"));
    expect(ficha.error).toBeUndefined();
    expect(ficha.contrato).toMatchObject({ producto: null, modelo_rastreador: null });
  });
  it("rechaza límites inconsistentes al guardar reglas", async () => {
    const { version, reglas } = await leer(await pedir("/v1/reglas"));
    const malas = { ...reglas, limites: { ...reglas.limites, atraso_poco_dias: 7 } };
    expect((await pedir("/v1/reglas", "PUT", { version_esperada: version, nota: "malas", reglas: malas })).status).toBe(422);
    const extra = { ...reglas, limites: { ...reglas.limites, otro: 1 } };
    expect((await pedir("/v1/reglas", "PUT", { version_esperada: version, nota: "extra", reglas: extra })).status).toBe(422);
  });
});

describe("archivo generado por el convertidor local", () => {
  /** Deja solo los contratos y cuotas del ejemplo, como se cargan los JSON del convertidor. */
  const cargarEjemplo = async () => {
    const { archivo, fecha_corte } = ejemploCorridaCuota;
    await env.DB.exec("DELETE FROM cuotas");
    await env.DB.exec("DELETE FROM contratos");
    const hasta = new Map<string, string>();
    for (const p of archivo.predicciones) hasta.set(p.id_contrato, p.datos_hasta > (hasta.get(p.id_contrato) ?? "") ? p.datos_hasta : hasta.get(p.id_contrato)!);
    const importar = async (ruta: string, cuerpo: object) => expect((await pedir(ruta, "POST", cuerpo)).status).toBe(200);
    await importar("/v1/contratos/importar", { contratos: [...hasta].map(([id_contrato, fecha_estado]) => ({ id_contrato, producto: null, modelo_rastreador: null, fecha_estado, dias_atraso: 0 })) });
    await importar("/v1/cuotas/importar", {
      cuotas: archivo.predicciones.map((p) => ({ id_cuota: p.id_cuota, id_contrato: p.id_contrato, n_cuota: Number(p.id_cuota.split("-C")[1]), fecha_vencimiento: "2026-06-20", estado: "pendiente" })),
    });
    return { fecha_corte, nivel: "cuota", archivo };
  };

  it("el ejemplo cumple el esquema y se publica con motivos calculados por las reglas", async () => {
    expect(RespuestaModeloCuotas.safeParse(ejemploCorridaCuota.archivo).success).toBe(true);
    const cuerpo = await cargarEjemplo();
    const r = await pedir("/v1/corridas", "POST", cuerpo);
    expect(r.status).toBe(201);
    expect(await leer(r)).toMatchObject({ estado: "publicada", origen: "archivo", nivel: "cuota", modelo_id: "pipeline-demo", total: 4 });
    const l = (await leer(await pedir("/v1/cuotas?limite=100"))).cuotas as { id_cuota: string; n_cuota: number; motivo: string; motivo_origen: string; en_alerta: boolean; datos_hasta: string }[];
    expect(l.map((c) => c.id_cuota)).toEqual(["DEMO-0003-C1", "DEMO-0001-C1", "DEMO-0001-C2", "DEMO-0002-C1"]);
    expect(l.every((c) => c.motivo_origen === "reglas")).toBe(true);
    expect(l.map((c) => c.motivo)).toEqual(["sin_senal", "menos_trabajo", "menos_trabajo", "sin_alerta"]);
    expect(l.map((c) => c.n_cuota)).toEqual([1, 1, 2, 1]);
    expect(l.filter((c) => c.en_alerta).map((c) => c.id_cuota)).toEqual(["DEMO-0003-C1"]);
    expect(l[0]!.datos_hasta).toBe("2026-06-12");
    const csv = (await (await pedir("/v1/export.csv?nivel=cuota")).text()).trim().split("\n");
    expect(csv).toEqual([
      "id_contrato,n_cuota,fecha_vencimiento,probabilidad",
      "DEMO-0001,1,2026-06-20,0.620000",
      "DEMO-0001,2,2026-06-20,0.180000",
      "DEMO-0002,1,2026-06-20,0.070000",
      "DEMO-0003,1,2026-06-20,0.810000",
    ]);
  });
  it("sigue rechazando una fuga aunque el archivo venga del convertidor", async () => {
    const cuerpo = await cargarEjemplo();
    const fuga = structuredClone(cuerpo);
    fuga.archivo.predicciones[0]!.datos_hasta = "2026-06-20"; // el día del vencimiento
    expect((await leer(await pedir("/v1/corridas", "POST", fuga))).error.codigo).toBe("fuga_temporal_modelo");
  });
  it("publica el ejemplo generado con el perfil notebook y rechaza su fuga", async () => {
    const { archivo, fecha_corte } = ejemploCorridaNotebook;
    expect(RespuestaModeloCuotas.safeParse(archivo).success).toBe(true);
    await env.DB.exec("DELETE FROM cuotas");
    await env.DB.exec("DELETE FROM contratos");
    const contratosEjemplo = [...new Set(archivo.predicciones.map((p) => p.id_contrato))];
    const importar = async (ruta: string, cuerpo: object) => expect((await pedir(ruta, "POST", cuerpo)).status).toBe(200);
    await importar("/v1/contratos/importar", { contratos: contratosEjemplo.map((id_contrato) => ({ id_contrato, producto: null, modelo_rastreador: null, fecha_estado: "2026-06-12", dias_atraso: 0 })) });
    await importar("/v1/cuotas/importar", {
      cuotas: archivo.predicciones.map((p) => {
        const n = Number(p.id_cuota.split("-C")[1]);
        return { id_cuota: p.id_cuota, id_contrato: p.id_contrato, n_cuota: n, fecha_vencimiento: n === 2 ? "2026-07-20" : "2026-06-20", estado: "pendiente" };
      }),
    });
    const cuerpo = { fecha_corte, nivel: "cuota", archivo };
    const fuga = structuredClone(cuerpo);
    fuga.archivo.predicciones[0]!.datos_hasta = "2026-06-20";
    expect((await leer(await pedir("/v1/corridas", "POST", fuga))).error.codigo).toBe("fuga_temporal_modelo");
    const r = await pedir("/v1/corridas", "POST", cuerpo);
    expect(r.status).toBe(201);
    expect(await leer(r)).toMatchObject({ estado: "publicada", origen: "archivo", nivel: "cuota", modelo_id: "notebook-demo", total: 4 });
    const l = (await leer(await pedir("/v1/cuotas?limite=100"))).cuotas as { id_cuota: string; motivo: string; motivo_origen: string; datos_hasta: string }[];
    expect(l.map((c) => c.id_cuota)).toEqual(["DEMO-0003-C1", "DEMO-0001-C1", "DEMO-0001-C2", "DEMO-0002-C1"]);
    expect(l.every((c) => c.motivo_origen === "reglas")).toBe(true);
    expect(l[0]).toMatchObject({ motivo: "sin_senal", datos_hasta: "2026-06-12" });
  });
});

describe("protección de datos", () => {
  it("en modo ficticio rechaza contratos que no sean DEMO", async () => {
    const r = await pedir("/v1/contratos/importar", "POST", { contratos: [{ id_contrato: "C-1", producto: "A", modelo_rastreador: "r", fecha_estado: "2026-06-15", dias_atraso: 0 }] });
    expect((await leer(r)).error.codigo).toBe("datos_no_permitidos");
  });
  it("el agente no recibe datos reales sin autorización", async () => {
    await correr();
    Object.assign(env, { DATOS: "reales", AGENTE_MODO: "api" });
    const f = simularFetch(() => Response.json({}));
    const a = await leer(await pedir("/v1/contratos/DEMO-001/analisis", "POST"));
    expect(a).toMatchObject({ origen: "plantilla", aviso: "agente_no_autorizado" });
    expect(f).not.toHaveBeenCalled();
  });
});

describe("reglas", () => {
  it("cambia el umbral, marca la corrida como desactualizada y exige una nueva", async () => {
    await correr();
    const a = await leer(await pedir("/v1/contratos/DEMO-001/analisis", "POST"));
    const { version, reglas } = await leer(await pedir("/v1/reglas"));
    const r = await pedir("/v1/reglas", "PUT", { version_esperada: version, nota: "Ensayo de 7 a 5", reglas: { ...reglas, umbral_dias: 5, porcentaje_alerta: 10 } });
    expect(await leer(r)).toMatchObject({ version: version + 1, reglas: { umbral_dias: 5 } });
    expect((await leer(await pedir("/v1/contratos"))).corrida.desactualizada).toBe(true);
    expect((await pedir("/v1/contratos/DEMO-001/analisis", "POST")).status).toBe(409);
    expect((await pedir("/v1/contratos/DEMO-001/decisiones", "POST", { analisis_id: a.id, tipo: "aprobar" })).status).toBe(409);
    expect(await leer(await correr())).toMatchObject({ reglas_version: version + 1, desactualizada: false });
    expect((await leer(await pedir("/v1/contratos?solo_alertas=true"))).contratos).toHaveLength(5);
  });
  it("detecta ediciones simultáneas y reglas incompletas", async () => {
    const { version, reglas } = await leer(await pedir("/v1/reglas"));
    expect((await pedir("/v1/reglas", "PUT", { version_esperada: 0, nota: "vieja", reglas })).status).toBe(409);
    const { sin_senal: _, ...incompleto } = reglas.acciones_por_motivo;
    expect((await pedir("/v1/reglas", "PUT", { version_esperada: version, nota: "falta", reglas: { ...reglas, acciones_por_motivo: incompleto } })).status).toBe(422);
  });
  it("respeta productos excluidos y la base de elegibles", async () => {
    const { reglas } = (await leer(await pedir("/v1/reglas"))) as { reglas: Reglas };
    const cs = await contratos();
    const filas = priorizar(predecirMock(P, cs).predicciones, cs, { ...reglas, base_alerta: "elegibles", productos_excluidos: ["A"] });
    const alertas = filas.filter((f) => f.en_alerta).map((f) => cs.find((c) => c.id_contrato === f.id_contrato)!);
    const base = cs.filter((c) => c.producto !== "A" && c.dias_atraso < 7).length;
    expect(alertas).toHaveLength(Math.ceil(base * 0.2));
    expect(alertas.every((c) => c.producto !== "A" && c.dias_atraso < 7)).toBe(true);
  });
  it("un producto null nunca está excluido", async () => {
    const { reglas } = (await leer(await pedir("/v1/reglas"))) as { reglas: Reglas };
    const cs = (await contratos()).map((c) => ({ ...c, producto: null, modelo_rastreador: null }));
    const filas = priorizar(predecirMock(P, cs).predicciones, cs, { ...reglas, productos_excluidos: ["A", "B", "C"] });
    expect(filas.filter((f) => f.en_alerta)).toHaveLength(Math.ceil(cs.length * 0.2));
  });
});

describe("agente y decisiones", () => {
  /** Publica una corrida de respaldo donde los contratos indicados tienen la predicción pedida. */
  const publicar = async (cambios: Record<string, Partial<Omit<PrediccionModelo, "id_contrato">>>) => {
    const archivo = predecirMock(P, await contratos());
    archivo.predicciones = archivo.predicciones.map((x) => (cambios[x.id_contrato] ? { ...x, indicadores: undefined, ...cambios[x.id_contrato] } : x));
    return pedir("/v1/corridas", "POST", { fecha_corte: "2026-06-15", archivo });
  };
  const alto = { probabilidad: 0.99, confianza: "alta" as const, dias_con_senal: 13 };
  const menosTrabajo = { ...alto, motivo: "menos_trabajo" as const, evidencias: [{ senal: "dias_trabajados_7d", valor: 3, habitual: 6, unidad: "dias" }] };
  const casoConMensaje = async () => {
    expect((await publicar({ "DEMO-001": menosTrabajo })).status).toBe(201);
    return "DEMO-001";
  };
  const analizar = async (id: string) => leer(await pedir(`/v1/contratos/${id}/analisis`, "POST"));
  const decidir = (id: string, x: object) => pedir(`/v1/contratos/${id}/decisiones`, "POST", x);

  it("propone, reutiliza el análisis y registra la decisión", async () => {
    const id = await casoConMensaje();
    const a = await analizar(id);
    expect(a).toMatchObject({ origen: "mock", requiere_revision: true, accion: "evaluar_pago_fraccionado", requiere_autorizacion: true, complementaria: null });
    expect(a.mensaje).toContain("podemos revisar contigo");
    expect((await analizar(id)).id).toBe(a.id);
    const d = await decidir(id, { analisis_id: a.id, tipo: "aprobar" });
    expect(d.status).toBe(201);
    expect(await leer(d)).toMatchObject({ usuario: "revisor", accion: "evaluar_pago_fraccionado", requiere_autorizacion: true });
    const ficha = await leer(await pedir(`/v1/contratos/${id}`));
    expect(ficha.contrato.ultima_decision).toBe("aprobar");
    expect(ficha.decisiones).toHaveLength(1);
    expect(ficha.decisiones[0].requiere_autorizacion).toBe(true);
  });
  it("las acciones de contacto sin autorización no la requieren", async () => {
    const id = await casoConMensaje();
    const a = await analizar(id);
    expect((await leer(await decidir(id, { analisis_id: a.id, tipo: "editar", accion: "mensaje_apoyo", mensaje: "Hola, ¿cómo vas con tu unidad?" }))).requiere_autorizacion).toBe(false);
    expect((await leer(await decidir(id, { analisis_id: a.id, tipo: "descartar", comentario: "No corresponde" }))).requiere_autorizacion).toBe(false);
  });
  it("revisa también lo que edita una persona y exige motivo al descartar", async () => {
    const id = await casoConMensaje();
    const { id: analisis_id } = await analizar(id);
    const dec = (x: object) => decidir(id, { analisis_id, ...x });
    expect((await dec({ tipo: "editar", accion: "mensaje_apoyo", mensaje: "Vamos a EMBARGAR tu unidad" })).status).toBe(422);
    expect((await dec({ tipo: "editar", accion: "revision_tecnica", mensaje: "" })).status).toBe(422);
    expect((await dec({ tipo: "descartar", comentario: "" })).status).toBe(422);
    expect((await dec({ tipo: "editar", accion: "proponer_cambio_fecha", mensaje: "Hola, ¿conversamos?" })).status).toBe(201);
    expect((await decidir(id, { analisis_id: "otro", tipo: "aprobar" })).status).toBe(409);
  });
  it("complementaria vale revision_tecnica si el motivo es sin_senal y la acción es otra", async () => {
    await publicar({ "DEMO-001": { ...alto, motivo: "sin_senal" } });
    const { version } = await leer(await pedir("/v1/reglas"));
    const { id: corrida } = (await leer(await pedir("/v1/contratos"))).corrida;
    const meter = (id: string, accion: string) =>
      env.DB.prepare("INSERT INTO analisis (id, corrida_id, id_contrato, reglas_version, origen, contenido, creado_en) VALUES (?1, ?2, 'DEMO-001', ?3, 'mock', ?4, ?5)")
        .bind(id, corrida, version, JSON.stringify({ motivo: "sin_senal", accion, mensaje: "", evidencias_usadas: [], aviso: null }), new Date().toISOString()).run();
    await meter("a1", "recordatorio");
    expect((await leer(await pedir("/v1/contratos/DEMO-001"))).analisis).toMatchObject({ accion: "recordatorio", complementaria: "revision_tecnica", requiere_autorizacion: false });
    await meter("a2", "revision_tecnica");
    expect((await leer(await pedir("/v1/contratos/DEMO-001"))).analisis).toMatchObject({ accion: "revision_tecnica", complementaria: null });
  });
  it("escala de recordatorio a cambio de fecha y deja obsoleto el análisis decidido", async () => {
    // DEMO-005 tiene 2 días de atraso.
    await publicar({ "DEMO-005": { ...alto, motivo: "trabaja_pero_se_atrasa", evidencias: [] } });
    const a = await analizar("DEMO-005");
    expect(a).toMatchObject({ motivo: "trabaja_pero_se_atrasa", accion: "recordatorio", requiere_autorizacion: false });
    expect((await decidir("DEMO-005", { analisis_id: a.id, tipo: "aprobar" })).status).toBe(201);
    // El mismo análisis ya no puede aprobarse ni editarse con esa acción.
    const otra = await decidir("DEMO-005", { analisis_id: a.id, tipo: "aprobar" });
    expect(otra.status).toBe(409);
    expect((await leer(otra)).error.codigo).toBe("accion_ya_no_permitida");
    expect((await decidir("DEMO-005", { analisis_id: a.id, tipo: "editar", accion: "recordatorio", mensaje: "Hola, te recordamos tu cuota." })).status).toBe(422);
    // Se genera uno nuevo con el siguiente paso.
    const b = await analizar("DEMO-005");
    expect(b.id).not.toBe(a.id);
    expect(b).toMatchObject({ accion: "proponer_cambio_fecha", requiere_autorizacion: true });
    expect((await analizar("DEMO-005")).id).toBe(b.id);
    expect((await leer(await decidir("DEMO-005", { analisis_id: b.id, tipo: "aprobar" }))).requiere_autorizacion).toBe(true);
  });
  it("los recordatorios previos cuentan de cualquier corrida y no los descartes", async () => {
    await publicar({ "DEMO-005": { ...alto, motivo: "trabaja_pero_se_atrasa", evidencias: [] } });
    const a = await analizar("DEMO-005");
    await decidir("DEMO-005", { analisis_id: a.id, tipo: "descartar", comentario: "Todavía no" });
    expect((await analizar("DEMO-005")).id).toBe(a.id);
    await decidir("DEMO-005", { analisis_id: a.id, tipo: "aprobar" });
    await publicar({ "DEMO-005": { ...alto, motivo: "trabaja_pero_se_atrasa", evidencias: [] } });
    expect((await analizar("DEMO-005")).accion).toBe("proponer_cambio_fecha");
  });
  it("no insiste antes del vencimiento tras un contacto aprobado", async () => {
    const id = await casoConMensaje();
    const a = await analizar(id);
    await decidir(id, { analisis_id: a.id, tipo: "aprobar" });
    const b = await analizar(id);
    expect(b).toMatchObject({ accion: "no_contactar", mensaje: "" });
    expect(b.id).not.toBe(a.id);
  });
  it("evaluar_pausa solo después de consultar la avería y con la confirmación de la persona", async () => {
    await publicar({ "DEMO-001": { ...alto, motivo: "unidad_detenida", evidencias: [] } });
    const a = await analizar("DEMO-001");
    expect(a.accion).toBe("consultar_averia");
    expect((await decidir("DEMO-001", { analisis_id: a.id, tipo: "editar", accion: "evaluar_pausa", mensaje: "", comentario: "Confirmado" })).status).toBe(422);
    expect((await decidir("DEMO-001", { analisis_id: a.id, tipo: "aprobar" })).status).toBe(201);
    const b = await analizar("DEMO-001");
    expect(b).toMatchObject({ accion: "evaluar_pausa", mensaje: "", requiere_autorizacion: true });
    const pausa = (x: object) => decidir("DEMO-001", { analisis_id: b.id, ...x });
    expect((await leer(await pausa({ tipo: "aprobar" }))).error.codigo).toBe("comentario_requerido");
    expect((await pausa({ tipo: "aprobar", comentario: " a " })).status).toBe(422);
    expect((await pausa({ tipo: "editar", accion: "evaluar_pausa", mensaje: "" })).status).toBe(422);
    expect((await pausa({ tipo: "editar", accion: "evaluar_pausa", mensaje: "", comentario: "La persona confirmó" })).status).toBe(201);
    const ok = await pausa({ tipo: "aprobar", comentario: "La persona confirmó" });
    expect(await leer(ok)).toMatchObject({ accion: "evaluar_pausa", comentario: "La persona confirmó", requiere_autorizacion: true });
  });
  it("la herramienta de política de Gemini solo ofrece acciones permitidas", async () => {
    const id = await casoConMensaje();
    env.AGENTE_MODO = "api";
    const cuerpos: string[] = [];
    simularFetch((_, i) => {
      cuerpos.push(i.body as string);
      return Response.json({ steps: [cuerpos.length === 1 ? llamada("consultar_politica", {}) : llamada("entregar_analisis", buena)] });
    });
    expect((await analizar(id)).origen).toBe("api");
    const resultado = (JSON.parse(cuerpos[1]!) as { input: { type: string; result?: { text: string }[] }[] }).input.find((p) => p.type === "function_result")!;
    expect(JSON.parse(resultado.result![0]!.text)).toMatchObject({
      motivos_permitidos: ["menos_trabajo"],
      acciones_por_motivo: { menos_trabajo: ["evaluar_pago_fraccionado", "mensaje_apoyo", "proponer_cambio_fecha"] },
    });
    expect(cuerpos[0]).toContain("sujetas a aprobación");
  });

  const llamada = (name: string, args: object, id = "c1") => ({ type: "function_call", id, name, arguments: args });
  const buena = { motivo: "menos_trabajo", accion: "mensaje_apoyo", mensaje: "Hola, ¿todo bien con tu unidad?", evidencias_usadas: ["dias_trabajados_7d"] };
  it("si el producto es null, Gemini no lo recibe", async () => {
    const id = await casoConMensaje();
    env.AGENTE_MODO = "api";
    await env.DB.prepare("UPDATE contratos SET producto = NULL, modelo_rastreador = NULL WHERE id_contrato = ?1").bind(id).run();
    const cuerpos: string[] = [];
    simularFetch((_, i) => {
      cuerpos.push(i.body as string);
      return Response.json({ steps: [cuerpos.length === 1 ? llamada("consultar_prediccion", {}) : llamada("entregar_analisis", buena)] });
    });
    expect((await analizar(id)).origen).toBe("api");
    const resultado = (JSON.parse(cuerpos[1]!) as { input: { type: string; result?: { text: string }[] }[] }).input.find((p) => p.type === "function_result")!;
    const datos = JSON.parse(resultado.result![0]!.text) as Record<string, unknown>;
    expect(datos).toHaveProperty("dias_atraso");
    expect(datos).not.toHaveProperty("producto");
  });
  it("Gemini consulta, corrige tras el verificador y no recibe el id ni guarda historial", async () => {
    const id = await casoConMensaje();
    env.AGENTE_MODO = "api";
    const turnos = [
      [{ type: "thought", signature: "firma" }, llamada("consultar_prediccion", {})],
      [llamada("entregar_analisis", { ...buena, mensaje: "Trabajaste 99 días" })],
      [llamada("entregar_analisis", buena)],
    ];
    const cuerpos: { store: boolean; input: { type: string; signature?: string }[] }[] = [];
    const f = simularFetch((_, i) => {
      cuerpos.push(JSON.parse(i.body as string));
      return Response.json({ steps: turnos[cuerpos.length - 1] });
    });
    const a = await analizar(id);
    expect(a).toMatchObject({ origen: "api", aviso: null, mensaje: buena.mensaje });
    expect(f).toHaveBeenCalledTimes(3);
    expect((f.mock.calls[0]![1]!.headers as Record<string, string>)["x-goog-api-key"]).toBe("k-gemini");
    expect(cuerpos.every((c) => c.store === false)).toBe(true);
    expect(cuerpos[1]!.input.some((p) => p.type === "thought" && p.signature === "firma")).toBe(true);
    expect(JSON.stringify(cuerpos[2])).toContain("Cifra sin respaldo: 99");
    expect(JSON.stringify(cuerpos)).not.toContain(id);
  });
  it.each([
    ["ubicación no soportada", () => new Response("User location is not supported for the API use.", { status: 400 }), "gemini_error:ubicacion_no_soportada"],
    ["cuota", () => new Response("", { status: 429 }), "gemini_limite_alcanzado"],
    ["respuesta sin herramientas", () => Response.json({ steps: [] }), "gemini_respuesta_invalida"],
    ["nunca corrige", () => Response.json({ steps: [llamada("entregar_analisis", { ...buena, accion: "asignar_gestor" })] }), "gemini_sin_propuesta_valida"],
  ])("si Gemini falla por %s usa plantilla marcada y luego permite reintentar", async (_, f, aviso) => {
    const id = await casoConMensaje();
    env.AGENTE_MODO = "api";
    const espia = simularFetch(f);
    expect(await analizar(id)).toMatchObject({ origen: "plantilla", aviso });
    espia.mockImplementation(async () => Response.json({ steps: [llamada("entregar_analisis", buena)] }));
    expect((await analizar(id)).origen).toBe("api");
  });

  describe("agente del equipo como principal", () => {
    const compatible = (x: object) => Response.json({ choices: [{ message: { content: JSON.stringify(x) } }] });
    const suya = { explicacion: "Trabajó menos días esta semana; conviene un mensaje de apoyo.", accion: "mensaje_apoyo", urgencia: "media", mensaje: "Hola, ¿todo bien con tu unidad?", senales_clave: [] };
    const activar = (extra: Partial<Entorno> = {}) => Object.assign(env, { AGENTE_MODO: "api", AGENTE_PRINCIPAL: "equipo", AGENTE_CADENA: "groq", GROQ_API_KEY: "k-groq", ...extra });

    it("responde el agente del equipo, verificado, sin enviar el id del contrato", async () => {
      const id = await casoConMensaje();
      activar();
      const f = simularFetch(() => compatible(suya));
      const a = await analizar(id);
      expect(a).toMatchObject({ origen: "api", proveedor: "equipo", aviso: null, accion: "mensaje_apoyo", mensaje: suya.mensaje, intentos: [{ proveedor: "equipo", resultado: "ok" }] });
      expect(f).toHaveBeenCalledTimes(1);
      expect(f.mock.calls[0]![1]!.body as string).not.toContain(id);
    });
    it("si el agente del equipo falla, responde la cadena del backend", async () => {
      const id = await casoConMensaje();
      activar();
      let n = 0;
      simularFetch(() => (++n === 1 ? new Response("", { status: 500 }) : compatible(buena)));
      expect(await analizar(id)).toMatchObject({ origen: "api", proveedor: "groq", mensaje: buena.mensaje, intentos: [{ proveedor: "equipo", resultado: "error" }, { proveedor: "groq", resultado: "ok" }] });
    });
    it("sin claves usa la plantilla y no llama a nadie", async () => {
      const id = await casoConMensaje();
      activar({ GROQ_API_KEY: undefined });
      const f = simularFetch(() => compatible(suya));
      expect(await analizar(id)).toMatchObject({ origen: "plantilla", proveedor: null, intentos: [{ proveedor: "equipo", resultado: "sin_clave" }, { proveedor: "groq", resultado: "sin_clave" }] });
      expect(f).not.toHaveBeenCalled();
    });
  });

  describe("cadena de proveedores", () => {
    const compatible = (x: object | string) => Response.json({ choices: [{ message: { content: typeof x === "string" ? x : JSON.stringify(x) } }] });
    const activar = (cadena: string, extra: Partial<Entorno> = {}) =>
      Object.assign(env, { AGENTE_MODO: "api", AGENTE_CADENA: cadena, GROQ_API_KEY: "k-groq", DEEPSEEK_API_KEY: "k-deepseek", OPENROUTER_API_KEY: "k-openrouter", ...extra });
    const hosts = (f: ReturnType<typeof simularFetch>) => f.mock.calls.map((c) => new URL(String(c[0])).hostname);
    const gemini = () => Response.json({ steps: [llamada("entregar_analisis", buena)] });
    const error = () => new Response("", { status: 500 });

    it("recorre la cadena en orden y envía la clave de cada proveedor", async () => {
      const id = await casoConMensaje();
      activar("groq,deepseek,openrouter,gemini");
      const f = simularFetch((u) => (u.includes("openrouter") || u.includes("deepseek") || u.includes("groq") ? (u.includes("openrouter") ? compatible(buena) : error()) : gemini()));
      const a = await analizar(id);
      expect(hosts(f)).toEqual(["api.groq.com", "api.deepseek.com", "openrouter.ai"]);
      const auth = f.mock.calls.map((c) => (c[1]!.headers as Record<string, string>).authorization);
      expect(auth).toEqual(["Bearer k-groq", "Bearer k-deepseek", "Bearer k-openrouter"]);
      expect(a).toMatchObject({
        origen: "api", proveedor: "openrouter", aviso: null,
        intentos: [{ proveedor: "groq", resultado: "error" }, { proveedor: "deepseek", resultado: "error" }, { proveedor: "openrouter", resultado: "ok" }],
      });
      const cuerpo = JSON.parse(f.mock.calls[0]![1]!.body as string) as Record<string, unknown>;
      expect(cuerpo).toMatchObject({ model: "openai/gpt-oss-120b", temperature: 0.2, response_format: { type: "json_object" } });
      expect(JSON.parse(f.mock.calls[1]![1]!.body as string).model).toBe("deepseek-chat");
      expect(JSON.parse(f.mock.calls[2]![1]!.body as string).model).toBe("meta-llama/llama-3.3-70b-instruct:free");
    });
    it("usa el modelo configurado", async () => {
      const id = await casoConMensaje();
      activar("groq", { AGENTE_MODELO_GROQ: "otro-modelo" });
      const f = simularFetch(() => compatible(buena));
      await analizar(id);
      expect(JSON.parse(f.mock.calls[0]![1]!.body as string).model).toBe("otro-modelo");
    });
    it("salta un proveedor sin clave y lo registra", async () => {
      const id = await casoConMensaje();
      activar("groq,gemini", { GROQ_API_KEY: undefined });
      const f = simularFetch(gemini);
      expect(await analizar(id)).toMatchObject({ origen: "api", proveedor: "gemini", intentos: [{ proveedor: "groq", resultado: "sin_clave" }, { proveedor: "gemini", resultado: "ok" }] });
      expect(hosts(f)).toEqual(["generativelanguage.googleapis.com"]);
    });
    it("si Gemini falla responde Groq y el origen sigue siendo api", async () => {
      const id = await casoConMensaje();
      activar("gemini,groq");
      simularFetch((u) => (u.includes("groq") ? compatible(buena) : new Response("", { status: 503 })));
      const a = await analizar(id);
      expect(a).toMatchObject({ origen: "api", proveedor: "groq", aviso: null, mensaje: buena.mensaje, intentos: [{ proveedor: "gemini", resultado: "error" }, { proveedor: "groq", resultado: "ok" }] });
      // Queda guardado y se lee igual.
      expect((await leer(await pedir(`/v1/contratos/${id}`))).analisis).toMatchObject({ id: a.id, proveedor: "groq", intentos: a.intentos });
      expect((await analizar(id)).id).toBe(a.id);
    });
    it("una respuesta inválida se reintenta con los errores y luego pasa al siguiente", async () => {
      const id = await casoConMensaje();
      activar("groq,deepseek");
      const cuerpos: Record<string, string[]> = { groq: [], deepseek: [] };
      simularFetch((u, i) => {
        const nombre = u.includes("groq") ? "groq" : "deepseek";
        cuerpos[nombre]!.push(i.body as string);
        return nombre === "groq" ? compatible("esto no es JSON") : compatible(buena);
      });
      expect(await analizar(id)).toMatchObject({ proveedor: "deepseek", intentos: [{ proveedor: "groq", resultado: "respuesta_invalida" }, { proveedor: "deepseek", resultado: "ok" }] });
      expect(cuerpos.groq).toHaveLength(2);
      expect(cuerpos.groq![1]).toContain("no es válida");
      expect(cuerpos.deepseek).toHaveLength(1);
    });
    it("un reintento con los errores del verificador puede salvar al mismo proveedor", async () => {
      const id = await casoConMensaje();
      activar("groq,deepseek");
      const cuerpos: string[] = [];
      const f = simularFetch((_, i) => {
        cuerpos.push(i.body as string);
        return compatible(cuerpos.length === 1 ? { ...buena, mensaje: "Trabajaste 99 días" } : buena);
      });
      expect(await analizar(id)).toMatchObject({ proveedor: "groq", intentos: [{ proveedor: "groq", resultado: "ok" }] });
      expect(f).toHaveBeenCalledTimes(2);
      expect(cuerpos[1]).toContain("Cifra sin respaldo: 99");
    });
    it("una propuesta que el verificador sigue rechazando pasa al siguiente proveedor", async () => {
      const id = await casoConMensaje();
      activar("groq,deepseek");
      simularFetch((u) => compatible(u.includes("groq") ? { ...buena, accion: "asignar_gestor" } : buena));
      expect(await analizar(id)).toMatchObject({ proveedor: "deepseek", intentos: [{ proveedor: "groq", resultado: "rechazada_por_verificador" }, { proveedor: "deepseek", resultado: "ok" }] });
    });
    it("el límite de uso (429) no se reintenta en ese proveedor", async () => {
      const id = await casoConMensaje();
      activar("groq,deepseek");
      const f = simularFetch((u) => (u.includes("groq") ? new Response("", { status: 429 }) : compatible(buena)));
      expect(await analizar(id)).toMatchObject({ proveedor: "deepseek", intentos: [{ proveedor: "groq", resultado: "limite_alcanzado" }, { proveedor: "deepseek", resultado: "ok" }] });
      expect(hosts(f)).toEqual(["api.groq.com", "api.deepseek.com"]);
    });
    it("si todos fallan usa la plantilla con el último código como aviso", async () => {
      const id = await casoConMensaje();
      activar("gemini,groq,deepseek", { DEEPSEEK_API_KEY: undefined });
      simularFetch((u) => (u.includes("groq") ? new Response("", { status: 429 }) : new Response("", { status: 500 })));
      expect(await analizar(id)).toMatchObject({
        origen: "plantilla", proveedor: null, aviso: "deepseek_sin_clave", accion: "evaluar_pago_fraccionado",
        intentos: [{ proveedor: "gemini", resultado: "error" }, { proveedor: "groq", resultado: "limite_alcanzado" }, { proveedor: "deepseek", resultado: "sin_clave" }],
      });
    });
    it("registra la ubicación no soportada y el tiempo agotado", async () => {
      const id = await casoConMensaje();
      activar("gemini,groq");
      simularFetch((u) => {
        if (u.includes("groq")) throw new DOMException("tiempo", "TimeoutError");
        return new Response("User location is not supported for the API use.", { status: 400 });
      });
      expect(await analizar(id)).toMatchObject({
        origen: "plantilla", aviso: "groq_tiempo_agotado",
        intentos: [{ proveedor: "gemini", resultado: "ubicacion_no_soportada" }, { proveedor: "groq", resultado: "tiempo_agotado" }],
      });
    });
    it("una cadena desconocida es un error de configuración", async () => {
      const id = await casoConMensaje();
      activar("groq,otro");
      const f = simularFetch(() => compatible(buena));
      const r = await pedir(`/v1/contratos/${id}/analisis`, "POST");
      expect(r.status).toBe(503);
      expect((await leer(r)).error.codigo).toBe("configuracion_invalida");
      expect(f).not.toHaveBeenCalled();
    });
    it("la cadena por defecto es solo Gemini", async () => {
      const id = await casoConMensaje();
      activar("", { AGENTE_CADENA: undefined });
      const f = simularFetch(gemini);
      expect(await analizar(id)).toMatchObject({ proveedor: "gemini", intentos: [{ proveedor: "gemini", resultado: "ok" }] });
      expect(hosts(f)).toEqual(["generativelanguage.googleapis.com"]);
    });
    it("con datos reales sin autorización no se llama a ningún proveedor", async () => {
      await correr();
      activar("gemini,groq,deepseek,openrouter", { DATOS: "reales" });
      const f = simularFetch(() => compatible(buena));
      expect(await analizar("DEMO-001")).toMatchObject({ origen: "plantilla", proveedor: null, aviso: "agente_no_autorizado", intentos: [] });
      expect(f).not.toHaveBeenCalled();
    });
    it.each([["AGENTE_AUTORIZADO_DATOS_REALES"], ["GEMINI_AUTORIZADO_DATOS_REALES"]])("con datos reales y %s=si sí se llama al proveedor", async (variable) => {
      const id = await casoConMensaje();
      activar("groq", { DATOS: "reales", AGENTE_AUTORIZADO_DATOS_REALES: "no", [variable]: "si" });
      const f = simularFetch(() => compatible(buena));
      expect(await analizar(id)).toMatchObject({ origen: "api", proveedor: "groq" });
      expect(f).toHaveBeenCalledTimes(1);
    });
    it("el identificador del contrato no viaja a ningún proveedor", async () => {
      const id = await casoConMensaje();
      activar("gemini,groq,deepseek,openrouter");
      const cuerpos: string[] = [];
      simularFetch((u, i) => {
        cuerpos.push(i.body as string);
        return u.includes("openrouter") ? compatible(buena) : compatible("{}");
      });
      await analizar(id);
      expect(cuerpos).toHaveLength(6);
      expect(cuerpos.join("\n")).not.toContain(id);
    });
    it("los textos de los proveedores compatibles no se registran en el aviso", async () => {
      const id = await casoConMensaje();
      activar("groq");
      simularFetch(() => new Response("clave k-groq y datos sensibles", { status: 500 }));
      const a = await analizar(id);
      expect(JSON.stringify(a)).not.toContain("sensibles");
      expect(JSON.stringify(a)).not.toContain("k-groq");
    });
  });

  it("la migración 0006 agrega los textos prohibidos sin quitar los vigentes y las plantillas los respetan", async () => {
    const { version, reglas } = await leer(await pedir("/v1/reglas"));
    expect(version).toBe(5);
    for (const t of ["gps", "embarg", "central de riesgo", "sancion", "multa", "penalidad", "bloque", "inmoviliz", "apagar", "demanda", "amenaz", "infocorp", "sentinel"]) {
      expect(reglas.textos_prohibidos).toContain(t);
    }
    expect(new Set(reglas.textos_prohibidos).size).toBe(reglas.textos_prohibidos.length);
    const plano = (t: string) => t.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
    const textos = Object.values(MENSAJES).filter(Boolean);
    expect(textos.length).toBeGreaterThan(5);
    for (const t of textos) for (const prohibido of reglas.textos_prohibidos as string[]) expect(plano(t)).not.toContain(plano(prohibido));
  });
  it("el verificador rechaza cifras, evidencias, motivos, acciones y textos indebidos", async () => {
    const { reglas } = (await leer(await pedir("/v1/reglas"))) as { reglas: Reglas };
    const ctx: ContextoAcciones = { en_alerta: true, dias_atraso: 0, historial: "desconocido", recordatorios_previos: 0, averia_consultada: false, ultimo_contacto: null, ahora: "2026-06-15T12:00:00.000Z" };
    const p = { probabilidad: 0.6, confianza: "alta" as const, dias_con_senal: 13, motivo: "menos_trabajo" as const, evidencias: [{ senal: "dias_trabajados_7d", valor: 3, habitual: 5.5 }] };
    const x = { ...buena } as Parameters<typeof verificar>[0];
    expect(verificar({ ...x, mensaje: "De 5,5 a 3 días" }, p, reglas, ctx)).toEqual([]);
    expect(verificar({ ...x, mensaje: "De 5,5 a 3 días", evidencias_usadas: [] }, p, reglas, ctx)).toHaveLength(2);
    expect(verificar({ ...x, evidencias_usadas: ["ingresos"] }, p, reglas, ctx)).toHaveLength(1);
    expect(verificar({ ...x, mensaje: "Vimos tu Ubicación" }, p, reglas, ctx)).toHaveLength(1);
    expect(verificar({ ...x, mensaje: "Entra a https://x.pe" }, p, reglas, ctx)).toHaveLength(1);
    expect(verificar({ ...x, motivo: "sin_senal", accion: "revision_tecnica", mensaje: "" }, p, reglas, { ...ctx, historial: "bueno" })).toHaveLength(1);
    expect(verificar({ ...x, motivo: "sin_senal", accion: "revision_tecnica", mensaje: "" }, { ...p, confianza: "baja" }, reglas, { ...ctx, historial: "bueno" })).toEqual([]);
    // Una acción deja de ser válida según lo ya gestionado.
    expect(verificar({ ...x, accion: "recordatorio" }, p, reglas, ctx)).toHaveLength(1);
    expect(verificar({ ...x }, p, reglas, { ...ctx, en_alerta: false })).toHaveLength(1);
  });
});

describe("ajustes de alertas, motivos y cuotas", () => {
  const importarCuota = (q: Partial<Cuota> & { id_cuota: string; id_contrato: string; n_cuota: number; fecha_vencimiento: string }) =>
    pedir("/v1/cuotas/importar", "POST", { cuotas: [{ estado: "pendiente", ...q }] });
  const publicarContratos = async (cambios: Record<string, Partial<Omit<PrediccionModelo, "id_contrato">>>) => {
    const archivo = predecirMock(P, await contratos());
    archivo.predicciones = archivo.predicciones.map((x) => (cambios[x.id_contrato] ? { ...x, indicadores: undefined, ...cambios[x.id_contrato] } : x));
    return pedir("/v1/corridas", "POST", { fecha_corte: "2026-06-15", archivo });
  };
  const publicarCuotas = async (cambios: Record<string, object>) => {
    const archivo = predecirMockCuotas(PC, await cuotas(), await contratos());
    archivo.predicciones = archivo.predicciones.map((x) => (cambios[x.id_cuota] ? { ...x, indicadores: undefined, ...cambios[x.id_cuota] } : x));
    return correrCuotas("2026-06-15", { archivo });
  };
  const alto = { probabilidad: 0.99, confianza: "alta" as const, dias_con_senal: 13, evidencias: [] };

  it("el modelo falso usa las reglas y muestra todos los motivos de la demo", async () => {
    await correr();
    const l = (await leer(await pedir("/v1/contratos?limite=100"))).contratos as { motivo: string; motivo_origen: string; confianza: string; dias_con_senal: number }[];
    expect([...new Set(l.map((c) => c.motivo))]).toEqual(
      expect.arrayContaining(["sin_senal", "unidad_detenida", "menos_trabajo", "pagos_irregulares", "trabaja_pero_se_atrasa", "atraso_grande", "sin_alerta"]),
    );
    expect(l.every((c) => c.motivo_origen === "reglas")).toBe(true);
    expect(l.filter((c) => c.motivo === "sin_senal").every((c) => c.confianza === "baja")).toBe(true);
  });

  it("una alerta sin motivo queda como riesgo_por_revisar y propone revisión humana", async () => {
    expect((await publicarContratos({ "DEMO-001": { ...alto, motivo: "sin_alerta" }, "DEMO-002": { probabilidad: 0.01, confianza: "alta", dias_con_senal: 13, motivo: "sin_alerta", evidencias: [] } })).status).toBe(201);
    expect((await leer(await pedir("/v1/contratos/DEMO-001"))).contrato).toMatchObject({ motivo: "riesgo_por_revisar", motivo_origen: "reglas", en_alerta: true });
    expect((await leer(await pedir("/v1/contratos/DEMO-002"))).contrato).toMatchObject({ motivo: "sin_alerta", en_alerta: false });
    expect(await leer(await pedir("/v1/contratos/DEMO-001/analisis", "POST"))).toMatchObject({ motivo: "riesgo_por_revisar", accion: "revision_humana", mensaje: "" });
    // El modelo no puede enviarlo.
    expect((await publicarContratos({ "DEMO-001": { ...alto, motivo: "riesgo_por_revisar" as never } })).status).toBe(422);
  });
  it("lo mismo en cuotas, salvo las que no están pendientes", async () => {
    const sinMotivo = { ...alto, motivo: "sin_alerta" };
    expect((await publicarCuotas({ "DEMO-001-C1": sinMotivo, "DEMO-011-C1": sinMotivo })).status).toBe(201);
    const l = (await leer(await pedir("/v1/cuotas?limite=100"))).cuotas as { id_cuota: string; motivo: string; motivo_origen: string; en_alerta: boolean }[];
    expect(l.find((c) => c.id_cuota === "DEMO-001-C1")).toMatchObject({ motivo: "riesgo_por_revisar", motivo_origen: "reglas", en_alerta: true });
    // DEMO-011-C1 está refinanciada: no entra en alerta, así que conserva su motivo.
    expect(l.find((c) => c.id_cuota === "DEMO-011-C1")).toMatchObject({ motivo: "sin_alerta", en_alerta: false });
    expect((await publicarCuotas({ "DEMO-001-C1": { ...alto, motivo: "riesgo_por_revisar" } })).status).toBe(422);
  });
  it("el agente no puede elegir riesgo_por_revisar si la predicción no lo trae", async () => {
    const { reglas } = (await leer(await pedir("/v1/reglas"))) as { reglas: Reglas };
    const ctx: ContextoAcciones = { en_alerta: true, dias_atraso: 0, historial: "desconocido", recordatorios_previos: 0, averia_consultada: false, ultimo_contacto: null, ahora: "2026-06-15T12:00:00.000Z" };
    const x = { motivo: "riesgo_por_revisar", accion: "revision_humana", mensaje: "", evidencias_usadas: [] } as Parameters<typeof verificar>[0];
    const p = { probabilidad: 0.6, confianza: "baja" as const, dias_con_senal: 3, motivo: "menos_trabajo" as const, evidencias: [] };
    expect(verificar(x, p, reglas, ctx)).toEqual([expect.stringContaining("Motivo no permitido")]);
    expect(verificar(x, { ...p, motivo: "riesgo_por_revisar" }, reglas, ctx)).toEqual([]);
  });

  it("solo las cuotas pendientes pueden estar en alerta: una que deja de serlo se oculta al leer pero sigue en el CSV", async () => {
    await correr();
    await correrCuotas();
    const alertas = async () => (await leer(await pedir("/v1/cuotas?solo_alertas=true&limite=100"))).cuotas as Cuota[];
    const antes = await alertas();
    expect(antes).toHaveLength(15);
    const q = antes[0]!;
    expect((await importarCuota({ id_cuota: q.id_cuota, id_contrato: q.id_contrato, n_cuota: q.n_cuota, fecha_vencimiento: q.fecha_vencimiento, estado: "pagada" })).status).toBe(200);
    expect((await alertas()).map((c) => c.id_cuota)).not.toContain(q.id_cuota);
    expect((await alertas())).toHaveLength(14);
    const todas = (await leer(await pedir("/v1/cuotas?limite=100"))).cuotas as { id_cuota: string; en_alerta: boolean }[];
    expect(todas.find((c) => c.id_cuota === q.id_cuota)!.en_alerta).toBe(false);
    const ficha = await leer(await pedir(`/v1/contratos/${q.id_contrato}`));
    expect(ficha.cuotas.find((c: { id_cuota: string }) => c.id_cuota === q.id_cuota).prediccion.en_alerta).toBe(false);
    const csv = await (await pedir("/v1/export.csv?nivel=cuota&permitir_mock=true")).text();
    expect(csv).toContain(`${q.id_contrato},${q.n_cuota},${q.fecha_vencimiento},`);
    // En una corrida nueva la pagada tampoco cuenta en la base: 70 cuotas pendientes dan 14 alertas.
    await correrCuotas();
    expect(await alertas()).toHaveLength(14);
  });

  it("el motivo de una cuota no usa el atraso del contrato si su estado llega al vencimiento", async () => {
    // DEMO-017 tiene 9 días de atraso y estado del 2026-06-15.
    expect((await importarCuota({ id_cuota: "DEMO-017-X", id_contrato: "DEMO-017", n_cuota: 3, fecha_vencimiento: "2026-06-15" })).status).toBe(200);
    expect((await correrCuotas()).status).toBe(201);
    const l = (await leer(await pedir("/v1/cuotas?id_contrato=DEMO-017"))).cuotas as { id_cuota: string; motivo: string; datos_hasta: string }[];
    expect(l.find((c) => c.id_cuota === "DEMO-017-C1")!.motivo).toBe("atraso_grande");
    const x = l.find((c) => c.id_cuota === "DEMO-017-X")!;
    expect(x.motivo).not.toBe("atraso_grande");
    expect(x.datos_hasta).toBe("2026-06-14");
  });

  it("una cuota pendiente en alerta cuenta como alerta del contrato para elegir la acción", async () => {
    expect((await publicarContratos({ "DEMO-001": { probabilidad: 0.01, confianza: "alta", dias_con_senal: 13, motivo: "menos_trabajo", evidencias: [] } })).status).toBe(201);
    const a = await leer(await pedir("/v1/contratos/DEMO-001/analisis", "POST"));
    expect(a.accion).toBe("no_contactar");
    expect((await publicarCuotas({ "DEMO-001-C1": { ...alto, motivo: "menos_trabajo" } })).status).toBe(201);
    const b = await leer(await pedir("/v1/contratos/DEMO-001/analisis", "POST"));
    expect(b.id).not.toBe(a.id);
    expect(b.accion).toBe("evaluar_pago_fraccionado");
    // Si la cuota deja de estar pendiente, ya no cuenta.
    await importarCuota({ id_cuota: "DEMO-001-C1", id_contrato: "DEMO-001", n_cuota: 1, fecha_vencimiento: "2026-06-24", estado: "pagada" });
    expect((await leer(await pedir("/v1/contratos/DEMO-001/analisis", "POST"))).accion).toBe("no_contactar");
  });
});

it("publica la documentación OpenAPI", async () => {
  const d = await leer(await pedir("/openapi.json", "GET", undefined, ""));
  expect(Object.keys(d.paths)).toEqual(expect.arrayContaining(["/api/v1/contratos/{id}/analisis", "/api/v1/cuotas", "/api/v1/cuotas/importar"]));
  expect(d.info.version).toBe("0.6.0");
});
