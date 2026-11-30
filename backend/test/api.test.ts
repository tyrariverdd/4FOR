import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env as envBase } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ejemploRespuesta from "../docs/ejemplos/modelo-respuesta.json";
import { predecirMock } from "../src/conectores/modelo";
import type { Entorno } from "../src/entorno";
import { RespuestaModelo, type Contrato, type Reglas } from "../src/esquemas";
import { app } from "../src/index";
import { priorizar } from "../src/servicios/datos";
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
const contratos = async () => (await env.DB.prepare("SELECT * FROM contratos ORDER BY id_contrato").all<Contrato>()).results;
const P = { fecha_corte: "2026-06-15", umbral_dias: 7, ventana_dias: 14 };
const simularFetch = (f: (url: string, init: RequestInit) => Response | Promise<Response>) =>
  vi.spyOn(globalThis, "fetch").mockImplementation(async (u, i) => f(String(u), i as RequestInit));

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
  };
  // Cada prueba parte de una base limpia.
  const { results } = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").all<{ name: string }>();
  const orden = ["decisiones", "analisis", "predicciones", "corridas", "reglas", "contratos", "d1_migrations"];
  for (const t of orden) if (results.some((r) => r.name === t)) await env.DB.exec(`DROP TABLE ${t}`);
  await applyD1Migrations(env.DB, (envBase as unknown as { MIGRACIONES: D1Migration[] }).MIGRACIONES);
  const r = await pedir("/v1/sesion", "POST", { usuario: "revisor", clave: "clave-de-prueba" }, "");
  cookie = r.headers.get("set-cookie")!.split(";")[0]!;
});
afterEach(() => vi.restoreAllMocks());

describe("sesión", () => {
  it("protege la API y deja pública solo la salud", async () => {
    expect((await pedir("/health", "GET", undefined, "")).status).toBe(200);
    for (const ruta of ["/v1/contratos", "/v1/reglas", "/v1/export.csv", "/v1/contratos/DEMO-001"]) {
      expect((await pedir(ruta, "GET", undefined, "")).status).toBe(401);
    }
    expect((await pedir("/v1/corridas", "POST", { fecha_corte: "2026-06-15" }, "")).status).toBe(401);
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
    expect(await leer(r)).toMatchObject({ estado: "publicada", origen: "mock", total: 50, desactualizada: false });
    const l = await leer(await pedir("/v1/contratos?limite=100"));
    expect(l.contratos).toHaveLength(50);
    expect(l.contratos.filter((c: { en_alerta: boolean }) => c.en_alerta)).toHaveLength(10);
    const p = l.contratos.map((c: { probabilidad: number }) => c.probabilidad);
    expect(p).toEqual([...p].sort((a: number, b: number) => b - a));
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
  });
  it("impide dos corridas a la vez y libera una colgada", async () => {
    const meter = (creada: string) =>
      env.DB.prepare("INSERT INTO corridas (id, fecha_corte, reglas_version, origen, estado, total, creada_en) VALUES ('x', '2026-06-15', 1, 'mock', 'procesando', 50, ?1)").bind(creada).run();
    await meter(new Date().toISOString());
    expect((await correr()).status).toBe(409);
    await env.DB.exec("DELETE FROM corridas");
    await meter("2026-01-01T00:00:00.000Z");
    expect((await correr()).status).toBe(201);
  });
  it("un modo mal escrito falla en vez de usar el mock", async () => {
    env.MODELO_MODO = "apii";
    expect((await correr()).status).toBe(503);
  });
  it("exporta el CSV del reto y no confunde simulación con entrega", async () => {
    await correr();
    expect((await pedir("/v1/export.csv")).status).toBe(409);
    const lineas = (await (await pedir("/v1/export.csv?permitir_mock=true")).text()).trim().split("\n");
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
  it("publica el archivo de respaldo y lo valida igual", async () => {
    const archivo = predecirMock(P, await contratos());
    const r = await pedir("/v1/corridas", "POST", { fecha_corte: "2026-06-15", archivo });
    expect(await leer(r)).toMatchObject({ estado: "publicada", origen: "archivo" });
    archivo.predicciones.pop();
    expect((await pedir("/v1/corridas", "POST", { fecha_corte: "2026-06-15", archivo })).status).toBe(502);
  });
  it("el ejemplo documentado cumple el contrato", () => {
    expect(RespuestaModelo.safeParse(ejemploRespuesta).success).toBe(true);
  });
});

describe("protección de datos", () => {
  it("en modo ficticio rechaza contratos que no sean DEMO", async () => {
    const r = await pedir("/v1/contratos/importar", "POST", { contratos: [{ id_contrato: "C-1", producto: "A", modelo_rastreador: "r", fecha_estado: "2026-06-15", dias_atraso: 0 }] });
    expect((await leer(r)).error.codigo).toBe("datos_no_permitidos");
  });
  it("Gemini no recibe datos reales sin autorización", async () => {
    await correr();
    Object.assign(env, { DATOS: "reales", AGENTE_MODO: "api" });
    const f = simularFetch(() => Response.json({}));
    const a = await leer(await pedir("/v1/contratos/DEMO-001/analisis", "POST"));
    expect(a).toMatchObject({ origen: "plantilla", aviso: "gemini_no_autorizado" });
    expect(f).not.toHaveBeenCalled();
  });
});

describe("reglas", () => {
  it("cambia el umbral, marca la corrida como desactualizada y exige una nueva", async () => {
    await correr();
    const a = await leer(await pedir("/v1/contratos/DEMO-001/analisis", "POST"));
    const { version, reglas } = await leer(await pedir("/v1/reglas"));
    const r = await pedir("/v1/reglas", "PUT", { version_esperada: version, nota: "Ensayo de 7 a 5", reglas: { ...reglas, umbral_dias: 5, porcentaje_alerta: 10 } });
    expect(await leer(r)).toMatchObject({ version: 2, reglas: { umbral_dias: 5 } });
    expect((await leer(await pedir("/v1/contratos"))).corrida.desactualizada).toBe(true);
    expect((await pedir("/v1/contratos/DEMO-001/analisis", "POST")).status).toBe(409);
    expect((await pedir("/v1/contratos/DEMO-001/decisiones", "POST", { analisis_id: a.id, tipo: "aprobar" })).status).toBe(409);
    expect(await leer(await correr())).toMatchObject({ reglas_version: 2, desactualizada: false });
    expect((await leer(await pedir("/v1/contratos?solo_alertas=true"))).contratos).toHaveLength(5);
  });
  it("detecta ediciones simultáneas y reglas incompletas", async () => {
    const { reglas } = await leer(await pedir("/v1/reglas"));
    expect((await pedir("/v1/reglas", "PUT", { version_esperada: 0, nota: "vieja", reglas })).status).toBe(409);
    const { sin_senal: _, ...incompleto } = reglas.acciones_por_motivo;
    expect((await pedir("/v1/reglas", "PUT", { version_esperada: 1, nota: "falta", reglas: { ...reglas, acciones_por_motivo: incompleto } })).status).toBe(422);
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
});

describe("agente y decisiones", () => {
  const casoConMensaje = async () => {
    await correr();
    return (await leer(await pedir("/v1/contratos?motivo=menos_trabajo"))).contratos[0].id_contrato as string;
  };
  it("propone, reutiliza el análisis y registra la decisión", async () => {
    const id = await casoConMensaje();
    const a = await leer(await pedir(`/v1/contratos/${id}/analisis`, "POST"));
    expect(a).toMatchObject({ origen: "mock", requiere_revision: true, accion: "mensaje_apoyo" });
    expect((await leer(await pedir(`/v1/contratos/${id}/analisis`, "POST"))).id).toBe(a.id);
    const d = await pedir(`/v1/contratos/${id}/decisiones`, "POST", { analisis_id: a.id, tipo: "aprobar" });
    expect(d.status).toBe(201);
    expect(await leer(d)).toMatchObject({ usuario: "revisor", accion: "mensaje_apoyo" });
    const ficha = await leer(await pedir(`/v1/contratos/${id}`));
    expect(ficha.contrato.ultima_decision).toBe("aprobar");
    expect(ficha.decisiones).toHaveLength(1);
  });
  it("revisa también lo que edita una persona y exige motivo al descartar", async () => {
    const id = await casoConMensaje();
    const { id: analisis_id } = await leer(await pedir(`/v1/contratos/${id}/analisis`, "POST"));
    const decidir = (x: object) => pedir(`/v1/contratos/${id}/decisiones`, "POST", { analisis_id, ...x });
    expect((await decidir({ tipo: "editar", accion: "mensaje_apoyo", mensaje: "Vamos a EMBARGAR tu unidad" })).status).toBe(422);
    expect((await decidir({ tipo: "editar", accion: "revision_tecnica", mensaje: "" })).status).toBe(422);
    expect((await decidir({ tipo: "descartar", comentario: "" })).status).toBe(422);
    expect((await decidir({ tipo: "editar", accion: "conversar_fecha", mensaje: "Hola, ¿conversamos?" })).status).toBe(201);
    expect((await pedir(`/v1/contratos/${id}/decisiones`, "POST", { analisis_id: "otro", tipo: "aprobar" })).status).toBe(409);
  });

  const llamada = (name: string, args: object, id = "c1") => ({ type: "function_call", id, name, arguments: args });
  const buena = { motivo: "menos_trabajo", accion: "mensaje_apoyo", mensaje: "Hola, ¿todo bien con tu unidad?", evidencias_usadas: ["dias_trabajados_7d"] };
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
    const a = await leer(await pedir(`/v1/contratos/${id}/analisis`, "POST"));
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
    expect(await leer(await pedir(`/v1/contratos/${id}/analisis`, "POST"))).toMatchObject({ origen: "plantilla", aviso });
    espia.mockImplementation(async () => Response.json({ steps: [llamada("entregar_analisis", buena)] }));
    expect((await leer(await pedir(`/v1/contratos/${id}/analisis`, "POST"))).origen).toBe("api");
  });
  it("el verificador rechaza cifras, evidencias, motivos y textos indebidos", async () => {
    const { reglas } = (await leer(await pedir("/v1/reglas"))) as { reglas: Reglas };
    const p = { probabilidad: 0.6, confianza: "alta" as const, dias_con_senal: 13, motivo: "menos_trabajo" as const, evidencias: [{ senal: "dias_trabajados_7d", valor: 3, habitual: 5.5 }] };
    const x = { ...buena } as Parameters<typeof verificar>[0];
    expect(verificar({ ...x, mensaje: "De 5,5 a 3 días" }, p, reglas)).toEqual([]);
    expect(verificar({ ...x, mensaje: "De 5,5 a 3 días", evidencias_usadas: [] }, p, reglas)).toHaveLength(2);
    expect(verificar({ ...x, evidencias_usadas: ["ingresos"] }, p, reglas)).toHaveLength(1);
    expect(verificar({ ...x, mensaje: "Vimos tu Ubicación" }, p, reglas)).toHaveLength(1);
    expect(verificar({ ...x, mensaje: "Entra a https://x.pe" }, p, reglas)).toHaveLength(1);
    expect(verificar({ ...x, motivo: "sin_senal", accion: "revision_tecnica", mensaje: "" }, p, reglas)).toHaveLength(1);
    expect(verificar({ ...x, motivo: "sin_senal", accion: "revision_tecnica", mensaje: "" }, { ...p, confianza: "baja" }, reglas)).toEqual([]);
  });
});

it("publica la documentación OpenAPI", async () => {
  const d = await leer(await pedir("/openapi.json", "GET", undefined, ""));
  expect(Object.keys(d.paths)).toContain("/api/v1/contratos/{id}/analisis");
});
