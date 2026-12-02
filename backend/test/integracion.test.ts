import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env as envBase } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pedirJson } from "../src/conectores/http";
import { predecirMock, predecirMockCuotas } from "../src/conectores/modelo";
import type { Entorno } from "../src/entorno";
import type { Contrato, Cuota } from "../src/esquemas";
import { app } from "../src/index";
import { contextoAccion, reglasVigentes, type FilaRiesgo } from "../src/servicios/datos";
import { sincronizar } from "../src/servicios/integracion";

const libre = { limit: async () => ({ success: true }) } as RateLimit;
const BASE = "https://modelo.test";
let env: Entorno;
let cookie: string;

const pedir = (ruta: string, metodo = "GET", cuerpo?: unknown, galleta = cookie) =>
  app.request(
    `https://api.test/api${ruta}`,
    { method: metodo, headers: { ...(galleta ? { cookie: galleta } : {}), ...(cuerpo ? { "content-type": "application/json" } : {}) }, body: cuerpo ? JSON.stringify(cuerpo) : undefined },
    env,
  );
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const leer = async (r: Response) => (await r.json()) as any;
const actualizar = () => pedir("/v1/integracion/actualizar", "POST");
const simularFetch = (f: (url: string, init: RequestInit) => Response | Promise<Response>) =>
  vi.spyOn(globalThis, "fetch").mockImplementation(async (u, i) => f(String(u), i as RequestInit));
const migraciones = () => (envBase as unknown as { MIGRACIONES: D1Migration[] }).MIGRACIONES;
const limpiarBase = async () => {
  const { results } = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").all<{ name: string }>();
  for (const t of ["decisiones", "analisis", "predicciones_cuota", "predicciones", "cuotas", "corridas", "reglas", "contratos", "d1_migrations"]) {
    if (results.some((r) => r.name === t)) await env.DB.exec(`DROP TABLE ${t}`);
  }
};
const uno = async <T>(sql: string) => (await env.DB.prepare(sql).first<T>())!;
const activos = async (tabla: "contratos" | "cuotas") => (await uno<{ n: number }>(`SELECT count(*) AS n FROM ${tabla} WHERE activo = 1`)).n;
const foto = async () => ({
  contratos: (await env.DB.prepare("SELECT * FROM contratos ORDER BY id_contrato").all()).results,
  cuotas: (await env.DB.prepare("SELECT * FROM cuotas ORDER BY id_cuota").all()).results,
});

// ---------- Servicio simulado ----------
const contratosDe = (n: number, desde = 1): Contrato[] =>
  Array.from({ length: n }, (_, i) => ({ id_contrato: `DEMO-P${String(desde + i).padStart(3, "0")}`, producto: null, modelo_rastreador: null, fecha_estado: "2026-06-14", dias_atraso: i === 0 ? 9 : 0 }));
const cuotasDe = (contratos: Contrato[]): Cuota[] =>
  contratos.flatMap((c) => [1, 2].map((n) => ({ id_cuota: `${c.id_contrato}-C${n}`, id_contrato: c.id_contrato, n_cuota: n, fecha_vencimiento: n === 1 ? "2026-06-30" : "2026-07-30", estado: "pendiente" as const })));
type Niveles = { contrato: object; cuota: object };
const disponible = (fecha_corte: string, total: number) => ({ disponible: true, fecha_corte, total });

function servicio(cambios: { contratos?: Contrato[]; cuotas?: Cuota[]; niveles?: Partial<Niveles>; crudoContratos?: unknown; crudoCuotas?: unknown; responder?: (ruta: string) => Response | null } = {}) {
  const contratos = cambios.contratos ?? contratosDe(6);
  const cuotas = cambios.cuotas ?? cuotasDe(contratos);
  const s = {
    contratos,
    cuotas,
    llamadas: [] as string[],
    claves: [] as (string | undefined)[],
    niveles: { contrato: disponible("2026-06-15", contratos.length), cuota: disponible("2026-06-22", cuotas.length), ...cambios.niveles } as Niveles,
  };
  const f = simularFetch(async (url, init) => {
    const ruta = url.replace(BASE, "");
    s.llamadas.push(`${init.method} ${ruta}`);
    s.claves.push((init.headers as Record<string, string>)["x-api-key"]);
    const otra = cambios.responder?.(ruta);
    if (otra) return otra;
    if (ruta === "/health") return Response.json({ estado: "ok", modelo_id: "modelo-prueba", version: "v1", niveles: s.niveles });
    if (ruta === "/v1/contratos") return Response.json(cambios.crudoContratos ?? { contratos });
    if (ruta === "/v1/cuotas") return Response.json(cambios.crudoCuotas ?? { cuotas });
    const p = JSON.parse(init.body as string);
    if (ruta === "/v1/predict") {
      const elegidos = contratos.filter((c) => p.contratos.includes(c.id_contrato));
      return Response.json(predecirMock({ fecha_corte: p.fecha_corte, umbral_dias: p.umbral_dias, ventana_dias: p.ventana_dias }, elegidos));
    }
    const ids = new Set(p.cuotas.map((q: { id_cuota: string }) => q.id_cuota));
    return Response.json(predecirMockCuotas({ fecha_corte: p.fecha_corte, umbral_dias: p.umbral_dias }, cuotas.filter((q) => ids.has(q.id_cuota)), contratos));
  });
  return { s, f };
}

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
    MODELO_MODO: "api",
    MODELO_API_URL: BASE,
  };
  await limpiarBase();
  await applyD1Migrations(env.DB, migraciones());
  const r = await pedir("/v1/sesion", "POST", { usuario: "revisor", clave: "clave-de-prueba" }, "");
  cookie = r.headers.get("set-cookie")!.split(";")[0]!;
});
afterEach(() => vi.restoreAllMocks());

describe("estado de la integración", () => {
  it("exige sesión", async () => {
    expect((await pedir("/v1/integracion", "GET", undefined, "")).status).toBe(401);
    expect((await pedir("/v1/integracion/actualizar", "POST", undefined, "")).status).toBe(401);
  });
  it("con el modelo simulado no está conectado y no se puede actualizar", async () => {
    env.MODELO_MODO = "mock";
    const f = simularFetch(() => Response.json({}));
    expect(await leer(await pedir("/v1/integracion"))).toEqual({ modo: "mock", conectado: false, modelo: null, error: "modelo_simulado" });
    const r = await actualizar();
    expect(r.status).toBe(409);
    expect((await leer(r)).error.codigo).toBe("modelo_simulado");
    expect(f).not.toHaveBeenCalled();
  });
  it("lee /health con la clave, una sola vez y sin seguir redirecciones", async () => {
    const { s, f } = servicio();
    const r = await leer(await pedir("/v1/integracion"));
    expect(r).toEqual({
      modo: "api",
      conectado: true,
      modelo: { modelo_id: "modelo-prueba", version: "v1", niveles: s.niveles },
      error: null,
    });
    expect(s.llamadas).toEqual(["GET /health"]);
    expect(s.claves).toEqual(["k-modelo"]);
    expect(f.mock.calls[0]![1]!.redirect).toBe("manual");
  });
  it("una falla del servicio responde 200 con conectado=false y el código", async () => {
    const f = simularFetch(() => {
      throw new TypeError("connect ECONNREFUSED");
    });
    expect(await leer(await pedir("/v1/integracion"))).toEqual({ modo: "api", conectado: false, modelo: null, error: "modelo_sin_conexion" });
    expect(f).toHaveBeenCalledTimes(1); // sin reintento
    simularFetch(() => {
      throw new DOMException("x", "TimeoutError");
    });
    expect((await leer(await pedir("/v1/integracion"))).error).toBe("modelo_tiempo_agotado");
    simularFetch(() => new Response("secreto-interno", { status: 401 }));
    const r = await pedir("/v1/integracion");
    expect(r.status).toBe(200);
    expect(await r.text()).not.toContain("secreto-interno");
    simularFetch(() => Response.json({ estado: "ok", modelo_id: "m", version: "1", niveles: {}, extra: 1 }));
    expect((await leer(await pedir("/v1/integracion"))).error).toBe("modelo_respuesta_invalida");
    simularFetch(() => new Response("redirigido", { status: 302, headers: { location: "https://otro.test" } }));
    expect((await leer(await pedir("/v1/integracion"))).error).toBe("modelo_error");
    delete env.MODELO_API_KEY;
    expect((await leer(await pedir("/v1/integracion"))).error).toBe("falta_secreto");
  });
  it("sigue exigiendo https salvo en esta computadora", async () => {
    env.MODELO_API_URL = "http://modelo.test";
    const f = simularFetch(() => Response.json({}));
    expect((await leer(await pedir("/v1/integracion"))).error).toBe("configuracion_invalida");
    expect(f).not.toHaveBeenCalled();
    env.MODELO_API_URL = "http://127.0.0.1:8001";
    const { s } = servicio();
    simularFetch((u) => (u === "http://127.0.0.1:8001/health" ? Response.json({ estado: "ok", modelo_id: "m", version: "1", niveles: s.niveles }) : new Response("", { status: 404 })));
    expect((await leer(await pedir("/v1/integracion"))).conectado).toBe(true);
  });
});

describe("actualizar desde el servicio", () => {
  it("sincroniza, publica ambos niveles y deja todo consultable de punta a punta", async () => {
    // Una corrida anterior (simulada) sobre los 50 contratos de demostración.
    env.MODELO_MODO = "mock";
    const antigua = await leer(await pedir("/v1/corridas", "POST", { fecha_corte: "2026-06-15" }));
    env.MODELO_MODO = "api";
    const { s } = servicio();
    const r = await actualizar();
    expect(r.status).toBe(200);
    const d = await leer(r);
    expect(d.sincronizados).toEqual({ contratos: 6, cuotas: 12, desactivados: { contratos: 50, cuotas: 75 } });
    expect(d.corridas.map((c: { nivel: string; estado: string; error: unknown }) => [c.nivel, c.estado, c.error])).toEqual([["contrato", "publicada", null], ["cuota", "publicada", null]]);
    expect(d.corridas[0].corrida).toMatchObject({ nivel: "contrato", origen: "api", total: 6, fecha_corte: "2026-06-15", modelo_id: "modelo-falso" });
    expect(d.corridas[1].corrida).toMatchObject({ nivel: "cuota", origen: "api", total: 12, fecha_corte: "2026-06-22" });
    expect(s.llamadas.filter((x) => x.startsWith("GET")).sort()).toEqual(["GET /health", "GET /v1/contratos", "GET /v1/cuotas"]);
    expect(s.claves.every((k) => k === "k-modelo")).toBe(true);

    const lista = await leer(await pedir("/v1/contratos?limite=100"));
    expect(lista.contratos.map((c: Contrato) => c.id_contrato).sort()).toEqual(contratosDe(6).map((c) => c.id_contrato));
    expect(lista.contratos[0]).not.toHaveProperty("activo");
    const cuotas = await leer(await pedir("/v1/cuotas?limite=100"));
    expect(cuotas.cuotas).toHaveLength(12);
    const ficha = await leer(await pedir("/v1/contratos/DEMO-P001"));
    expect(ficha.contrato).toMatchObject({ id_contrato: "DEMO-P001", producto: null, dias_atraso: 9, motivo: "atraso_grande" });
    expect(ficha.cuotas).toHaveLength(2);
    expect(ficha.cuotas[0].prediccion).not.toBeNull();
    expect(ficha.corrida_cuotas.id).toBe(d.corridas[1].corrida.id);
    const analisis = await pedir("/v1/contratos/DEMO-P001/analisis", "POST");
    expect(analisis.status).toBe(200);
    expect(await leer(analisis)).toMatchObject({ id_contrato: "DEMO-P001", requiere_revision: true });
    const csvC = (await (await pedir("/v1/export.csv?nivel=contrato")).text()).trim().split("\n");
    expect(csvC[0]).toBe("id_contrato,fecha_corte,probabilidad");
    expect(csvC).toHaveLength(7);
    const csvQ = (await (await pedir("/v1/export.csv?nivel=cuota")).text()).trim().split("\n");
    expect(csvQ[0]).toBe("id_contrato,n_cuota,fecha_vencimiento,probabilidad");
    expect(csvQ).toHaveLength(13);

    // El historial de lo desactivado se sigue leyendo en la corrida anterior.
    expect((await leer(await pedir(`/v1/contratos?corrida=${antigua.id}&limite=100`))).contratos).toHaveLength(50);
    expect((await pedir(`/v1/contratos/DEMO-001?corrida=${antigua.id}`)).status).toBe(200);
    expect((await pedir("/v1/contratos/DEMO-001")).status).toBe(404);
  });
  it("publica primero el corte más antiguo y, si empatan, el contrato", async () => {
    const { s } = servicio({ niveles: { contrato: disponible("2026-06-22", 6), cuota: disponible("2026-06-15", 12) } });
    const d = await leer(await actualizar());
    expect(d.corridas.map((c: { nivel: string }) => c.nivel)).toEqual(["cuota", "contrato"]);
    expect(s.llamadas.filter((x) => x.startsWith("POST")).map((x) => x.slice(5))).toEqual(["/v1/predict-cuotas", "/v1/predict"]);
    expect(d.corridas[0].corrida.publicada_en <= d.corridas[1].corrida.publicada_en).toBe(true);

    const empate = servicio({ niveles: { contrato: disponible("2026-06-15", 6), cuota: disponible("2026-06-15", 12) } });
    const e = await leer(await actualizar());
    expect(e.corridas.map((c: { nivel: string }) => c.nivel)).toEqual(["contrato", "cuota"]);
    expect(empate.s.llamadas.filter((x) => x.startsWith("POST")).map((x) => x.slice(5))).toEqual(["/v1/predict", "/v1/predict-cuotas"]);
  });
  it("un nivel con fuga no tumba al otro y no toca las cuotas", async () => {
    // El servicio rechazó el nivel cuota: no hay cuotas que traer ni que desactivar.
    const { s } = servicio({ niveles: { cuota: { disponible: false, motivo: "fuga_temporal" } } });
    const r = await actualizar();
    expect(r.status).toBe(200);
    const d = await leer(r);
    expect(d.sincronizados).toEqual({ contratos: 6, cuotas: 0, desactivados: { contratos: 50, cuotas: 0 } });
    expect(d.corridas).toMatchObject([
      { nivel: "contrato", estado: "publicada", error: null },
      { nivel: "cuota", estado: "no_disponible", corrida: null, error: "fuga_temporal" },
    ]);
    expect(s.llamadas).not.toContain("GET /v1/cuotas");
    expect(await activos("cuotas")).toBe(75);
    expect((await pedir("/v1/contratos")).status).toBe(200);
    expect((await pedir("/v1/cuotas")).status).toBe(404); // aún no hay corrida de cuotas
  });
  it("una corrida de nivel que falla conserva la última publicada de ese nivel", async () => {
    servicio();
    const primera = await leer(await actualizar());
    const previa = primera.corridas[1].corrida.id;
    // Ahora el servicio responde 409 por fuga solo en el nivel cuota.
    const { s } = servicio({ responder: (ruta) => (ruta === "/v1/predict-cuotas" ? Response.json({ error: "fuga_temporal" }, { status: 409 }) : null) });
    const r = await actualizar();
    expect(r.status).toBe(200);
    const d = await leer(r);
    expect(d.corridas).toMatchObject([
      { nivel: "contrato", estado: "publicada" },
      { nivel: "cuota", estado: "fallida", error: "fuga_temporal_modelo", corrida: { estado: "fallida" } },
    ]);
    expect(s.llamadas.filter((x) => x === "POST /v1/predict-cuotas")).toHaveLength(1); // 4xx no se reintenta
    expect((await leer(await pedir("/v1/cuotas"))).corrida.id).toBe(previa);
  });
  it("si ninguna corrida se publica responde 502 con el detalle", async () => {
    servicio({ responder: (ruta) => (ruta.startsWith("/v1/predict") ? Response.json({ error: "fuga_temporal" }, { status: 409 }) : null) });
    const r = await actualizar();
    expect(r.status).toBe(502);
    const e = (await leer(r)).error;
    expect(e.codigo).toBe("sin_corridas_publicadas");
    expect(e.detalle.corridas.map((c: { estado: string; error: string }) => [c.estado, c.error])).toEqual([["fallida", "fuga_temporal_modelo"], ["fallida", "fuga_temporal_modelo"]]);
    expect(e.detalle.sincronizados.contratos).toBe(6);
  });
  it("sin niveles disponibles no sincroniza nada", async () => {
    const { s } = servicio({ niveles: { contrato: { disponible: false, motivo: "entrada_invalida" }, cuota: { disponible: false, motivo: "fuga_temporal" } } });
    const antes = await foto();
    const r = await actualizar();
    expect(r.status).toBe(502);
    const e = (await leer(r)).error;
    expect(e.codigo).toBe("sin_corridas_publicadas");
    expect(e.detalle.corridas.map((c: { estado: string; error: string }) => [c.estado, c.error])).toEqual([["no_disponible", "entrada_invalida"], ["no_disponible", "fuga_temporal"]]);
    expect(s.llamadas).toEqual(["GET /health"]);
    expect(await foto()).toEqual(antes);
  });
  it("con el servicio caído falla sin tocar nada", async () => {
    const antes = await foto();
    simularFetch(() => {
      throw new TypeError("caído");
    });
    const r = await actualizar();
    expect(r.status).toBe(502);
    expect((await leer(r)).error.codigo).toBe("modelo_sin_conexion");
    expect(await foto()).toEqual(antes);
  });
  it("aplica el límite de uso", async () => {
    env.LIMITE_COSTOSO = { limit: async () => ({ success: false }) } as RateLimit;
    const f = simularFetch(() => Response.json({}));
    expect((await actualizar()).status).toBe(429);
    expect(f).not.toHaveBeenCalled();
  });
  it("rechaza si hay una corrida en proceso y no cambia nada", async () => {
    servicio();
    await env.DB.prepare("INSERT INTO corridas (id, fecha_corte, reglas_version, origen, estado, total, creada_en) VALUES ('x', '2026-06-15', 1, 'mock', 'procesando', 50, ?1)").bind(new Date().toISOString()).run();
    const antes = await foto();
    const r = await actualizar();
    expect(r.status).toBe(409);
    expect((await leer(r)).error.codigo).toBe("corrida_en_proceso");
    expect(await foto()).toEqual(antes);
  });
  it("traduce un 409 por fuga del servicio al crear una corrida normal", async () => {
    servicio({ responder: (ruta) => (ruta === "/v1/predict" ? Response.json({ error: "fuga_temporal" }, { status: 409 }) : null) });
    const r = await pedir("/v1/corridas", "POST", { fecha_corte: "2026-06-15" });
    expect(r.status).toBe(502);
    expect((await leer(r)).error.codigo).toBe("fuga_temporal_modelo");
  });
});

describe("catálogo inválido", () => {
  const c6 = contratosDe(6);
  const casos: [string, Parameters<typeof servicio>[0], string][] = [
    ["contratos repetidos", { crudoContratos: { contratos: [...c6, c6[0]] } }, "modelo_respuesta_invalida"],
    ["campo no acordado", { crudoContratos: { contratos: c6.map((c) => ({ ...c, extra: 1 })) } }, "modelo_respuesta_invalida"],
    ["más de 1000 contratos", { crudoContratos: { contratos: contratosDe(1001) } }, "modelo_respuesta_invalida"],
    ["cuota de un contrato ausente", { crudoCuotas: { cuotas: [...cuotasDe(c6), { ...cuotasDe(c6)[0]!, id_cuota: "DEMO-P099-C1", id_contrato: "DEMO-P099" }] } }, "modelo_respuesta_invalida"],
    ["cuotas repetidas", { crudoCuotas: { cuotas: [...cuotasDe(c6), cuotasDe(c6)[0]] } }, "modelo_respuesta_invalida"],
    ["número de cuota repetido", { crudoCuotas: { cuotas: cuotasDe(c6).map((q) => ({ ...q, n_cuota: 1 })) } }, "modelo_respuesta_invalida"],
    ["estado de cuota desconocido", { crudoCuotas: { cuotas: cuotasDe(c6).map((q) => ({ ...q, estado: "vencida" })) } }, "modelo_respuesta_invalida"],
    ["ids que no son de demostración", { contratos: [{ ...c6[0]!, id_contrato: "C-1" }], cuotas: [] }, "datos_no_permitidos"],
  ];
  it.each(casos)("no cambia nada con %s", async (_, cambios, codigo) => {
    servicio(cambios);
    const antes = await foto();
    const r = await actualizar();
    expect(r.status).toBeGreaterThanOrEqual(422);
    expect((await leer(r)).error.codigo).toBe(codigo);
    expect(await foto()).toEqual(antes);
    expect(await uno<{ n: number }>("SELECT count(*) AS n FROM corridas")).toEqual({ n: 0 });
  });
  it("un catálogo vacío de contratos da 502 y no toca nada", async () => {
    servicio({ crudoContratos: { contratos: [] }, crudoCuotas: { cuotas: [] } });
    const antes = await foto();
    const r = await actualizar();
    expect(r.status).toBe(502);
    expect((await leer(r)).error.codigo).toBe("catalogo_vacio");
    expect(await foto()).toEqual(antes);
  });
  it("la sincronización es una sola transacción: si algo falla, no queda nada a medias", async () => {
    const antes = await foto();
    // n_cuota 0 pasa por alto la validación de Zod (se llama directo) y lo rechaza la base al final del lote.
    const cuotas = cuotasDe(contratosDe(2)).map((q, i) => (i === 3 ? { ...q, n_cuota: 0 } : q));
    await expect(sincronizar(env, contratosDe(2), cuotas)).rejects.toThrow();
    expect(await foto()).toEqual(antes);
  });
  it("un número de cuota que ya usa otra cuota guardada da 409 y no cambia nada", async () => {
    const contratos = contratosDe(2);
    await sincronizar(env, contratos, cuotasDe(contratos));
    const antes = await foto();
    const otra = cuotasDe(contratos).map((q) => ({ ...q, id_cuota: `${q.id_cuota}-X` }));
    await expect(sincronizar(env, contratos, otra)).rejects.toMatchObject({ estado: 409, codigo: "n_cuota_en_conflicto" });
    expect(await foto()).toEqual(antes);
  });
});

describe("desactivación y reactivación", () => {
  it("desactiva lo que el servicio ya no publica, lo reactiva si vuelve y nunca borra", async () => {
    const todos = contratosDe(6);
    let r = await sincronizar(env, todos, cuotasDe(todos));
    expect(r).toEqual({ contratos: 6, cuotas: 12, desactivados: { contratos: 50, cuotas: 75 } });
    const dos = todos.slice(0, 2);
    r = await sincronizar(env, dos, cuotasDe(dos));
    expect(r).toEqual({ contratos: 2, cuotas: 4, desactivados: { contratos: 4, cuotas: 8 } });
    expect([await activos("contratos"), await activos("cuotas")]).toEqual([2, 4]);
    expect((await uno<{ n: number }>("SELECT count(*) AS n FROM contratos")).n).toBe(56);
    expect((await uno<{ n: number }>("SELECT count(*) AS n FROM cuotas")).n).toBe(87);
    // Vuelven los seis: se reactivan sin duplicarse.
    r = await sincronizar(env, todos, cuotasDe(todos));
    expect(r.desactivados).toEqual({ contratos: 0, cuotas: 0 });
    expect([await activos("contratos"), await activos("cuotas")]).toEqual([6, 12]);
    expect((await uno<{ n: number }>("SELECT count(*) AS n FROM contratos")).n).toBe(56);
  });
  it("importar vuelve a activar", async () => {
    const dos = contratosDe(2);
    await sincronizar(env, dos, cuotasDe(dos));
    expect((await uno<{ activo: number }>("SELECT activo FROM contratos WHERE id_contrato = 'DEMO-001'")).activo).toBe(0);
    const demo = { id_contrato: "DEMO-001", producto: "A", modelo_rastreador: "r", fecha_estado: "2026-06-15", dias_atraso: 0 };
    expect((await pedir("/v1/contratos/importar", "POST", { contratos: [demo] })).status).toBe(200);
    expect((await uno<{ activo: number }>("SELECT activo FROM contratos WHERE id_contrato = 'DEMO-001'")).activo).toBe(1);
    const q = { id_cuota: "DEMO-001-C1", id_contrato: "DEMO-001", n_cuota: 1, fecha_vencimiento: "2026-06-27", estado: "pendiente" };
    expect((await uno<{ activo: number }>("SELECT activo FROM cuotas WHERE id_cuota = 'DEMO-001-C1'")).activo).toBe(0);
    expect((await pedir("/v1/cuotas/importar", "POST", { cuotas: [q] })).status).toBe(200);
    expect((await uno<{ activo: number }>("SELECT activo FROM cuotas WHERE id_cuota = 'DEMO-001-C1'")).activo).toBe(1);
  });
  it("las corridas solo cubren lo activo", async () => {
    await sincronizar(env, contratosDe(3), null);
    env.MODELO_MODO = "mock";
    expect(await leer(await pedir("/v1/corridas", "POST", { fecha_corte: "2026-06-15" }))).toMatchObject({ total: 3 });
    // Las cuotas de demostración pertenecen a contratos desactivados: no hay nada que correr.
    const sin = await pedir("/v1/corridas", "POST", { fecha_corte: "2026-06-15", nivel: "cuota" });
    expect(sin.status).toBe(409);
    expect((await leer(sin)).error.codigo).toBe("sin_cuotas");
    await sincronizar(env, contratosDe(3), cuotasDe(contratosDe(2)));
    expect(await leer(await pedir("/v1/corridas", "POST", { fecha_corte: "2026-06-22", nivel: "cuota" }))).toMatchObject({ total: 4 });
    // Desactivar una cuota suelta la saca de la siguiente corrida.
    await env.DB.exec("UPDATE cuotas SET activo = 0 WHERE id_cuota = 'DEMO-P001-C2'");
    expect(await leer(await pedir("/v1/corridas", "POST", { fecha_corte: "2026-06-22", nivel: "cuota" }))).toMatchObject({ total: 3 });
  });
  it("una cuota inactiva no cuenta como cuota en alerta del contexto", async () => {
    env.MODELO_MODO = "mock";
    expect((await pedir("/v1/corridas", "POST", { fecha_corte: "2026-06-15" })).status).toBe(201);
    expect((await pedir("/v1/corridas", "POST", { fecha_corte: "2026-06-15", nivel: "cuota" })).status).toBe(201);
    const { id_contrato } = await uno<{ id_contrato: string }>("SELECT p.id_contrato FROM predicciones_cuota p JOIN cuotas q ON q.id_cuota = p.id_cuota WHERE p.en_alerta = 1 AND q.estado = 'pendiente' LIMIT 1");
    const { reglas } = await reglasVigentes(env.DB);
    const ficha = { id_contrato, en_alerta: 0, dias_atraso: 0, indicadores: null } as unknown as FilaRiesgo;
    expect((await contextoAccion(env.DB, ficha, reglas)).en_alerta).toBe(true);
    await env.DB.prepare("UPDATE cuotas SET activo = 0 WHERE id_contrato = ?1").bind(id_contrato).run();
    expect((await contextoAccion(env.DB, ficha, reglas)).en_alerta).toBe(false);
  });
});

describe("migración 0005", () => {
  it("actualiza una base de la primera versión sin perder filas y con los controles", async () => {
    await limpiarBase();
    await applyD1Migrations(env.DB, migraciones().filter((m) => m.name.includes("0001") || m.name.includes("0002")));
    const aplicar = (sql: string) => env.DB.prepare(sql).run();
    await aplicar("INSERT INTO contratos (id_contrato, producto, modelo_rastreador, fecha_estado, dias_atraso) VALUES ('DEMO-901', 'A', 'r', '2026-06-15', 2)");
    await aplicar("INSERT INTO corridas (id, fecha_corte, reglas_version, origen, estado, total, creada_en, publicada_en) VALUES ('c1', '2026-06-15', 1, 'mock', 'publicada', 1, 't', 't')");
    await aplicar("INSERT INTO predicciones (corrida_id, id_contrato, posicion, en_alerta, probabilidad, confianza, dias_con_senal, motivo, evidencias) VALUES ('c1', 'DEMO-901', 1, 1, 0.5, 'alta', 12, 'menos_trabajo', '[]')");
    await applyD1Migrations(env.DB, migraciones());
    expect((await env.DB.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
    expect(await uno("SELECT id_contrato, producto, dias_atraso, activo FROM contratos WHERE id_contrato = 'DEMO-901'")).toEqual({ id_contrato: "DEMO-901", producto: "A", dias_atraso: 2, activo: 1 });
    expect((await uno<{ n: number }>("SELECT count(*) AS n FROM predicciones")).n).toBe(1);
    expect((await uno<{ n: number }>("SELECT count(*) AS n FROM cuotas WHERE activo = 1")).n).toBe(75);
    expect((await uno<{ n: number }>("SELECT count(*) AS n FROM contratos WHERE activo = 1")).n).toBe(51);
    expect(await uno<{ n: number }>("SELECT count(*) AS n FROM d1_migrations")).toEqual({ n: 7 });
    await expect(aplicar("UPDATE contratos SET activo = 2 WHERE id_contrato = 'DEMO-901'")).rejects.toThrow();
    await expect(aplicar("UPDATE cuotas SET activo = NULL")).rejects.toThrow();
    // Lo anterior sigue funcionando.
    env.MODELO_MODO = "mock";
    expect((await pedir("/v1/corridas", "POST", { fecha_corte: "2026-06-15" })).status).toBe(201);
  });
});

describe("pedirJson", () => {
  const abrir = (cuerpo: string, estado = 409) => simularFetch(() => new Response(cuerpo, { status: estado }));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const llamar = (codigos?: readonly string[]): Promise<any> => pedirJson(`${BASE}/x`, { method: "GET" }, { servicio: "modelo", tiempoMs: 1000, reintentos: 0, codigos }).catch((e: unknown) => e);
  it("expone solo un código exactamente conocido", async () => {
    abrir('{"error":"fuga_temporal"}');
    expect((await llamar(["fuga_temporal"])).detalle).toEqual({ estado_http: 409, codigo_servicio: "fuga_temporal" });
    for (const malo of ['{"error":"fuga_temporal "}', '{"error":"FUGA_TEMPORAL"}', '{"error":"clave secreta"}', '{"error":["fuga_temporal"]}', '{"error":{"codigo":"fuga_temporal"}}', '"fuga_temporal"', "null", "fuga_temporal", ""]) {
      abrir(malo);
      const e = await llamar(["fuga_temporal"]);
      expect(e.detalle).toEqual({ estado_http: 409 });
      expect(JSON.stringify(e)).not.toContain("secreta");
    }
    abrir('{"error":"fuga_temporal"}');
    expect((await llamar()).detalle).toEqual({ estado_http: 409 });
  });
});

it("la documentación OpenAPI incluye la integración", async () => {
  const d = await leer(await pedir("/openapi.json", "GET", undefined, ""));
  expect(Object.keys(d.paths)).toEqual(expect.arrayContaining(["/api/v1/integracion", "/api/v1/integracion/actualizar"]));
  expect(d.info.version).toBe("0.6.0");
});
