import { ACCIONES_SIN_MENSAJE, type Accion, type Indicadores, type Motivo, type Reglas } from "../esquemas";

export type HistorialPagos = "bueno" | "malo" | "desconocido";

export interface ContextoAcciones {
  en_alerta: boolean;
  dias_atraso: number;
  historial: HistorialPagos;
  recordatorios_previos: number;
  averia_consultada: boolean;
  ultimo_contacto: string | null;
  ahora: string;
}

const DIA_MS = 86_400_000;
export const esContacto = (accion: string) => !ACCIONES_SIN_MENSAJE.includes(accion);

/** Si el estado del contrato es de la fecha de vencimiento en adelante, su atraso podría ser posterior a la cuota: no se usa. */
export const atrasoParaCuota = (fechaEstado: string, fechaVencimiento: string, diasAtraso: number) => (fechaEstado >= fechaVencimiento ? 0 : diasAtraso);

/** Con pocos pagos evaluados (o sin dato) el historial es desconocido: no cuenta como bueno ni como malo. */
export function historialPagos(i: Indicadores | null | undefined, reglas: Reglas): HistorialPagos {
  const a = i?.pagos_a_tiempo ?? null;
  const n = i?.pagos_evaluados ?? null;
  if (a === null || n === null || n < reglas.limites.pagos_minimos_historial) return "desconocido";
  return a / n >= reglas.limites.puntualidad_buena ? "bueno" : "malo";
}

/** Sin señal confiable no se puede hablar de inactividad. */
function senalConfiable(i: Indicadores | null | undefined, diasConSenal: number | null, reglas: Reglas): boolean {
  const observados = i?.dias_observados ?? null;
  return diasConSenal !== null && observados !== null && diasConSenal / observados >= reglas.limites.cobertura_senal_minima;
}

/** Aplica las reglas en orden; un indicador null nunca dispara su regla. */
export function clasificar(i: Indicadores | null | undefined, diasConSenal: number | null, diasAtraso: number, reglas: Reglas): Motivo {
  const l = reglas.limites;
  if (diasAtraso >= l.atraso_grande_dias) return "atraso_grande";
  if (!senalConfiable(i, diasConSenal, reglas)) return "sin_senal";
  if (i!.dias_sin_movimiento !== null && i!.dias_sin_movimiento >= l.dias_sin_movimiento) return "unidad_detenida";
  if (i!.uso_relativo !== null && i!.uso_relativo < l.uso_relativo_minimo) return "menos_trabajo";
  if (i!.variacion_dias_pago !== null && i!.variacion_dias_pago >= l.variacion_dias_pago_maxima) return "pagos_irregulares";
  if (diasAtraso >= 1 || historialPagos(i, reglas) === "malo") return "trabaja_pero_se_atrasa";
  return "sin_alerta";
}

/** Filtra las acciones del motivo según el momento del caso. El orden de la lista indica preferencia. */
export function accionesPermitidas(motivo: Motivo, ctx: ContextoAcciones, reglas: Reglas): Accion[] {
  const l = reglas.limites;
  const hayCausa = ctx.en_alerta || ctx.dias_atraso > 0;
  const desdeContacto = ctx.ultimo_contacto === null ? Infinity : (Date.parse(ctx.ahora) - Date.parse(ctx.ultimo_contacto)) / DIA_MS;
  const insiste = ctx.dias_atraso === 0 && l.dias_entre_mensajes > 0 && desdeContacto < l.dias_entre_mensajes;
  let porInsistencia = false;
  const solo =
    // Protocolo de cobranza: con falla de señal, el buen pagador solo recibe revisión técnica; los demás, recordatorio o gestor según el atraso.
    motivo !== "sin_senal" ? null : ctx.historial === "bueno" ? "revision_tecnica" : ctx.dias_atraso <= l.atraso_poco_dias ? "recordatorio" : "asignar_gestor";

  const lista = reglas.acciones_por_motivo[motivo].filter((a) => {
    if (solo && a !== solo) return false;
    if (esContacto(a)) {
      if (!hayCausa) return false;
      if (insiste) {
        porInsistencia = true;
        return false;
      }
    }
    switch (a) {
      case "recordatorio":
        return ctx.recordatorios_previos < l.recordatorios_antes_de_cambio_fecha;
      case "proponer_cambio_fecha":
        return motivo !== "trabaja_pero_se_atrasa" || ctx.recordatorios_previos >= l.recordatorios_antes_de_cambio_fecha;
      case "evaluar_pausa":
        return ctx.averia_consultada;
      case "consultar_averia":
        return !ctx.averia_consultada;
      case "asignar_gestor":
        return ctx.dias_atraso > 0;
      default:
        return true;
    }
  });
  if (lista.length) return lista;
  return !hayCausa || porInsistencia ? ["no_contactar"] : ["revision_humana"];
}
