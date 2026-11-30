import { z } from "@hono/zod-openapi";

export const MOTIVOS = ["menos_trabajo", "unidad_detenida", "trabaja_pero_se_atrasa", "sin_senal", "atraso_recurrente", "sin_alerta"] as const;
export const ACCIONES = ["mensaje_apoyo", "conversar_fecha", "consultar_averia", "facilitar_canal_pago", "revision_tecnica", "asignar_gestor", "no_contactar"] as const;
/** Gestiones internas: no llevan mensaje para la persona titular. */
export const ACCIONES_SIN_MENSAJE: readonly string[] = ["revision_tecnica", "asignar_gestor", "no_contactar"];

export const Motivo = z.enum(MOTIVOS);
export const Accion = z.enum(ACCIONES);
export const Confianza = z.enum(["alta", "media", "baja"]);
export const Producto = z.enum(["A", "B", "C"]);
export const Fecha = z.iso.date();
export const IdContrato = z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/);

// ---------- Contrato con la API del modelo ----------
export const PeticionModelo = z.object({
  fecha_corte: Fecha,
  umbral_dias: z.int(),
  ventana_dias: z.int(),
  contratos: z.array(IdContrato).min(1).max(100),
});
export const Evidencia = z.strictObject({
  senal: z.string().regex(/^[a-z0-9_]{1,60}$/),
  valor: z.number(),
  habitual: z.number().nullable().optional(),
  unidad: z.string().max(20).optional(),
});
export const PrediccionModelo = z.strictObject({
  id_contrato: IdContrato,
  probabilidad: z.number().min(0).max(1),
  confianza: Confianza,
  dias_con_senal: z.int().min(0).max(366).nullable(),
  motivo: Motivo,
  evidencias: z.array(Evidencia).max(10),
});
export const RespuestaModelo = z
  .strictObject({
    modelo_id: z.string().min(1).max(60),
    version: z.string().min(1).max(40),
    fecha_corte: Fecha,
    umbral_dias: z.int(),
    ventana_dias: z.int(),
    predicciones: z.array(PrediccionModelo).max(1000),
  })
  .openapi("RespuestaModelo");

// ---------- Reglas ----------
export const Reglas = z
  .strictObject({
    umbral_dias: z.int().min(1).max(60),
    ventana_dias: z.int().min(1).max(60),
    porcentaje_alerta: z.number().gt(0).max(100),
    base_alerta: z.enum(["todos", "elegibles"]).describe("elegibles excluye a los contratos que ya alcanzaron el umbral"),
    productos_excluidos: z.array(Producto),
    max_caracteres_mensaje: z.int().min(40).max(1000),
    acciones_por_motivo: z.record(Motivo, z.array(Accion).min(1)),
    textos_prohibidos: z.array(z.string().trim().min(2).max(60)).max(100),
  })
  .openapi("Reglas");

// ---------- Agente ----------
export const PropuestaAgente = z.strictObject({
  motivo: Motivo,
  accion: Accion,
  mensaje: z.string().max(1000),
  evidencias_usadas: z.array(z.string()).max(10),
});
export const Analisis = PropuestaAgente.extend({
  id: z.string(),
  id_contrato: z.string(),
  corrida_id: z.string(),
  reglas_version: z.int(),
  requiere_revision: z.literal(true),
  origen: z.enum(["mock", "api", "plantilla"]),
  aviso: z.string().nullable(),
  creado_en: z.string(),
}).openapi("Analisis");

// ---------- API pública ----------
export const Contrato = z.strictObject({
  id_contrato: IdContrato,
  producto: Producto,
  modelo_rastreador: z.string().min(1).max(60),
  fecha_estado: Fecha,
  dias_atraso: z.int().min(0),
});
export const Corrida = z
  .object({
    id: z.string(),
    fecha_corte: z.string(),
    reglas_version: z.int(),
    origen: z.enum(["mock", "api", "archivo"]),
    estado: z.enum(["procesando", "publicada", "fallida"]),
    modelo_id: z.string().nullable(),
    modelo_version: z.string().nullable(),
    total: z.int(),
    error: z.string().nullable(),
    creada_en: z.string(),
    publicada_en: z.string().nullable(),
    desactualizada: z.boolean().describe("true si las reglas cambiaron después de esta corrida"),
  })
  .openapi("Corrida");
export const ContratoConRiesgo = Contrato.extend({
  posicion: z.int(),
  en_alerta: z.boolean(),
  probabilidad: z.number(),
  confianza: Confianza,
  dias_con_senal: z.int().nullable(),
  motivo: Motivo,
  ultima_decision: z.enum(["aprobar", "editar", "descartar"]).nullable(),
}).openapi("ContratoConRiesgo");
export const EntradaDecision = z
  .discriminatedUnion("tipo", [
    z.strictObject({ analisis_id: z.string(), tipo: z.literal("aprobar") }),
    z.strictObject({
      analisis_id: z.string(),
      tipo: z.literal("editar"),
      accion: Accion,
      mensaje: z.string().max(1000),
      comentario: z.string().max(500).optional(),
    }),
    z.strictObject({ analisis_id: z.string(), tipo: z.literal("descartar"), comentario: z.string().trim().min(3).max(500) }),
  ])
  .openapi("EntradaDecision");
export const Decision = z
  .object({
    id: z.string(),
    analisis_id: z.string(),
    id_contrato: z.string(),
    tipo: z.string(),
    accion: z.string().nullable(),
    mensaje: z.string().nullable(),
    comentario: z.string().nullable(),
    usuario: z.string(),
    creada_en: z.string(),
  })
  .openapi("Decision");
export const ErrorSalida = z
  .object({
    error: z.object({ codigo: z.string(), mensaje: z.string(), detalle: z.unknown().optional() }),
    solicitud_id: z.string(),
  })
  .openapi("Error");

export type Reglas = z.infer<typeof Reglas>;
export type RespuestaModelo = z.infer<typeof RespuestaModelo>;
export type PeticionModelo = z.infer<typeof PeticionModelo>;
export type PrediccionModelo = z.infer<typeof PrediccionModelo>;
export type PropuestaAgente = z.infer<typeof PropuestaAgente>;
export type Contrato = z.infer<typeof Contrato>;
export type Corrida = z.infer<typeof Corrida>;
export type Analisis = z.infer<typeof Analisis>;
