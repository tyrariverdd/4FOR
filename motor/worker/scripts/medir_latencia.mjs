// Mide la latencia de punta a punta (HTTP) contra un motor en marcha: wrangler dev en local o el Worker desplegado.
// Uso: MOTOR_URL=http://127.0.0.1:8787 MODELO_API_KEY=... node scripts/medir_latencia.mjs [consultas] [paralelas]
const URL_BASE = process.env.MOTOR_URL ?? "http://127.0.0.1:8787";
const CLAVE = process.env.MODELO_API_KEY;
const N = Number(process.argv[2] ?? 1000);
const PAR = Number(process.argv[3] ?? 1);
const h = { "x-api-key": CLAVE, "content-type": "application/json" };

const salud = await (await fetch(`${URL_BASE}/health`)).json();
const cat = await (await fetch(`${URL_BASE}/v1/contratos`, { headers: h })).json();
const catQ = await (await fetch(`${URL_BASE}/v1/cuotas`, { headers: h })).json();
const ids = cat.contratos.map((c) => c.id_contrato);
const cuotas = catQ.cuotas.map(({ id_cuota, id_contrato, fecha_vencimiento }) => ({ id_cuota, id_contrato, fecha_vencimiento }));
const fc = salud.niveles.contrato.fecha_corte, fq = salud.niveles.cuota.fecha_corte;

function cuerpo(i) {
  if (i % 2 === 0) {
    const ini = (i * 37) % Math.max(1, ids.length - 100);
    return ["/v1/predict", { fecha_corte: fc, umbral_dias: 7, ventana_dias: 14, contratos: ids.slice(ini, ini + 100) }];
  }
  const ini = (i * 53) % Math.max(1, cuotas.length - 100);
  return ["/v1/predict-cuotas", { fecha_corte: fq, umbral_dias: 7, cuotas: cuotas.slice(ini, ini + 100) }];
}

const tiempos = [];
let errores = 0;
async function trabajador(k) {
  for (let i = k; i < N; i += PAR) {
    const [ruta, b] = cuerpo(i);
    const t = performance.now();
    const r = await fetch(`${URL_BASE}${ruta}`, { method: "POST", headers: h, body: JSON.stringify(b) });
    await r.arrayBuffer();
    tiempos.push(performance.now() - t);
    if (r.status !== 200) errores++;
  }
}
const t0 = performance.now();
await Promise.all(Array.from({ length: PAR }, (_, k) => trabajador(k)));
const total = (performance.now() - t0) / 1000;
tiempos.sort((a, b) => a - b);
const p = (q) => tiempos[Math.min(tiempos.length - 1, Math.floor(q * tiempos.length))].toFixed(2);
console.log(JSON.stringify({ url: URL_BASE, consultas: N, paralelas: PAR, lote: 100, errores, p50_ms: +p(0.5), p95_ms: +p(0.95), p99_ms: +p(0.99), max_ms: +tiempos.at(-1).toFixed(2), consultas_por_segundo: Math.round(N / total) }));
