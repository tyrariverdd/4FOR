-- Umbrales del protocolo de cobranza del equipo de datos (motor/artefactos/ficha.json, sección «protocolo»).
-- Conserva todo lo vigente y solo ajusta los límites que el protocolo define.
INSERT INTO reglas (version, contenido, nota, usuario, creada_en)
SELECT version + 1,
  json_set(
    contenido,
    '$.limites.atraso_poco_dias', 6,               -- falla de señal: recordatorio salvo atraso grande (7+)
    '$.limites.cobertura_senal_minima', 0.5,       -- falla de señal: menos de la mitad del tiempo con señal
    '$.limites.dias_sin_movimiento', 4,            -- detenido: la mayoría de la semana por debajo de 5 km
    '$.limites.uso_relativo_minimo', 0.6,          -- km bajos: menos del 60 % de su uso previo
    '$.limites.puntualidad_buena', 0.75,           -- buen pagador: como mucho 25 % de cuotas con atraso grave
    '$.limites.pagos_minimos_historial', 1,
    '$.limites.variacion_dias_pago_maxima', 5      -- fechas inestables: variación del atraso de 5 días o más
  ),
  'Umbrales del protocolo de cobranza del equipo de datos',
  'sistema',
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM reglas
ORDER BY version DESC
LIMIT 1;
