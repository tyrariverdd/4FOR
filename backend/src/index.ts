import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { bodyLimit } from "hono/body-limit";
import { secureHeaders } from "hono/secure-headers";
import { modoAgente } from "./conectores/agente";
import { modoModelo } from "./conectores/modelo";
import { ErrorApp, modoDatos, opcion, type Entorno } from "./entorno";
import * as E from "./esquemas";
import * as datos from "./servicios/datos";
import { historial, registrar } from "./servicios/decisiones";
import { actualizarDesdeModelo, estadoIntegracion } from "./servicios/integracion";
import { cerrar, exigirSesion, iniciar, limitar, type App } from "./servicios/sesion";

export const app = new OpenAPIHono<App>({
  defaultHook: (r) => {
    if (r.success) return;
    const detalle = r.error.issues.slice(0, 10).map((i) => ({ campo: i.path.join("."), problema: i.message }));
    throw new ErrorApp(422, "entrada_invalida", "Revisa los datos enviados", detalle);
  },
});

app.use(secureHeaders());
app.use(async (c, next) => {
  c.set("solicitudId", crypto.randomUUID());
  await next();
  c.header("cache-control", "no-store");
  c.header("x-solicitud-id", c.get("solicitudId"));
});
app.use(bodyLimit({ maxSize: 2_000_000, onError: () => { throw new ErrorApp(413, "cuerpo_muy_grande", "El máximo es 2 MB"); } }));

app.onError((e, c) => {
  const solicitud_id = c.get("solicitudId") ?? "";
  const responder = (estado: number, codigo: string, mensaje: string, detalle?: unknown) =>
    c.json({ error: { codigo, mensaje, ...(detalle === undefined ? {} : { detalle }) }, solicitud_id }, estado as 500);
  if (e instanceof ErrorApp) return responder(e.estado, e.codigo, e.message, e.detalle);
  if ("status" in e && typeof e.status === "number" && e.status < 500) return responder(e.status, "solicitud_invalida", "La solicitud no es válida");
  // Sin mensaje ni cuerpo: los registros no deben contener datos.
  console.error("error_interno", solicitud_id, e.name);
  return responder(500, "error_interno", "Ocurrió un error inesperado");
});
app.notFound((c) => c.json({ error: { codigo: "no_encontrado", mensaje: "La ruta no existe" }, solicitud_id: c.get("solicitudId") ?? "" }, 404));

// Solo estas rutas son públicas; todo /api/v1 exige sesión salvo el inicio de sesión.
const PUBLICAS = new Set(["POST /api/v1/sesion"]);
app.use("/api/v1/*", async (c, next) => {
  if (!PUBLICAS.has(`${c.req.method} ${c.req.path}`)) await exigirSesion(c);
  await next();
});

// ---------- Utilidades de definición ----------
const json = <T extends z.ZodType>(schema: T, description: string) => ({ description, content: { "application/json": { schema } } });
const cuerpo = <T extends z.ZodType>(schema: T) => ({ body: { required: true, content: { "application/json": { schema } } } });
const errores = { default: json(E.ErrorSalida, "Error") };
const params = z.object({ id: E.IdContrato });
const corridaQuery = z.object({ corrida: z.uuid().optional() });

// ---------- Estado y sesión ----------
app.openapi(
  createRoute({
    method: "get", path: "/api/health", tags: ["Estado"],
    responses: { 200: json(z.object({ estado: z.literal("ok"), datos: z.string(), modelo: z.string(), agente: z.string(), gps: z.string(), reglas_version: z.int() }), "Servicio disponible"), ...errores },
  }),
  async (c) => {
    const { version } = await datos.reglasVigentes(c.env.DB);
    return c.json({
      estado: "ok" as const, datos: modoDatos(c.env), modelo: modoModelo(c.env), agente: modoAgente(c.env),
      gps: opcion("GPS_MODO", c.env.GPS_MODO, ["mock", "apagado"] as const), reglas_version: version,
    }, 200);
  },
);
app.openapi(
  createRoute({
    method: "post", path: "/api/v1/sesion", tags: ["Sesión"],
    request: cuerpo(z.strictObject({ usuario: z.string().max(100), clave: z.string().max(200) })),
    responses: { 204: { description: "Sesión iniciada (cookie HttpOnly)" }, ...errores },
  }),
  async (c) => {
    // Detrás de Vercel varias personas pueden compartir IP; por eso el límite va por IP y usuario.
    const { usuario, clave } = c.req.valid("json");
    await limitar(c.env.LIMITE_LOGIN, `${c.req.header("cf-connecting-ip") ?? "local"}|${usuario}`);
    await iniciar(c, usuario, clave);
    return c.body(null, 204);
  },
);
app.openapi(
  createRoute({ method: "delete", path: "/api/v1/sesion", tags: ["Sesión"], responses: { 204: { description: "Sesión cerrada" }, ...errores } }),
  (c) => { cerrar(c); return c.body(null, 204); },
);

// ---------- Integración con el servicio del modelo ----------
app.openapi(
  createRoute({
    method: "get", path: "/api/v1/integracion", tags: ["Integración"], summary: "Estado de la conexión con el servicio del modelo",
    description: "Nunca responde 5xx por una falla del servicio: devuelve conectado=false y el código del error.",
    responses: { 200: json(E.Integracion, "Estado"), ...errores },
  }),
  async (c) => c.json(await estadoIntegracion(c.env), 200),
);
app.openapi(
  createRoute({
    method: "post", path: "/api/v1/integracion/actualizar", tags: ["Integración"], summary: "Trae contratos y cuotas del servicio y publica las corridas",
    description:
      "Solo con MODELO_MODO=api. Sincroniza contratos y cuotas en una transacción (activa lo recibido y desactiva lo demás) y publica las corridas de los niveles " +
      "disponibles, primero el corte más antiguo. Un nivel que falla no impide el otro. Si ninguna se publica responde 502 con el detalle por nivel.",
    responses: { 200: json(E.Actualizacion, "Sincronizado y publicado"), ...errores },
  }),
  async (c) => {
    await limitar(c.env.LIMITE_COSTOSO, "integracion");
    return c.json(await actualizarDesdeModelo(c.env), 200);
  },
);

// ---------- Corridas ----------
app.openapi(
  createRoute({
    method: "post", path: "/api/v1/corridas", tags: ["Corridas"], summary: "Pide predicciones al modelo y las publica",
    description:
      "El nivel (contrato por defecto, o cuota) define a qué se le pide predicción. Con «archivo» publica el respaldo entregado por el equipo del modelo, " +
      "con el mismo control de validez; debe tener el esquema del nivel indicado. La última publicada se lleva por nivel.",
    request: cuerpo(
      z.union([
        z.strictObject({ fecha_corte: E.Fecha, nivel: z.literal("contrato").default("contrato"), archivo: E.RespuestaModelo.optional() }),
        z.strictObject({ fecha_corte: E.Fecha, nivel: z.literal("cuota"), archivo: E.RespuestaModeloCuotas.optional() }),
      ]),
    ),
    responses: { 201: json(E.Corrida, "Corrida publicada"), ...errores },
  }),
  async (c) => {
    await limitar(c.env.LIMITE_COSTOSO, "corridas");
    const { fecha_corte, nivel, archivo } = c.req.valid("json");
    return c.json(await datos.crearCorrida(c.env, fecha_corte, nivel, archivo), 201);
  },
);
app.openapi(
  createRoute({
    method: "get", path: "/api/v1/corridas/{id}", tags: ["Corridas"], request: { params: z.object({ id: z.uuid() }) },
    responses: { 200: json(E.Corrida, "Corrida"), ...errores },
  }),
  async (c) => c.json(await datos.obtenerCorrida(c.env.DB, c.req.valid("param").id), 200),
);

// ---------- Contratos ----------
const aSalida = ({ evidencias: _, indicadores: __, en_alerta, ...f }: datos.FilaRiesgo) => ({ ...f, en_alerta: en_alerta === 1 });
app.openapi(
  createRoute({
    method: "get", path: "/api/v1/contratos", tags: ["Contratos"], summary: "Lista priorizada de la última corrida publicada",
    request: {
      query: corridaQuery.extend({
        solo_alertas: z.enum(["true", "false"]).default("false"),
        motivo: E.Motivo.optional(),
        desde: z.coerce.number().int().min(0).default(0).describe("Última posición recibida"),
        limite: z.coerce.number().int().min(1).max(100).default(50),
      }),
    },
    responses: { 200: json(z.object({ corrida: E.Corrida, contratos: z.array(E.ContratoConRiesgo), siguiente: z.int().nullable() }), "Lista"), ...errores },
  }),
  async (c) => {
    const q = c.req.valid("query");
    const corrida = await datos.corridaPublicada(c.env.DB, q.corrida);
    const { filas, siguiente } = await datos.listar(c.env.DB, corrida.id, { ...q, solo_alertas: q.solo_alertas === "true" });
    return c.json({ corrida, contratos: filas.map(aSalida), siguiente }, 200);
  },
);
app.openapi(
  createRoute({
    method: "post", path: "/api/v1/contratos/importar", tags: ["Contratos"], summary: "Carga o actualiza contratos",
    request: cuerpo(z.strictObject({ contratos: z.array(E.Contrato).min(1).max(1000) })),
    responses: { 200: json(z.object({ importados: z.int() }), "Contratos cargados"), ...errores },
  }),
  async (c) => c.json({ importados: await datos.importarContratos(c.env, c.req.valid("json").contratos) }, 200),
);
app.openapi(
  createRoute({
    method: "get", path: "/api/v1/contratos/{id}", tags: ["Contratos"], summary: "Ficha con evidencias, indicadores, cuotas, análisis y decisiones",
    request: { params, query: corridaQuery },
    responses: {
      200: json(z.object({
        corrida: E.Corrida,
        corrida_cuotas: E.Corrida.nullable().describe("Última corrida de cuotas publicada, si existe"),
        contrato: E.ContratoConRiesgo.extend({ evidencias: z.array(E.Evidencia), indicadores: E.Indicadores.nullable() }).openapi("FichaContrato"),
        cuotas: z.array(E.CuotaFicha),
        analisis: E.Analisis.nullable(), decisiones: z.array(E.Decision),
      }), "Ficha"),
      ...errores,
    },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const corrida = await datos.corridaPublicada(c.env.DB, c.req.valid("query").corrida);
    const [f, analisis, decisiones, { corrida_cuotas, cuotas }] = await Promise.all([
      datos.ficha(c.env.DB, corrida.id, id),
      datos.ultimoAnalisis(c.env.DB, corrida.id, id, corrida.reglas_version),
      historial(c.env.DB, id),
      datos.cuotasDeContrato(c.env.DB, id),
    ]);
    const contrato = {
      ...aSalida(f),
      evidencias: JSON.parse(f.evidencias) as z.infer<typeof E.Evidencia>[],
      indicadores: f.indicadores ? (JSON.parse(f.indicadores) as E.Indicadores) : null,
    };
    return c.json({ corrida, corrida_cuotas, contrato, cuotas, analisis, decisiones }, 200);
  },
);
app.openapi(
  createRoute({
    method: "get", path: "/api/v1/contratos/{id}/senal", tags: ["Contratos"], summary: "Cobertura de señal (simulada)",
    request: { params },
    responses: { 200: json(z.object({ origen: z.literal("mock"), dias_observados: z.int(), dias: z.array(z.enum(["trabajo", "no_trabajo", "desconocido"])) }), "Señal simulada"), ...errores },
  }),
  async (c) => {
    if (opcion("GPS_MODO", c.env.GPS_MODO, ["mock", "apagado"] as const) === "apagado") throw new ErrorApp(501, "gps_apagado", "La señal simulada está apagada");
    const corrida = await datos.corridaPublicada(c.env.DB);
    const f = await datos.ficha(c.env.DB, corrida.id, c.req.valid("param").id);
    const conSenal = Math.min(14, f.dias_con_senal ?? 0);
    const dias = Array.from({ length: 14 }, (_, i) => (i >= conSenal ? "desconocido" : i % 7 === 6 ? "no_trabajo" : "trabajo") as "desconocido" | "no_trabajo" | "trabajo");
    return c.json({ origen: "mock" as const, dias_observados: 14, dias }, 200);
  },
);

// ---------- Cuotas ----------
app.openapi(
  createRoute({
    method: "get", path: "/api/v1/cuotas", tags: ["Cuotas"], summary: "Lista priorizada de la última corrida de cuotas publicada",
    request: {
      query: corridaQuery.extend({
        solo_alertas: z.enum(["true", "false"]).default("false"),
        motivo: E.Motivo.optional(),
        id_contrato: E.IdContrato.optional(),
        desde: z.coerce.number().int().min(0).default(0).describe("Última posición recibida"),
        limite: z.coerce.number().int().min(1).max(100).default(50),
      }),
    },
    responses: { 200: json(z.object({ corrida: E.Corrida, cuotas: z.array(E.CuotaConRiesgo), siguiente: z.int().nullable() }), "Lista"), ...errores },
  }),
  async (c) => {
    const q = c.req.valid("query");
    const corrida = await datos.corridaPublicada(c.env.DB, q.corrida, "cuota");
    const { filas, siguiente } = await datos.listarCuotas(c.env.DB, corrida.id, { ...q, solo_alertas: q.solo_alertas === "true" });
    return c.json({ corrida, cuotas: filas.map((f) => ({ ...f, en_alerta: f.en_alerta === 1 })), siguiente }, 200);
  },
);
app.openapi(
  createRoute({
    method: "post", path: "/api/v1/cuotas/importar", tags: ["Cuotas"], summary: "Carga o actualiza cuotas",
    description: "Si algún contrato no existe, o un (id_contrato, n_cuota) se repite o choca con otra cuota guardada, responde 422 y no importa nada.",
    request: cuerpo(z.strictObject({ cuotas: z.array(E.Cuota).min(1).max(1000) })),
    responses: { 200: json(z.object({ importadas: z.int() }), "Cuotas cargadas"), ...errores },
  }),
  async (c) => c.json({ importadas: await datos.importarCuotas(c.env, c.req.valid("json").cuotas) }, 200),
);

// ---------- Agente y decisiones ----------
app.openapi(
  createRoute({
    method: "post", path: "/api/v1/contratos/{id}/analisis", tags: ["Agente"], summary: "Propone una gestión para revisión humana",
    description: "Reutiliza el análisis vigente si existe. Prueba los proveedores de IA en el orden de la cadena; si todos fallan, origen=plantilla y aviso indica la causa.",
    request: { params }, responses: { 200: json(E.Analisis, "Propuesta"), ...errores },
  }),
  async (c) => c.json(await datos.analizar(c.env, c.req.valid("param").id, () => limitar(c.env.LIMITE_COSTOSO, "analisis")), 200),
);
app.openapi(
  createRoute({
    method: "post", path: "/api/v1/contratos/{id}/decisiones", tags: ["Agente"], summary: "Registra la decisión de una persona (no envía nada)",
    request: { params, ...cuerpo(E.EntradaDecision) }, responses: { 201: json(E.Decision, "Decisión registrada"), ...errores },
  }),
  async (c) => c.json(await registrar(c.env.DB, c.req.valid("param").id, c.req.valid("json"), c.get("usuario")), 201),
);

// ---------- Reglas ----------
const ReglasSalida = z.object({ version: z.int(), reglas: E.Reglas, nota: z.string(), creada_en: z.string() });
app.openapi(
  createRoute({ method: "get", path: "/api/v1/reglas", tags: ["Reglas"], responses: { 200: json(ReglasSalida, "Reglas vigentes"), ...errores } }),
  async (c) => c.json(await datos.reglasVigentes(c.env.DB), 200),
);
app.openapi(
  createRoute({
    method: "put", path: "/api/v1/reglas", tags: ["Reglas"], summary: "Publica una versión nueva de las reglas",
    description: "Después hay que crear una corrida: las anteriores quedan con desactualizada=true.",
    request: cuerpo(z.strictObject({ version_esperada: z.int(), nota: z.string().trim().min(3).max(300), reglas: E.Reglas })),
    responses: { 200: json(ReglasSalida, "Reglas guardadas"), ...errores },
  }),
  async (c) => {
    const { version_esperada, nota, reglas } = c.req.valid("json");
    return c.json(await datos.cambiarReglas(c.env.DB, version_esperada, reglas, nota, c.get("usuario")), 200);
  },
);

// ---------- Exportación ----------
app.openapi(
  createRoute({
    method: "get", path: "/api/v1/export.csv", tags: ["Corridas"], summary: "Predicciones en CSV",
    description: "Rechaza corridas simuladas salvo con permitir_mock=true, para no entregarlas por error. Con nivel=cuota usa la última corrida de cuotas y sus columnas son id_contrato,n_cuota,fecha_vencimiento,probabilidad.",
    request: { query: corridaQuery.extend({ nivel: E.Nivel.default("contrato"), permitir_mock: z.enum(["true", "false"]).default("false") }) },
    responses: { 200: { description: "CSV", content: { "text/csv": { schema: z.string() } } }, ...errores },
  }),
  async (c) => {
    const q = c.req.valid("query");
    const corrida = await datos.corridaPublicada(c.env.DB, q.corrida, q.nivel);
    if (corrida.origen === "mock" && q.permitir_mock !== "true") throw new ErrorApp(409, "predicciones_simuladas", "Esta corrida es del modelo falso; no sirve para la entrega");
    // Las cuotas refinanciadas conservan su predicción y salen en el archivo. El de cuotas lleva la fecha de vencimiento en vez de la de corte.
    let encabezado: string;
    let filas: string[];
    if (q.nivel === "cuota") {
      const { results } = await c.env.DB.prepare(
        "SELECT q.id_contrato, q.n_cuota, q.fecha_vencimiento, p.probabilidad FROM predicciones_cuota p JOIN cuotas q ON q.id_cuota = p.id_cuota WHERE p.corrida_id = ?1 ORDER BY q.id_contrato, q.n_cuota",
      )
        .bind(corrida.id)
        .all<{ id_contrato: string; n_cuota: number; fecha_vencimiento: string; probabilidad: number }>();
      encabezado = "id_contrato,n_cuota,fecha_vencimiento,probabilidad";
      filas = results.map((f) => `${f.id_contrato},${f.n_cuota},${f.fecha_vencimiento},${f.probabilidad.toFixed(6)}`);
    } else {
      const { results } = await c.env.DB.prepare("SELECT id_contrato AS id, probabilidad FROM predicciones WHERE corrida_id = ?1 ORDER BY id_contrato").bind(corrida.id).all<{ id: string; probabilidad: number }>();
      encabezado = "id_contrato,fecha_corte,probabilidad";
      filas = results.map((f) => `${f.id},${corrida.fecha_corte},${f.probabilidad.toFixed(6)}`);
    }
    return c.text([encabezado, ...filas].join("\n") + "\n", 200, {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="predicciones_${q.nivel}_${corrida.fecha_corte}_${corrida.origen}.csv"`,
    });
  },
);

app.doc31("/api/openapi.json", { openapi: "3.1.0", info: { title: "Cobranza preventiva: API", version: "0.6.0" } });

export default app satisfies ExportedHandler<Entorno>;
