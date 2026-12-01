-- Solo para una base local y separada: quita los contratos de demostración antes de cargar resultados del modelo.
-- Una corrida cubre todos los contratos o cuotas cargados, así que no pueden mezclarse. No borra nada que no sea DEMO-*.
DELETE FROM decisiones WHERE id_contrato LIKE 'DEMO-%';
DELETE FROM analisis WHERE id_contrato LIKE 'DEMO-%';
DELETE FROM predicciones_cuota WHERE id_contrato LIKE 'DEMO-%';
DELETE FROM predicciones WHERE id_contrato LIKE 'DEMO-%';
DELETE FROM cuotas WHERE id_contrato LIKE 'DEMO-%';
DELETE FROM contratos WHERE id_contrato LIKE 'DEMO-%';
