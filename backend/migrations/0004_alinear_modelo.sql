-- Alinea los datos con el pipeline por lotes del equipo del modelo.

-- 1. contratos: producto y modelo_rastreador admiten NULL (el pipeline no lo trae).
--    Se recrea la tabla pasando por una copia. Las claves foráneas de las tablas hijas se validan al cerrar la
--    transacción; como todas las filas se vuelven a insertar, no queda ninguna violación (si faltara una, falla y no se aplica nada).
PRAGMA defer_foreign_keys = true;

CREATE TABLE contratos_copia AS SELECT id_contrato, producto, modelo_rastreador, fecha_estado, dias_atraso FROM contratos;
DROP TABLE contratos;
CREATE TABLE contratos (
  id_contrato TEXT PRIMARY KEY,
  producto TEXT CHECK (producto IN ('A','B','C')),
  modelo_rastreador TEXT,
  fecha_estado TEXT NOT NULL,
  dias_atraso INTEGER NOT NULL CHECK (dias_atraso >= 0)
);
INSERT INTO contratos (id_contrato, producto, modelo_rastreador, fecha_estado, dias_atraso)
SELECT id_contrato, producto, modelo_rastreador, fecha_estado, dias_atraso FROM contratos_copia;
DROP TABLE contratos_copia;

-- 2. cuotas: número de cuota dentro del contrato. Las ficticias lo toman de su sufijo C1/C2;
--    cualquier otra fila existente sigue desde el 3, ordenada por vencimiento.
--    Queda sin NOT NULL porque SQLite no lo permite al agregar una columna sin valor por defecto;
--    la API siempre lo exige y todas las filas se rellenan aquí.
ALTER TABLE cuotas ADD COLUMN n_cuota INTEGER CHECK (n_cuota >= 1);

UPDATE cuotas SET n_cuota = CAST(substr(id_cuota, -1) AS INTEGER)
WHERE id_cuota GLOB 'DEMO-[0-9][0-9][0-9]-C[12]';

UPDATE cuotas SET n_cuota = 2 + (
  SELECT count(*) FROM cuotas w
  WHERE w.id_contrato = cuotas.id_contrato
    AND NOT (w.id_cuota GLOB 'DEMO-[0-9][0-9][0-9]-C[12]')
    AND (w.fecha_vencimiento < cuotas.fecha_vencimiento
         OR (w.fecha_vencimiento = cuotas.fecha_vencimiento AND w.id_cuota <= cuotas.id_cuota))
)
WHERE NOT (id_cuota GLOB 'DEMO-[0-9][0-9][0-9]-C[12]');

CREATE UNIQUE INDEX cuotas_numero ON cuotas(id_contrato, n_cuota);

-- 3. Nueva versión de las reglas con los umbrales que usa el modelo.
INSERT INTO reglas (version, contenido, nota, usuario, creada_en)
SELECT version + 1,
  json_set(contenido, '$.limites.uso_relativo_minimo', 0.7, '$.limites.cobertura_senal_minima', 0.6),
  'Umbrales alineados con el modelo: uso relativo 0.7 y cobertura 0.6',
  'sistema',
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM reglas
ORDER BY version DESC
LIMIT 1;
