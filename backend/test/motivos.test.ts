import { describe, expect, it } from "vitest";
import type { Indicadores, Reglas } from "../src/esquemas";
import { accionesPermitidas, atrasoParaCuota, clasificar, historialPagos, type ContextoAcciones } from "../src/servicios/motivos";

const REGLAS: Reglas = {
  umbral_dias: 7,
  ventana_dias: 14,
  porcentaje_alerta: 20,
  base_alerta: "todos",
  productos_excluidos: [],
  max_caracteres_mensaje: 320,
  limites: {
    atraso_poco_dias: 3,
    atraso_grande_dias: 7,
    cobertura_senal_minima: 0.5,
    dias_sin_movimiento: 3,
    uso_relativo_minimo: 0.8,
    puntualidad_buena: 0.75,
    pagos_minimos_historial: 4,
    variacion_dias_pago_maxima: 4,
    recordatorios_antes_de_cambio_fecha: 1,
    dias_entre_mensajes: 7,
  },
  acciones_por_motivo: {
    menos_trabajo: ["evaluar_pago_fraccionado", "mensaje_apoyo", "proponer_cambio_fecha"],
    unidad_detenida: ["evaluar_pausa", "consultar_averia"],
    trabaja_pero_se_atrasa: ["proponer_cambio_fecha", "recordatorio", "facilitar_canal_pago"],
    sin_senal: ["revision_tecnica", "recordatorio", "asignar_gestor"],
    pagos_irregulares: ["revision_humana"],
    atraso_recurrente: ["asignar_gestor", "revision_humana"],
    atraso_grande: ["asignar_gestor"],
    sin_alerta: ["no_contactar"],
    riesgo_por_revisar: ["revision_humana"],
  },
  textos_prohibidos: [],
};

// Indicadores sin nada llamativo: con señal completa y buen historial no dispara ninguna regla.
const tranquilo: Indicadores = { dias_observados: 14, dias_sin_movimiento: 0, uso_relativo: 1, pagos_a_tiempo: 5, pagos_evaluados: 5, variacion_dias_pago: 1 };
const con = (c: Partial<Indicadores>): Indicadores => ({ ...tranquilo, ...c });
const nulos: Indicadores = { dias_observados: 14, dias_sin_movimiento: null, uso_relativo: null, pagos_a_tiempo: null, pagos_evaluados: null, variacion_dias_pago: null };

describe("historial de pagos", () => {
  it("es bueno, malo o desconocido según los pagos evaluados", () => {
    expect(historialPagos(con({ pagos_a_tiempo: 3, pagos_evaluados: 4 }), REGLAS)).toBe("bueno");
    expect(historialPagos(con({ pagos_a_tiempo: 2, pagos_evaluados: 4 }), REGLAS)).toBe("malo");
    expect(historialPagos(con({ pagos_a_tiempo: 3, pagos_evaluados: 3 }), REGLAS)).toBe("desconocido");
    expect(historialPagos(con({ pagos_a_tiempo: null }), REGLAS)).toBe("desconocido");
    expect(historialPagos(null, REGLAS)).toBe("desconocido");
  });
});

describe("clasificar", () => {
  it("devuelve sin_alerta cuando nada se dispara", () => {
    expect(clasificar(tranquilo, 14, 0, REGLAS)).toBe("sin_alerta");
  });
  it("atraso_grande en el límite y por encima de todo lo demás", () => {
    expect(clasificar(tranquilo, 14, 6, REGLAS)).toBe("trabaja_pero_se_atrasa");
    expect(clasificar(tranquilo, 14, 7, REGLAS)).toBe("atraso_grande");
    expect(clasificar(null, null, 9, REGLAS)).toBe("atraso_grande");
    expect(clasificar(con({ dias_sin_movimiento: 9 }), 3, 8, REGLAS)).toBe("atraso_grande");
  });
  it("sin_senal por falta de datos o poca cobertura (el límite cuenta como confiable)", () => {
    expect(clasificar(tranquilo, null, 0, REGLAS)).toBe("sin_senal");
    expect(clasificar(con({ dias_observados: null }), 10, 0, REGLAS)).toBe("sin_senal");
    expect(clasificar(null, 10, 0, REGLAS)).toBe("sin_senal");
    expect(clasificar(tranquilo, 6, 0, REGLAS)).toBe("sin_senal");
    expect(clasificar(tranquilo, 7, 0, REGLAS)).toBe("sin_alerta");
  });
  it("sin señal no mira el uso ni el movimiento", () => {
    expect(clasificar(con({ dias_sin_movimiento: 10, uso_relativo: 0.1 }), 3, 0, REGLAS)).toBe("sin_senal");
    expect(clasificar(con({ dias_sin_movimiento: 10, uso_relativo: 0.1 }), null, 2, REGLAS)).toBe("sin_senal");
  });
  it("unidad_detenida desde el límite de días sin movimiento", () => {
    expect(clasificar(con({ dias_sin_movimiento: 2 }), 14, 0, REGLAS)).toBe("sin_alerta");
    expect(clasificar(con({ dias_sin_movimiento: 3 }), 14, 0, REGLAS)).toBe("unidad_detenida");
  });
  it("menos_trabajo por debajo del uso mínimo", () => {
    expect(clasificar(con({ uso_relativo: 0.8 }), 14, 0, REGLAS)).toBe("sin_alerta");
    expect(clasificar(con({ uso_relativo: 0.79 }), 14, 0, REGLAS)).toBe("menos_trabajo");
  });
  it("pagos_irregulares desde la variación máxima", () => {
    expect(clasificar(con({ variacion_dias_pago: 3.9 }), 14, 0, REGLAS)).toBe("sin_alerta");
    expect(clasificar(con({ variacion_dias_pago: 4 }), 14, 0, REGLAS)).toBe("pagos_irregulares");
  });
  it("trabaja_pero_se_atrasa por atraso o por historial malo, no por historial desconocido", () => {
    expect(clasificar(tranquilo, 14, 1, REGLAS)).toBe("trabaja_pero_se_atrasa");
    expect(clasificar(con({ pagos_a_tiempo: 2, pagos_evaluados: 4 }), 14, 0, REGLAS)).toBe("trabaja_pero_se_atrasa");
    expect(clasificar(con({ pagos_a_tiempo: 0, pagos_evaluados: 3 }), 14, 0, REGLAS)).toBe("sin_alerta");
  });
  it("respeta la precedencia entre reglas", () => {
    const todo = con({ dias_sin_movimiento: 5, uso_relativo: 0.2, variacion_dias_pago: 9, pagos_a_tiempo: 0, pagos_evaluados: 8 });
    expect(clasificar(todo, 14, 2, REGLAS)).toBe("unidad_detenida");
    expect(clasificar({ ...todo, dias_sin_movimiento: 0 }, 14, 2, REGLAS)).toBe("menos_trabajo");
    expect(clasificar({ ...todo, dias_sin_movimiento: 0, uso_relativo: 1 }, 14, 2, REGLAS)).toBe("pagos_irregulares");
    expect(clasificar({ ...todo, dias_sin_movimiento: 0, uso_relativo: 1, variacion_dias_pago: 1 }, 14, 0, REGLAS)).toBe("trabaja_pero_se_atrasa");
  });
  it("un indicador null nunca dispara su regla", () => {
    expect(clasificar(nulos, 14, 0, REGLAS)).toBe("sin_alerta");
    expect(clasificar({ ...nulos, uso_relativo: 0.1 }, 14, 0, REGLAS)).toBe("menos_trabajo");
    expect(clasificar(nulos, 14, 2, REGLAS)).toBe("trabaja_pero_se_atrasa");
  });
});

const ctx = (c: Partial<ContextoAcciones> = {}): ContextoAcciones => ({
  en_alerta: true,
  dias_atraso: 0,
  historial: "desconocido",
  recordatorios_previos: 0,
  averia_consultada: false,
  ultimo_contacto: null,
  ahora: "2026-06-15T12:00:00.000Z",
  ...c,
});
const haceDias = (d: number) => new Date(Date.parse("2026-06-15T12:00:00.000Z") - d * 86_400_000).toISOString();

describe("accionesPermitidas", () => {
  it("solo hay contacto si está en alerta o atrasado", () => {
    expect(accionesPermitidas("menos_trabajo", ctx(), REGLAS)).toEqual(["evaluar_pago_fraccionado", "mensaje_apoyo", "proponer_cambio_fecha"]);
    expect(accionesPermitidas("menos_trabajo", ctx({ en_alerta: false }), REGLAS)).toEqual(["no_contactar"]);
    expect(accionesPermitidas("menos_trabajo", ctx({ en_alerta: false, dias_atraso: 2 }), REGLAS)).toContain("mensaje_apoyo");
    expect(accionesPermitidas("sin_alerta", ctx(), REGLAS)).toEqual(["no_contactar"]);
  });
  it("escala de recordatorio a cambio de fecha solo cuando trabaja pero se atrasa", () => {
    const c = ctx({ dias_atraso: 2 });
    expect(accionesPermitidas("trabaja_pero_se_atrasa", c, REGLAS)).toEqual(["recordatorio", "facilitar_canal_pago"]);
    expect(accionesPermitidas("trabaja_pero_se_atrasa", { ...c, recordatorios_previos: 1 }, REGLAS)).toEqual(["proponer_cambio_fecha", "facilitar_canal_pago"]);
    expect(accionesPermitidas("menos_trabajo", c, REGLAS)).toContain("proponer_cambio_fecha");
  });
  it("evaluar_pausa solo tras una consulta de avería, que no se repite", () => {
    expect(accionesPermitidas("unidad_detenida", ctx(), REGLAS)).toEqual(["consultar_averia"]);
    expect(accionesPermitidas("unidad_detenida", ctx({ averia_consultada: true }), REGLAS)).toEqual(["evaluar_pausa"]);
    expect(accionesPermitidas("unidad_detenida", ctx({ averia_consultada: true, ultimo_contacto: haceDias(1) }), REGLAS)).toEqual(["evaluar_pausa"]);
  });
  it("no insiste antes del vencimiento, pero sí con atraso o con la espera desactivada", () => {
    expect(accionesPermitidas("menos_trabajo", ctx({ ultimo_contacto: haceDias(2) }), REGLAS)).toEqual(["no_contactar"]);
    expect(accionesPermitidas("menos_trabajo", ctx({ ultimo_contacto: haceDias(8) }), REGLAS)).toHaveLength(3);
    expect(accionesPermitidas("menos_trabajo", ctx({ ultimo_contacto: haceDias(1), dias_atraso: 2 }), REGLAS)).toHaveLength(3);
    const sinEspera = { ...REGLAS, limites: { ...REGLAS.limites, dias_entre_mensajes: 0 } };
    expect(accionesPermitidas("menos_trabajo", ctx({ ultimo_contacto: haceDias(1) }), sinEspera)).toHaveLength(3);
  });
  it("asignar_gestor exige atraso", () => {
    expect(accionesPermitidas("atraso_recurrente", ctx(), REGLAS)).toEqual(["revision_humana"]);
    expect(accionesPermitidas("atraso_recurrente", ctx({ dias_atraso: 3 }), REGLAS)).toEqual(["asignar_gestor", "revision_humana"]);
    expect(accionesPermitidas("atraso_grande", ctx({ dias_atraso: 8 }), REGLAS)).toEqual(["asignar_gestor"]);
    expect(accionesPermitidas("atraso_grande", ctx(), REGLAS)).toEqual(["revision_humana"]);
  });
  it("pagos_irregulares va a revisión humana", () => {
    expect(accionesPermitidas("pagos_irregulares", ctx(), REGLAS)).toEqual(["revision_humana"]);
  });
  it.each([
    ["historial bueno aunque haya atraso", { historial: "bueno", dias_atraso: 5 }, ["revision_tecnica"]],
    ["sin atraso y sin buen historial: recordatorio", { historial: "malo", dias_atraso: 0 }, ["recordatorio"]],
    ["atraso poco (1)", { dias_atraso: 1 }, ["recordatorio"]],
    ["atraso poco (límite)", { historial: "malo", dias_atraso: 3 }, ["recordatorio"]],
    ["atraso mayor al límite", { dias_atraso: 4 }, ["asignar_gestor"]],
    ["atraso poco pero ya se recordó", { dias_atraso: 2, recordatorios_previos: 1 }, ["revision_humana"]],
  ] as [string, Partial<ContextoAcciones>, string[]][])("sin_senal decide por pagos: %s", (_, c, esperado) => {
    expect(accionesPermitidas("sin_senal", ctx(c), REGLAS)).toEqual(esperado);
  });
});

describe("riesgo por revisar y atraso de cuotas", () => {
  it("un riesgo sin motivo va a revisión humana", () => {
    expect(accionesPermitidas("riesgo_por_revisar", ctx(), REGLAS)).toEqual(["revision_humana"]);
  });
  it("el atraso no se usa si el estado del contrato llega al vencimiento de la cuota", () => {
    expect(atrasoParaCuota("2026-06-15", "2026-06-16", 9)).toBe(9);
    expect(atrasoParaCuota("2026-06-15", "2026-06-15", 9)).toBe(0);
    expect(atrasoParaCuota("2026-06-17", "2026-06-15", 9)).toBe(0);
  });
});
