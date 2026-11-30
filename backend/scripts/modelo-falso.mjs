// Servidor que imita la API del equipo del modelo, para probar la conexión real por HTTP.
// Uso: npm run modelo:falso   (escucha solo en esta computadora, puerto 8001)
import { createServer } from "node:http";

const CLAVE = process.env.MODELO_API_KEY ?? "solo-local-modelo";
const responder = (res, estado, cuerpo) => {
  res.writeHead(estado, { "content-type": "application/json" });
  res.end(JSON.stringify(cuerpo));
};

createServer((req, res) => {
  if (req.method !== "POST" || req.url !== "/v1/predict") return responder(res, 404, { error: "no_encontrado" });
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
    // Un modelo que no soporte otros parámetros debe responder 422, nunca ignorarlos.
    if (p.umbral_dias !== 7 || p.ventana_dias !== 14) return responder(res, 422, { error: "parametros_no_soportados" });
    if (!Array.isArray(p.contratos) || !p.contratos.length || p.contratos.length > 100) return responder(res, 422, { error: "contratos_invalidos" });
    const { contratos, ...parametros } = p;
    responder(res, 200, {
      modelo_id: "servidor-falso",
      version: "1",
      ...parametros,
      predicciones: contratos.map((id_contrato, i) => ({
        id_contrato,
        probabilidad: Math.round((1 - i / contratos.length) * 900) / 1000,
        confianza: "media",
        dias_con_senal: 11,
        motivo: "menos_trabajo",
        evidencias: [{ senal: "dias_trabajados_7d", valor: 3, habitual: 6, unidad: "dias" }],
      })),
    });
  });
}).listen(8001, "127.0.0.1", () => console.log("Modelo falso en http://127.0.0.1:8001/v1/predict"));
