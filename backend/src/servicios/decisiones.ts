import type { z } from "@hono/zod-openapi";
import { ErrorApp } from "../entorno";
import { requiereAutorizacion, type Decision, type EntradaDecision } from "../esquemas";
import { contextoAccion, corridaParaGestion, ficha, reglasVigentes, ultimoAnalisis } from "./datos";
import { accionesPermitidas } from "./motivos";
import { revisarMensaje } from "./verificador";

type Fila = z.infer<typeof Decision>;
type FilaBase = Omit<Fila, "requiere_autorizacion">;
const conAutorizacion = (f: FilaBase): Fila => ({ ...f, requiere_autorizacion: requiereAutorizacion(f.accion) });

/** Registra lo que decidió una persona. No envía mensajes ni ejecuta la gestión. */
export async function registrar(db: D1Database, id: string, e: z.infer<typeof EntradaDecision>, usuario: string): Promise<Fila> {
  const corrida = await corridaParaGestion(db);
  const { version, reglas } = await reglasVigentes(db);
  const a = await ultimoAnalisis(db, corrida.id, id, version);
  if (!a || a.id !== e.analisis_id) throw new ErrorApp(409, "analisis_no_vigente", "El análisis ya no es el vigente; vuelve a abrir la ficha");
  let accion: string | null = null;
  let mensaje: string | null = null;
  if (e.tipo !== "descartar") {
    // Lo gestionado desde que se propuso puede haber cambiado lo que corresponde hacer.
    const permitidas = accionesPermitidas(a.motivo, await contextoAccion(db, await ficha(db, corrida.id, id), reglas), reglas);
    if (e.tipo === "aprobar") {
      if (!permitidas.includes(a.accion)) throw new ErrorApp(409, "accion_ya_no_permitida", "La acción ya no corresponde; vuelve a abrir la ficha para un análisis nuevo");
      ({ accion, mensaje } = a);
    } else {
      const errores = revisarMensaje(e.accion, e.mensaje, reglas);
      if (!permitidas.includes(e.accion)) errores.push(`Acción no permitida para ${a.motivo}: ${e.accion}`);
      if (errores.length) throw new ErrorApp(422, "edicion_no_permitida", "La edición no cumple las reglas vigentes", errores);
      accion = e.accion;
      mensaje = e.mensaje;
    }
    if (accion === "evaluar_pausa" && (e.comentario ?? "").trim().length < 3) {
      throw new ErrorApp(422, "comentario_requerido", "Evaluar una pausa exige un comentario con la confirmación de la persona");
    }
  }
  const fila: FilaBase = {
    id: crypto.randomUUID(),
    analisis_id: a.id,
    id_contrato: id,
    tipo: e.tipo,
    accion,
    mensaje,
    comentario: e.comentario ?? null,
    usuario,
    creada_en: new Date().toISOString(),
  };
  await db
    .prepare("INSERT INTO decisiones (id, analisis_id, id_contrato, tipo, accion, mensaje, comentario, usuario, creada_en) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)")
    .bind(fila.id, fila.analisis_id, fila.id_contrato, fila.tipo, fila.accion, fila.mensaje, fila.comentario, fila.usuario, fila.creada_en)
    .run();
  return conAutorizacion(fila);
}

export async function historial(db: D1Database, id: string): Promise<Fila[]> {
  const { results } = await db.prepare("SELECT * FROM decisiones WHERE id_contrato = ?1 ORDER BY creada_en DESC, rowid DESC LIMIT 50").bind(id).all<FilaBase>();
  return results.map(conAutorizacion);
}
