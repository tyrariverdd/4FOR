-- Integración con el pipeline: los contratos y cuotas que el servicio ya no publica se desactivan, no se borran.
-- Las corridas solo cubren lo activo; el historial de lo inactivo sigue visible en las corridas anteriores.
ALTER TABLE contratos ADD COLUMN activo INTEGER NOT NULL DEFAULT 1 CHECK (activo IN (0,1));
ALTER TABLE cuotas ADD COLUMN activo INTEGER NOT NULL DEFAULT 1 CHECK (activo IN (0,1));
