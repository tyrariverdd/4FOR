// Servidor que imita la API del equipo del modelo, para probar la conexión real por HTTP.
// Uso: npm run modelo:falso   (escucha solo en esta computadora, puerto 8001)
// Rutas: /v1/predict (contratos) y /v1/predict-cuotas (cuotas).
import { createServer } from "node:http";

const CLAVE = process.env.MODELO_API_KEY ?? "solo-local-modelo";
const RUTAS = new Set(["/v1/predict", "/v1/predict-cuotas"]);
const responder = (res, estado, cuerpo) => {
  res.writeHead(estado, { "content-type": "application/json" });
  res.end(JSON.stringify(cuerpo));
};
const diaAnterior = (fecha) => new Date(Date.parse(fecha) - 86_400_000).toISOString().slice(0, 10);

const prediccionBase = (i, total) => ({
  probabilidad: Math.round((1 - i / total) * 900) / 1000,
  confianza: "media",
  dias_con_senal: 11,
  motivo: "menos_trabajo",
  evidencias: [{ senal: "dias_trabajados_7d", valor: 3, habitual: 6, unidad: "dias" }],
  indicadores: { dias_observados: 14, dias_sin_movimiento: 0, uso_relativo: 0.6, pagos_a_tiempo: 3, pagos_evaluados: 5, variacion_dias_pago: 1 },
});

createServer((req, res) => {
  if (req.method !== "POST" || !RUTAS.has(req.url)) return responder(res, 404, { error: "no_encontrado" });
  if (req.headers["x-api-key"] !== CLAVE) return responder(res, 401, { error: "clave_invalida" });
  let texto = "";
  req.on("data", (d) => (texto += d));
  req.on("end", () => {
    let p;
    try {
      p = JSON.parse(texto);
    } catch {
      return responder(res, 400, { error: "json_invalido" });
    }
    const cuotas = req.url === "/v1/predict-cuotas";
    // Un modelo que no soporte otros parámetros debe responder 422, nunca ignorarlos.
    if (p.umbral_dias !== 7 || (!cuotas && p.ventana_dias !== 14)) return responder(res, 422, { error: "parametros_no_soportados" });
    const lista = cuotas ? p.cuotas : p.contratos;
    if (!Array.isArray(lista) || !lista.length || lista.length > 100) return responder(res, 422, { error: cuotas ? "cuotas_invalidas" : "contratos_invalidos" });
    const { contratos, cuotas: _, ...parametros } = p;
    responder(res, 200, {
      modelo_id: "servidor-falso",
      version: "1",
      ...parametros,
      predicciones: lista.map((x, i) =>
        cuotas
          ? { id_cuota: x.id_cuota, id_contrato: x.id_contrato, ...prediccionBase(i, lista.length), datos_hasta: [p.fecha_corte, diaAnterior(x.fecha_vencimiento)].sort()[0] }
          : { id_contrato: x, ...prediccionBase(i, lista.length) },
      ),
    });
  });
}).listen(8001, "127.0.0.1", () => console.log("Modelo falso en http://127.0.0.1:8001 (/v1/predict y /v1/predict-cuotas)"));
