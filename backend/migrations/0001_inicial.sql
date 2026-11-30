CREATE TABLE contratos (
  id_contrato TEXT PRIMARY KEY,
  producto TEXT NOT NULL CHECK (producto IN ('A','B','C')),
  modelo_rastreador TEXT NOT NULL,
  fecha_estado TEXT NOT NULL,
  dias_atraso INTEGER NOT NULL CHECK (dias_atraso >= 0)
);

CREATE TABLE reglas (
  version INTEGER PRIMARY KEY,
  contenido TEXT NOT NULL,
  nota TEXT NOT NULL,
  usuario TEXT NOT NULL,
  creada_en TEXT NOT NULL
);

CREATE TABLE corridas (
  id TEXT PRIMARY KEY,
  fecha_corte TEXT NOT NULL,
  reglas_version INTEGER NOT NULL REFERENCES reglas(version),
  origen TEXT NOT NULL CHECK (origen IN ('mock','api','archivo')),
  estado TEXT NOT NULL CHECK (estado IN ('procesando','publicada','fallida')),
  modelo_id TEXT,
  modelo_version TEXT,
  total INTEGER NOT NULL,
  error TEXT,
  creada_en TEXT NOT NULL,
  publicada_en TEXT
);
-- Una sola corrida en proceso a la vez.
CREATE UNIQUE INDEX corrida_unica_en_proceso ON corridas(estado) WHERE estado = 'procesando';
CREATE INDEX corridas_publicadas ON corridas(estado, publicada_en);

CREATE TABLE predicciones (
  corrida_id TEXT NOT NULL REFERENCES corridas(id),
  id_contrato TEXT NOT NULL REFERENCES contratos(id_contrato),
  posicion INTEGER NOT NULL,
  en_alerta INTEGER NOT NULL CHECK (en_alerta IN (0,1)),
  probabilidad REAL NOT NULL CHECK (probabilidad BETWEEN 0 AND 1),
  confianza TEXT NOT NULL,
  dias_con_senal INTEGER,
  motivo TEXT NOT NULL,
  evidencias TEXT NOT NULL,
  PRIMARY KEY (corrida_id, id_contrato)
);
CREATE INDEX predicciones_orden ON predicciones(corrida_id, posicion);

CREATE TABLE analisis (
  id TEXT PRIMARY KEY,
  corrida_id TEXT NOT NULL,
  id_contrato TEXT NOT NULL,
  reglas_version INTEGER NOT NULL,
  origen TEXT NOT NULL CHECK (origen IN ('mock','api','plantilla')),
  contenido TEXT NOT NULL,
  creado_en TEXT NOT NULL,
  FOREIGN KEY (corrida_id, id_contrato) REFERENCES predicciones(corrida_id, id_contrato)
);
CREATE INDEX analisis_busqueda ON analisis(corrida_id, id_contrato, reglas_version, creado_en);

-- Historial: solo se agregan filas. Nada se envía ni se ejecuta desde aquí.
CREATE TABLE decisiones (
  id TEXT PRIMARY KEY,
  analisis_id TEXT NOT NULL REFERENCES analisis(id),
  id_contrato TEXT NOT NULL,
  tipo TEXT NOT NULL CHECK (tipo IN ('aprobar','editar','descartar')),
  accion TEXT,
  mensaje TEXT,
  comentario TEXT,
  usuario TEXT NOT NULL,
  creada_en TEXT NOT NULL
);
CREATE INDEX decisiones_contrato ON decisiones(id_contrato, creada_en);
