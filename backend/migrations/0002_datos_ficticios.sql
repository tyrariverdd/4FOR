-- Reglas de ejemplo, por validar con el equipo de negocio.
INSERT INTO reglas (version, contenido, nota, usuario, creada_en) VALUES (1, json('{
  "umbral_dias": 7, "ventana_dias": 14, "porcentaje_alerta": 20,
  "base_alerta": "todos", "productos_excluidos": [], "max_caracteres_mensaje": 320,
  "acciones_por_motivo": {
    "menos_trabajo": ["mensaje_apoyo", "conversar_fecha"],
    "unidad_detenida": ["consultar_averia"],
    "trabaja_pero_se_atrasa": ["facilitar_canal_pago", "conversar_fecha"],
    "sin_senal": ["revision_tecnica"],
    "atraso_recurrente": ["asignar_gestor", "conversar_fecha"],
    "sin_alerta": ["no_contactar"]
  },
  "textos_prohibidos": ["gps", "rastre", "ubicaci", "moros", "embarg", "denunc", "incaut", "central de riesgo"]
}'), 'Reglas iniciales de ejemplo', 'sistema', '2026-06-15T00:00:00.000Z');

-- 50 contratos inventados; ningún valor proviene de los datos del reto.
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 50)
INSERT INTO contratos (id_contrato, producto, modelo_rastreador, fecha_estado, dias_atraso)
SELECT printf('DEMO-%03d', i),
       substr('ABC', (i % 3) + 1, 1),
       CASE i % 2 WHEN 0 THEN 'rastreador-1' ELSE 'rastreador-2' END,
       '2026-06-15',
       CASE WHEN i % 17 = 0 THEN 9 WHEN i % 7 = 0 THEN 4 WHEN i % 5 = 0 THEN 2 ELSE 0 END
FROM n;
