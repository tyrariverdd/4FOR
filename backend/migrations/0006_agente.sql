-- Nueva versión de las reglas: amplía los textos que ningún mensaje puede contener.
-- Conserva todo lo vigente (incluidas las ediciones de las personas) y solo agrega los términos que falten.
INSERT INTO reglas (version, contenido, nota, usuario, creada_en)
SELECT version + 1,
  json_set(
    contenido,
    '$.textos_prohibidos',
    json((
      SELECT json_group_array(value) FROM (
        SELECT value FROM json_each(contenido, '$.textos_prohibidos')
        UNION
        SELECT value FROM json_each('["sancion","multa","penalidad","bloque","inmoviliz","apagar","demanda","amenaz","infocorp","sentinel"]')
      )
    ))
  ),
  'Textos prohibidos ampliados para los mensajes del agente',
  'sistema',
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM reglas
ORDER BY version DESC
LIMIT 1;
