import { ACCIONES_SIN_MENSAJE, type Motivo, type PrediccionModelo, type PropuestaAgente, type Reglas } from "../esquemas";
import { accionesPermitidas, type ContextoAcciones } from "./motivos";

/** Predicción ya resuelta: el motivo siempre está definido. */
export type Prediccion = Pick<PrediccionModelo, "probabilidad" | "confianza" | "dias_con_senal" | "evidencias"> & { motivo: Motivo };

const normalizar = (t: string) => t.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** Revisa solo el texto; también se aplica a lo que edita una persona. */
export function revisarMensaje(accion: string, mensaje: string, reglas: Reglas): string[] {
  const errores: string[] = [];
  const sinMensaje = ACCIONES_SIN_MENSAJE.includes(accion);
  if (sinMensaje && mensaje.trim()) errores.push(`La acción ${accion} es interna: el mensaje debe ir vacío`);
  if (!sinMensaje && !mensaje.trim()) errores.push(`La acción ${accion} necesita un mensaje`);
  if (mensaje.length > reglas.max_caracteres_mensaje) errores.push(`El mensaje supera ${reglas.max_caracteres_mensaje} caracteres`);
  const plano = normalizar(mensaje);
  for (const t of reglas.textos_prohibidos) if (plano.includes(normalizar(t))) errores.push(`Texto no permitido: ${t}`);
  if (/https?:|www\./i.test(mensaje)) errores.push("El mensaje no puede incluir enlaces");
  return errores;
}

/** El agente solo puede apartarse del motivo del modelo para pedir una revisión por falta de señal. */
export function motivosPermitidos(p: Prediccion): string[] {
  return p.confianza === "baja" ? [p.motivo, "sin_senal"] : [p.motivo];
}

/** Devuelve la lista de problemas; vacía significa que la propuesta puede mostrarse a una persona. */
export function verificar(x: PropuestaAgente, p: Prediccion, reglas: Reglas, ctx: ContextoAcciones): string[] {
  const errores = revisarMensaje(x.accion, x.mensaje, reglas);
  if (!motivosPermitidos(p).includes(x.motivo)) errores.push(`Motivo no permitido: ${x.motivo}`);
  if (!accionesPermitidas(x.motivo, ctx, reglas).includes(x.accion)) errores.push(`Acción no permitida para ${x.motivo}: ${x.accion}`);
  const senales = new Set(p.evidencias.map((e) => e.senal));
  for (const s of x.evidencias_usadas) if (!senales.has(s)) errores.push(`Evidencia inexistente: ${s}`);
  const respaldados = new Set<number>();
  for (const e of p.evidencias) {
    if (!x.evidencias_usadas.includes(e.senal)) continue;
    respaldados.add(e.valor);
    if (e.habitual != null) respaldados.add(e.habitual);
  }
  for (const n of x.mensaje.match(/\d+(?:[.,]\d+)*/g) ?? []) {
    if (!respaldados.has(Number(n.replace(",", ".")))) errores.push(`Cifra sin respaldo: ${n}`);
  }
  return errores;
}
