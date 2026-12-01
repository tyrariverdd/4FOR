-- Nivel de las corridas: cada nivel tiene su propia "última publicada".
ALTER TABLE corridas ADD COLUMN nivel TEXT NOT NULL DEFAULT 'contrato' CHECK (nivel IN ('contrato','cuota'));

-- Origen del motivo (reglas del backend o modelo) e indicadores que lo sustentan.
ALTER TABLE predicciones ADD COLUMN motivo_origen TEXT NOT NULL DEFAULT 'modelo' CHECK (motivo_origen IN ('reglas','modelo'));
ALTER TABLE predicciones ADD COLUMN indicadores TEXT;

CREATE TABLE cuotas (
  id_cuota TEXT PRIMARY KEY,
  id_contrato TEXT NOT NULL REFERENCES contratos(id_contrato),
  fecha_vencimiento TEXT NOT NULL,
  estado TEXT NOT NULL CHECK (estado IN ('pendiente','pagada','refinanciada'))
);
CREATE INDEX cuotas_contrato ON cuotas(id_contrato);

CREATE TABLE predicciones_cuota (
  corrida_id TEXT NOT NULL REFERENCES corridas(id),
  id_cuota TEXT NOT NULL REFERENCES cuotas(id_cuota),
  id_contrato TEXT NOT NULL REFERENCES contratos(id_contrato),
  posicion INTEGER NOT NULL,
  en_alerta INTEGER NOT NULL CHECK (en_alerta IN (0,1)),
  probabilidad REAL NOT NULL CHECK (probabilidad BETWEEN 0 AND 1),
  confianza TEXT NOT NULL,
  dias_con_senal INTEGER,
  motivo TEXT NOT NULL,
  motivo_origen TEXT NOT NULL CHECK (motivo_origen IN ('reglas','modelo')),
  indicadores TEXT,
  evidencias TEXT NOT NULL,
  datos_hasta TEXT NOT NULL,
  PRIMARY KEY (corrida_id, id_cuota)
);
CREATE INDEX predicciones_cuota_orden ON predicciones_cuota(corrida_id, posicion);
CREATE INDEX predicciones_cuota_contrato ON predicciones_cuota(corrida_id, id_contrato);

-- Cuotas inventadas: una por contrato y una segunda para los pares (75 en total).
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 50),
  k(j) AS (SELECT 1 UNION ALL SELECT 2)
INSERT INTO cuotas (id_cuota, id_contrato, fecha_vencimiento, estado)
SELECT printf('DEMO-%03d-C%d', i, j),
       printf('DEMO-%03d', i),
       date('2026-06-16', printf('+%d days', (i * 3 + j * 5) % 13)),
       CASE WHEN i % 11 = 0 AND j = 1 THEN 'refinanciada' ELSE 'pendiente' END
FROM n, k
WHERE j = 1 OR i % 2 = 0;

-- Nueva versión de las reglas: conserva todo lo vigente y agrega límites y acciones.
-- Valores de ejemplo, por validar con negocio.
INSERT INTO reglas (version, contenido, nota, usuario, creada_en)
SELECT version + 1,
  json_set(
    contenido,
    '$.limites', json('{
      "atraso_poco_dias": 3, "atraso_grande_dias": 7, "cobertura_senal_minima": 0.5,
      "dias_sin_movimiento": 3, "uso_relativo_minimo": 0.8, "puntualidad_buena": 0.75,
      "pagos_minimos_historial": 4, "variacion_dias_pago_maxima": 4,
      "recordatorios_antes_de_cambio_fecha": 1, "dias_entre_mensajes": 7
    }'),
    '$.acciones_por_motivo', json('{
      "menos_trabajo": ["evaluar_pago_fraccionado", "mensaje_apoyo", "proponer_cambio_fecha"],
      "unidad_detenida": ["evaluar_pausa", "consultar_averia"],
      "trabaja_pero_se_atrasa": ["proponer_cambio_fecha", "recordatorio", "facilitar_canal_pago"],
      "sin_senal": ["revision_tecnica", "recordatorio", "asignar_gestor"],
      "pagos_irregulares": ["revision_humana"],
      "atraso_recurrente": ["asignar_gestor", "revision_humana"],
      "atraso_grande": ["asignar_gestor"],
      "sin_alerta": ["no_contactar"],
      "riesgo_por_revisar": ["revision_humana"]
    }')
  ),
  'Reglas de la solución propuesta',
  'sistema',
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM reglas
ORDER BY version DESC
LIMIT 1;
