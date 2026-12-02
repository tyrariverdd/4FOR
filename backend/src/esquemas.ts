import { z } from "@hono/zod-openapi";

export const MOTIVOS = ["menos_trabajo", "unidad_detenida", "trabaja_pero_se_atrasa", "sin_senal", "pagos_irregulares", "atraso_recurrente", "atraso_grande", "sin_alerta", "riesgo_por_revisar"] as const;
/** El modelo no puede enviar riesgo_por_revisar: lo asigna el backend a una alerta sin motivo. */
export const MOTIVOS_MODELO = ["menos_trabajo", "unidad_detenida", "trabaja_pero_se_atrasa", "sin_senal", "pagos_irregulares", "atraso_recurrente", "atraso_grande", "sin_alerta"] as const;
export const ACCIONES = [
  "mensaje_apoyo", "recordatorio", "proponer_cambio_fecha", "evaluar_pago_fraccionado", "consultar_averia", "evaluar_pausa",
  "facilitar_canal_pago", "revision_tecnica", "revision_humana", "asignar_gestor", "no_contactar",
] as const;
/** Gestiones internas: no llevan mensaje para la persona titular. */
export const ACCIONES_SIN_MENSAJE: readonly string[] = ["evaluar_pausa", "revision_tecnica", "revision_humana", "asignar_gestor", "no_contactar"];
/** Opciones que la empresa debe autorizar antes de ofrecerse. */
export const ACCIONES_CON_AUTORIZACION: readonly string[] = ["proponer_cambio_fecha", "evaluar_pago_fraccionado", "evaluar_pausa"];
export const requiereAutorizacion = (accion: string | null) => accion !== null && ACCIONES_CON_AUTORIZACION.includes(accion);
export const NIVELES = ["contrato", "cuota"] as const;
export const ESTADOS_CUOTA = ["pendiente", "pagada", "refinanciada"] as const;

export const Motivo = z.enum(MOTIVOS);
export const MotivoModelo = z.enum(MOTIVOS_MODELO);
export const Accion = z.enum(ACCIONES);
export const Nivel = z.enum(NIVELES);
export const Confianza = z.enum(["alta", "media", "baja"]);
export const Producto = z.enum(["A", "B", "C"]);
export const Fecha = z.iso.date();
export const IdContrato = z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/);
export const IdCuota = IdContrato;

// ---------- Contrato con la API del modelo ----------
export const PeticionModelo = z.object({
  fecha_corte: Fecha,
  umbral_dias: z.int(),
  ventana_dias: z.int(),
  contratos: z.array(IdContrato).min(1).max(100),
});
export const CuotaPedida = z.strictObject({ id_cuota: IdCuota, id_contrato: IdContrato, fecha_vencimiento: Fecha });
export const PeticionCuotas = z.object({
  fecha_corte: Fecha,
  umbral_dias: z.int(),
  cuotas: z.array(CuotaPedida).min(1).max(100),
});
export const Evidencia = z.strictObject({
  senal: z.string().regex(/^[a-z0-9_]{1,60}$/),
  valor: z.number(),
  habitual: z.number().nullable().optional(),
  unidad: z.string().max(20).optional(),
});
/** Cada campo es obligatorio, pero admite null cuando el modelo no lo puede calcular. */
export const Indicadores = z.strictObject({
  dias_observados: z.int().min(1).nullable(),
  dias_sin_movimiento: z.int().min(0).nullable(),
  uso_relativo: z.number().min(0).nullable().describe("1 equivale a su uso habitual"),
  pagos_a_tiempo: z.int().min(0).nullable(),
  pagos_evaluados: z.int().min(0).nullable(),
  variacion_dias_pago: z.number().min(0).nullable().describe("Cuánto varía el día en que paga"),
});
const coherente = (p: { dias_con_senal: number | null; indicadores?: z.infer<typeof Indicadores> }, ctx: z.core.$RefinementCtx) => {
  const i = p.indicadores;
  if (!i) return;
  if (i.pagos_a_tiempo !== null && i.pagos_evaluados !== null && i.pagos_a_tiempo > i.pagos_evaluados) {
    ctx.addIssue({ code: "custom", path: ["indicadores", "pagos_a_tiempo"], message: "pagos_a_tiempo no puede superar a pagos_evaluados" });
  }
  if (i.dias_observados !== null && p.dias_con_senal !== null && p.dias_con_senal > i.dias_observados) {
    ctx.addIssue({ code: "custom", path: ["dias_con_senal"], message: "dias_con_senal no puede superar a dias_observados" });
  }
};
const baseprediccion = {
  probabilidad: z.number().min(0).max(1),
  confianza: Confianza,
  dias_con_senal: z.int().min(0).max(366).nullable(),
  motivo: MotivoModelo.optional(),
  evidencias: z.array(Evidencia).max(10),
  indicadores: Indicadores.optional(),
};
export const PrediccionModelo = z.strictObject({ id_contrato: IdContrato, ...baseprediccion }).superRefine(coherente);
export const PrediccionCuota = z.strictObject({ id_cuota: IdCuota, id_contrato: IdContrato, ...baseprediccion, datos_hasta: Fecha }).superRefine(coherente);
const cabecera = {
  modelo_id: z.string().min(1).max(60),
  version: z.string().min(1).max(40),
  fecha_corte: Fecha,
  umbral_dias: z.int(),
};
export const RespuestaModelo = z
  .strictObject({
    ...cabecera,
    ventana_dias: z.int(),
    datos_hasta: Fecha.optional(),
    predicciones: z.array(PrediccionModelo).max(1000),
  })
  .openapi("RespuestaModelo");
export const RespuestaModeloCuotas = z
  .strictObject({ ...cabecera, predicciones: z.array(PrediccionCuota).max(1000) })
  .openapi("RespuestaModeloCuotas");

// ---------- Reglas ----------
export const Limites = z
  .strictObject({
    atraso_poco_dias: z.int().min(1).max(365),
    atraso_grande_dias: z.int().min(2).max(365),
    cobertura_senal_minima: z.number().min(0).max(1),
    dias_sin_movimiento: z.int().min(1).max(60),
    uso_relativo_minimo: z.number().min(0).max(5),
    puntualidad_buena: z.number().min(0).max(1),
    pagos_minimos_historial: z.int().min(1).max(60),
    variacion_dias_pago_maxima: z.number().min(0).max(60).describe("Desde este valor, los pagos se consideran irregulares"),
    recordatorios_antes_de_cambio_fecha: z.int().min(0).max(10),
    dias_entre_mensajes: z.int().min(0).max(90).describe("0 desactiva la espera entre mensajes"),
  })
  .refine((l) => l.atraso_poco_dias < l.atraso_grande_dias, { path: ["atraso_poco_dias"], message: "atraso_poco_dias debe ser menor que atraso_grande_dias" });
export const Reglas = z
  .strictObject({
    umbral_dias: z.int().min(1).max(60),
    ventana_dias: z.int().min(1).max(60),
    porcentaje_alerta: z.number().gt(0).max(100),
    base_alerta: z.enum(["todos", "elegibles"]).describe("elegibles excluye a los contratos que ya alcanzaron el umbral"),
    productos_excluidos: z.array(Producto),
    max_caracteres_mensaje: z.int().min(40).max(1000),
    limites: Limites,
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
export const PROVEEDORES = ["gemini", "groq", "deepseek", "openrouter"] as const;
export const RESULTADOS_INTENTO = ["ok", "sin_clave", "tiempo_agotado", "limite_alcanzado", "error", "respuesta_invalida", "rechazada_por_verificador", "ubicacion_no_soportada"] as const;
/** Quién puede responder un análisis: el agente del equipo (carpeta agente/) o un proveedor de la cadena de respaldo. */
export const ORIGENES_IA = ["equipo", ...PROVEEDORES] as const;
export const IntentoAgente = z.strictObject({ proveedor: z.enum(ORIGENES_IA), resultado: z.enum(RESULTADOS_INTENTO) });
export const Analisis = PropuestaAgente.extend({
  id: z.string(),
  id_contrato: z.string(),
  corrida_id: z.string(),
  reglas_version: z.int(),
  requiere_revision: z.literal(true),
  requiere_autorizacion: z.boolean().describe("true si la empresa debe autorizar la opción antes de ofrecerla"),
  complementaria: z.literal("revision_tecnica").nullable().describe("Gestión adicional cuando el motivo es sin_senal y la acción es otra"),
  origen: z.enum(["mock", "api", "plantilla"]),
  aviso: z.string().nullable(),
  proveedor: z.enum(ORIGENES_IA).nullable().describe("Quién respondió: «equipo» (agente principal) o un proveedor del respaldo; null con el agente simulado o la plantilla"),
  intentos: z.array(IntentoAgente).describe("Proveedores probados, en orden, con su resultado"),
  creado_en: z.string(),
}).openapi("Analisis");

// ---------- API pública ----------
export const Contrato = z.strictObject({
  id_contrato: IdContrato,
  producto: Producto.nullable().describe("null si el pipeline no lo trae; un producto null nunca está excluido"),
  modelo_rastreador: z.string().min(1).max(60).nullable(),
  fecha_estado: Fecha,
  dias_atraso: z.int().min(0),
});
export const Cuota = z.strictObject({
  id_cuota: IdCuota,
  id_contrato: IdContrato,
  n_cuota: z.int().min(1).describe("Número de la cuota dentro del contrato; no se repite en un mismo contrato"),
  fecha_vencimiento: Fecha,
  estado: z.enum(ESTADOS_CUOTA),
});

// ---------- Servicio del modelo: estado y catálogo ----------
export const MOTIVOS_NIVEL_NO_DISPONIBLE = ["fuga_temporal", "entrada_invalida", "no_configurado"] as const;
const NivelServicio = z.union([
  z.strictObject({ disponible: z.literal(true), fecha_corte: Fecha, total: z.int().min(0) }),
  z.strictObject({ disponible: z.literal(false), motivo: z.enum(MOTIVOS_NIVEL_NO_DISPONIBLE) }),
]);
export const NivelesModelo = z.strictObject({ contrato: NivelServicio, cuota: NivelServicio }).openapi("NivelesModelo");
export const EstadoModelo = z.strictObject({ estado: z.literal("ok"), modelo_id: z.string().min(1).max(60), version: z.string().min(1).max(40), niveles: NivelesModelo });
export const CatalogoContratos = z.strictObject({ contratos: z.array(Contrato).max(1000) });
export const CatalogoCuotas = z.strictObject({ cuotas: z.array(Cuota).max(1000) });

export const Corrida = z
  .object({
    id: z.string(),
    nivel: Nivel,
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
// ---------- Integración con el servicio del modelo ----------
export const Integracion = z
  .object({
    modo: z.enum(["mock", "api"]),
    conectado: z.boolean(),
    modelo: z.object({ modelo_id: z.string(), version: z.string(), niveles: NivelesModelo }).nullable(),
    error: z.string().nullable().describe("Código de la falla; null si está conectado"),
  })
  .openapi("Integracion");
const Sincronizados = z.object({
  contratos: z.int(),
  cuotas: z.int(),
  desactivados: z.object({ contratos: z.int(), cuotas: z.int() }),
});
export const ResultadoCorrida = z.object({
  nivel: Nivel,
  estado: z.enum(["publicada", "fallida", "no_disponible"]),
  corrida: Corrida.nullable(),
  error: z.string().nullable(),
});
export const Actualizacion = z.object({ sincronizados: Sincronizados, corridas: z.array(ResultadoCorrida) }).openapi("Actualizacion");
const MotivoOrigen = z.enum(["reglas", "modelo"]);
export const ContratoConRiesgo = Contrato.extend({
  posicion: z.int(),
  en_alerta: z.boolean(),
  probabilidad: z.number(),
  confianza: Confianza,
  dias_con_senal: z.int().nullable(),
  motivo: Motivo,
  motivo_origen: MotivoOrigen,
  ultima_decision: z.enum(["aprobar", "editar", "descartar"]).nullable(),
}).openapi("ContratoConRiesgo");
export const CuotaConRiesgo = Cuota.extend({
  posicion: z.int(),
  en_alerta: z.boolean(),
  probabilidad: z.number(),
  confianza: Confianza,
  dias_con_senal: z.int().nullable(),
  motivo: Motivo,
  motivo_origen: MotivoOrigen,
  datos_hasta: Fecha,
}).openapi("CuotaConRiesgo");
export const PrediccionCuotaFicha = z
  .object({
    posicion: z.int(),
    en_alerta: z.boolean(),
    probabilidad: z.number(),
    confianza: Confianza,
    dias_con_senal: z.int().nullable(),
    motivo: Motivo,
    motivo_origen: MotivoOrigen,
    datos_hasta: Fecha,
    indicadores: Indicadores.nullable(),
    evidencias: z.array(Evidencia),
  })
  .openapi("PrediccionCuota");
export const CuotaFicha = Cuota.omit({ id_contrato: true }).extend({ prediccion: PrediccionCuotaFicha.nullable() }).openapi("CuotaFicha");
export const EntradaDecision = z
  .discriminatedUnion("tipo", [
    z.strictObject({ analisis_id: z.string(), tipo: z.literal("aprobar"), comentario: z.string().max(500).optional() }),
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
    requiere_autorizacion: z.boolean(),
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
export type Limites = z.infer<typeof Limites>;
export type Indicadores = z.infer<typeof Indicadores>;
export type Motivo = z.infer<typeof Motivo>;
export type Accion = z.infer<typeof Accion>;
export type Nivel = z.infer<typeof Nivel>;
export type RespuestaModelo = z.infer<typeof RespuestaModelo>;
export type RespuestaModeloCuotas = z.infer<typeof RespuestaModeloCuotas>;
export type PeticionModelo = z.infer<typeof PeticionModelo>;
export type PeticionCuotas = z.infer<typeof PeticionCuotas>;
export type PrediccionModelo = z.infer<typeof PrediccionModelo>;
export type PrediccionCuota = z.infer<typeof PrediccionCuota>;
export type PropuestaAgente = z.infer<typeof PropuestaAgente>;
export type Proveedor = (typeof PROVEEDORES)[number];
export type OrigenIa = (typeof ORIGENES_IA)[number];
export type IntentoAgente = z.infer<typeof IntentoAgente>;
export type Contrato = z.infer<typeof Contrato>;
export type Cuota = z.infer<typeof Cuota>;
export type Corrida = z.infer<typeof Corrida>;
export type Analisis = z.infer<typeof Analisis>;
export type EstadoModelo = z.infer<typeof EstadoModelo>;
export type Integracion = z.infer<typeof Integracion>;
export type Actualizacion = z.infer<typeof Actualizacion>;
export type ResultadoCorrida = z.infer<typeof ResultadoCorrida>;
