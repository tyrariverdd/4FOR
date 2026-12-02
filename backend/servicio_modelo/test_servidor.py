"""Pruebas del servicio del modelo con datos inventados. Uso: python -m unittest servicio_modelo/test_servidor.py

Requiere pandas y pyarrow. Todo se crea en una carpeta temporal y el servidor escucha en un puerto libre de 127.0.0.1.
"""

import contextlib
import http.client
import io
import json
import os
import sys
import tempfile
import threading
import unittest
import unittest.mock
from pathlib import Path

import pandas as pd

AQUI = Path(__file__).resolve().parent
sys.path.insert(0, str(AQUI))
import generar_demo as gd  # noqa: E402
import servidor as sv  # noqa: E402

CLAVE = "clave-de-prueba-larga"
P = {"fecha_corte": "2026-06-15", "umbral_dias": 7, "ventana_dias": 14}
PC = {"fecha_corte": "2026-06-22", "umbral_dias": 7}


class Base(unittest.TestCase):
    con_fuga = False
    perfil_datos = "pipeline"

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        gd.generar(self.dir, self.con_fuga, self.perfil_datos)
        self.arrancar()

    def arrancar(self):
        self.registros = []
        self.servicio = sv.cargar(self.dir / "servicio.json", avisar=lambda m: None)
        self.servidor = sv.Servidor(self.servicio, CLAVE, 0, self.registros.append)
        self.hilo = threading.Thread(target=self.servidor.serve_forever, daemon=True)
        self.hilo.start()
        self.puerto = self.servidor.server_address[1]

    def detener(self):
        self.servidor.shutdown()
        self.servidor.server_close()
        self.hilo.join(5)

    def reiniciar(self):
        self.detener()
        self.arrancar()

    def tearDown(self):
        self.detener()
        self.tmp.cleanup()

    def pedir(self, ruta, metodo="GET", cuerpo=None, clave=CLAVE, crudo=None, cabeceras=None):
        c = http.client.HTTPConnection("127.0.0.1", self.puerto, timeout=10)
        h = dict(cabeceras or {})
        if clave is not None:
            h["x-api-key"] = clave
        datos = crudo if crudo is not None else (json.dumps(cuerpo).encode() if cuerpo is not None else None)
        if datos is not None:
            h["Content-Type"] = "application/json"
        c.request(metodo, ruta, body=datos, headers=h)
        r = c.getresponse()
        texto = r.read().decode()
        c.close()
        try:
            return r.status, json.loads(texto)
        except ValueError:
            return r.status, texto

    def ids(self, n=3):
        return [gd.id_contrato(i) for i in range(1, n + 1)]

    def cuotas(self, n=3):
        q = self.servicio.cuota
        venc = {c["id_cuota"]: c["fecha_vencimiento"] for c in q.catalogo}
        return [{"id_cuota": i, "id_contrato": q.predicciones[i]["id_contrato"], "fecha_vencimiento": venc[i]} for i in list(q.predicciones)[:n]]


class Autenticacion(Base):
    def test_exige_clave_salvo_health(self):
        self.assertEqual(self.pedir("/health", clave=None)[0], 200)
        for ruta in ("/v1/contratos", "/v1/cuotas", "/otra"):
            self.assertEqual(self.pedir(ruta, clave=None)[0], 401)
            self.assertEqual(self.pedir(ruta, clave="otra-clave-larga")[0], 401)
        self.assertEqual(self.pedir("/v1/predict", "POST", {}, clave=None)[0], 401)
        self.assertEqual(self.pedir("/v1/contratos", clave="")[0], 401)
        self.assertEqual(self.pedir("/v1/contratos", clave="ñ" * 20)[0], 401)

    def test_escucha_solo_en_esta_computadora(self):
        self.assertEqual(self.servidor.server_address[0], "127.0.0.1")

    def test_clave_corta_o_ausente_impide_arrancar(self):
        salida = io.StringIO()
        for valor in (None, "corta"):
            with unittest.mock.patch.dict(os.environ, {} if valor is None else {"MODELO_API_KEY": valor}, clear=valor is None):
                with contextlib.redirect_stderr(salida):
                    self.assertEqual(sv.main(["--config", str(self.dir / "servicio.json"), "--puerto", "0"]), 1)


class Salud(Base):
    def test_claves_y_niveles_sin_ids(self):
        estado, h = self.pedir("/health")
        self.assertEqual(estado, 200)
        self.assertEqual(set(h), {"estado", "modelo_id", "version", "niveles"})
        self.assertEqual(h["estado"], "ok")
        self.assertEqual(h["niveles"]["contrato"], {"disponible": True, "fecha_corte": "2026-06-15", "total": 60})
        self.assertEqual(h["niveles"]["cuota"], {"disponible": True, "fecha_corte": "2026-06-22", "total": 120})
        self.assertNotIn("DEMO", json.dumps(h))

    def test_catalogos(self):
        _, c = self.pedir("/v1/contratos")
        self.assertEqual(set(c), {"contratos"})
        self.assertEqual(len(c["contratos"]), 60)
        self.assertEqual(set(c["contratos"][0]), {"id_contrato", "producto", "modelo_rastreador", "fecha_estado", "dias_atraso"})
        self.assertTrue(all(x["fecha_estado"] <= "2026-06-15" for x in c["contratos"]))
        _, q = self.pedir("/v1/cuotas")
        self.assertEqual(len(q["cuotas"]), 120)
        self.assertEqual(set(q["cuotas"][0]), {"id_cuota", "id_contrato", "n_cuota", "fecha_vencimiento", "estado"})

    def test_rutas_y_metodos(self):
        self.assertEqual(self.pedir("/no-existe")[0], 404)
        self.assertEqual(self.pedir("/v1/predict")[0], 405)
        self.assertEqual(self.pedir("/health", "POST", {})[0], 405)
        self.assertEqual(self.pedir("/v1/contratos", "DELETE")[0], 405)


class Prediccion(Base):
    def test_contratos_en_el_orden_pedido_con_datos_hasta_raiz(self):
        ids = list(reversed(self.ids(5)))
        estado, r = self.pedir("/v1/predict", "POST", {**P, "contratos": ids})
        self.assertEqual(estado, 200)
        self.assertEqual(list(r)[:5], ["modelo_id", "version", "fecha_corte", "umbral_dias", "ventana_dias"])
        self.assertEqual((r["fecha_corte"], r["umbral_dias"], r["ventana_dias"]), ("2026-06-15", 7, 14))
        self.assertEqual([p["id_contrato"] for p in r["predicciones"]], ids)
        self.assertEqual(set(r["predicciones"][0]), {"id_contrato", "probabilidad", "confianza", "dias_con_senal", "evidencias", "indicadores"})
        self.assertLessEqual(r["datos_hasta"], "2026-06-15")
        # El mismo datos_hasta en cualquier lote.
        self.assertEqual(self.pedir("/v1/predict", "POST", {**P, "contratos": self.ids(1)})[1]["datos_hasta"], r["datos_hasta"])

    def test_cuotas_con_datos_hasta_por_cuota(self):
        pedidas = self.cuotas(4)
        estado, r = self.pedir("/v1/predict-cuotas", "POST", {**PC, "cuotas": pedidas})
        self.assertEqual(estado, 200)
        self.assertEqual(list(r), ["modelo_id", "version", "fecha_corte", "umbral_dias", "predicciones"])
        self.assertEqual([p["id_cuota"] for p in r["predicciones"]], [q["id_cuota"] for q in pedidas])
        vence = {q["id_cuota"]: q["fecha_vencimiento"] for q in pedidas}
        for p in r["predicciones"]:
            self.assertLessEqual(p["datos_hasta"], "2026-06-22")
            self.assertLess(p["datos_hasta"], vence[p["id_cuota"]])

    def test_variedad_de_casos_en_la_demo(self):
        _, r = self.pedir("/v1/predict", "POST", {**P, "contratos": self.ids(6)})
        confianzas = {p["confianza"] for p in r["predicciones"]}
        self.assertIn("baja", confianzas)
        self.assertTrue(any(p["dias_con_senal"] is None for p in r["predicciones"]))

    def test_parametros_distintos(self):
        for cambio in ({"fecha_corte": "2026-06-16"}, {"umbral_dias": 5}, {"ventana_dias": 10}, {"umbral_dias": True}):
            estado, r = self.pedir("/v1/predict", "POST", {**P, **cambio, "contratos": self.ids(1)})
            self.assertEqual((estado, r), (422, {"error": "parametros_no_soportados"}))
        estado, r = self.pedir("/v1/predict-cuotas", "POST", {**PC, "umbral_dias": 3, "cuotas": self.cuotas(1)})
        self.assertEqual((estado, r), (422, {"error": "parametros_no_soportados"}))
        # El corte del nivel contrato no vale para el de cuotas.
        self.assertEqual(self.pedir("/v1/predict-cuotas", "POST", {**PC, "fecha_corte": "2026-06-15", "cuotas": self.cuotas(1)})[0], 422)

    def test_ids_invalidos(self):
        cuerpo = lambda ids: {**P, "contratos": ids}  # noqa: E731
        casos = [[], ["DEMO-NO-EXISTE"], self.ids(1) * 2, [f"DEMO-P{i:03d}" for i in range(1, 60)] + [f"X{i}" for i in range(50)], [1], "DEMO-P001"]
        for ids in casos:
            estado, _ = self.pedir("/v1/predict", "POST", cuerpo(ids))
            self.assertEqual(estado, 422, ids if not isinstance(ids, list) or len(ids) < 5 else "lote largo")
        self.assertEqual(self.pedir("/v1/predict", "POST", {**P, "contratos": self.ids(1), "extra": 1})[0], 422)
        self.assertEqual(self.pedir("/v1/predict", "POST", {"contratos": self.ids(1)})[0], 422)
        self.assertEqual(self.pedir("/v1/predict", "POST", [1, 2])[0], 422)

    def test_cuotas_deben_coincidir(self):
        q = self.cuotas(3)
        malas = [
            [{**q[0], "id_contrato": q[2]["id_contrato"]}],
            [{**q[0], "fecha_vencimiento": "2030-01-01"}],
            [{"id_cuota": q[0]["id_cuota"], "id_contrato": q[0]["id_contrato"]}],
            [q[0], q[0]],
            [{**q[0], "id_cuota": "DEMO-P001-C9"}],
            [],
        ]
        for lote in malas:
            self.assertEqual(self.pedir("/v1/predict-cuotas", "POST", {**PC, "cuotas": lote})[0], 422)

    def test_limite_de_cien_por_lote(self):
        ids = [f"X{i}" for i in range(101)]
        self.assertEqual(self.pedir("/v1/predict", "POST", {**P, "contratos": ids})[1], {"error": "solicitud_invalida"})

    def test_cuerpo_invalido_y_muy_grande(self):
        self.assertEqual(self.pedir("/v1/predict", "POST", crudo=b"{no es json")[0], 400)
        self.assertEqual(self.pedir("/v1/predict", "POST", crudo=b"\xff\xfe")[0], 400)
        self.assertEqual(self.pedir("/v1/predict", "POST", crudo=b'{"x": NaN}')[0], 400)
        self.assertEqual(self.pedir("/v1/predict", "POST", crudo=b"")[0], 400)
        grande = json.dumps({**P, "contratos": ["A" * 64] * 20000}).encode()
        self.assertGreater(len(grande), sv.MAX_CUERPO)
        self.assertEqual(self.pedir("/v1/predict", "POST", crudo=grande)[0], 413)


class Registros(Base):
    def test_solo_metodo_ruta_fija_y_estado(self):
        self.pedir("/v1/predict", "POST", {**P, "contratos": self.ids(2)})
        self.pedir("/v1/predict", "POST", {**P, "contratos": ["DEMO-SECRETO"]})
        self.pedir("/v1/contratos?x=DEMO-P001")
        self.pedir("/v1/contratos/DEMO-P001")
        self.pedir("/v1/predict", "POST", crudo=b"basura DEMO-P001")
        self.detener()
        self.assertGreaterEqual(len(self.registros), 5)
        for linea in self.registros:
            self.assertRegex(linea, r"^(GET|POST) (/health|/v1/\w+(-\w+)?|otra) \d{3}$")
            self.assertNotIn("DEMO", linea)
        self.assertIn("GET otra 404", self.registros)
        self.arrancar()  # tearDown cierra el servidor nuevo


class FugaEnUnNivel(Base):
    con_fuga = True

    def test_cuota_rechazada_y_contrato_publicado(self):
        _, h = self.pedir("/health")
        self.assertEqual(h["niveles"]["cuota"], {"disponible": False, "motivo": "fuga_temporal"})
        self.assertTrue(h["niveles"]["contrato"]["disponible"])
        self.assertEqual(self.pedir("/v1/predict-cuotas", "POST", {**PC, "cuotas": [{"id_cuota": "x", "id_contrato": "y", "fecha_vencimiento": "2026-07-01"}]}), (409, {"error": "fuga_temporal"}))
        self.assertEqual(self.pedir("/v1/cuotas"), (409, {"error": "fuga_temporal"}))
        self.assertEqual(self.pedir("/v1/predict", "POST", {**P, "contratos": self.ids(1)})[0], 200)
        self.assertEqual(len(self.pedir("/v1/contratos")[1]["contratos"]), 60)

    def test_solo_cuota_con_fuga_termina_con_codigo_2(self):
        config = json.loads((self.dir / "servicio.json").read_text())
        del config["contrato"]
        (self.dir / "solo_cuota.json").write_text(json.dumps(config))
        with unittest.mock.patch.dict(os.environ, {"MODELO_API_KEY": CLAVE}), contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(sv.main(["--config", str(self.dir / "solo_cuota.json"), "--puerto", "0"]), 2)


class EntradaInvalida(Base):
    def reescribir(self, nombre, cambio):
        df = pd.read_csv(self.dir / nombre)
        cambio(df).to_csv(self.dir / nombre, index=False)

    def test_cuotas_de_contratos_ausentes_en_el_nivel_contrato(self):
        self.reescribir("predicciones_contrato.csv", lambda df: df.iloc[1:])
        self.reiniciar()
        _, h = self.pedir("/health")
        self.assertEqual(h["niveles"]["cuota"], {"disponible": False, "motivo": "entrada_invalida"})
        self.assertEqual(h["niveles"]["contrato"]["total"], 59)

    def test_predicciones_fuera_de_rango_dejan_el_nivel_no_disponible(self):
        def mala(df):
            df.loc[0, "probabilidad"] = 1.5
            return df

        self.reescribir("predicciones_cuota.csv", mala)
        self.reiniciar()
        self.assertEqual(self.pedir("/health")[1]["niveles"]["cuota"], {"disponible": False, "motivo": "entrada_invalida"})
        self.assertEqual(self.pedir("/v1/predict-cuotas", "POST", {**PC, "cuotas": [{"id_cuota": "x", "id_contrato": "y", "fecha_vencimiento": "2026-07-01"}]})[1], {"error": "entrada_invalida"})
        self.assertEqual(self.pedir("/v1/predict", "POST", {**P, "contratos": self.ids(1)})[0], 200)

    def test_sin_niveles_usables_termina_con_codigo_1(self):
        (self.dir / "predicciones_contrato.csv").write_text("id_contrato,probabilidad\nDEMO-P001,2\n")
        config = json.loads((self.dir / "servicio.json").read_text())
        del config["cuota"]
        (self.dir / "solo_contrato.json").write_text(json.dumps(config))
        with unittest.mock.patch.dict(os.environ, {"MODELO_API_KEY": CLAVE}), contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(sv.main(["--config", str(self.dir / "solo_contrato.json"), "--puerto", "0"]), 1)

    def test_configuracion_invalida(self):
        for cambio in ({"modelo_usa_gps": "si"}, {"extra": 1}, {"version": ""}, {"umbral_dias": 0}):
            config = {**json.loads((self.dir / "servicio.json").read_text()), **cambio}
            (self.dir / "mala.json").write_text(json.dumps(config))
            with unittest.mock.patch.dict(os.environ, {"MODELO_API_KEY": CLAVE}), contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(sv.main(["--config", str(self.dir / "mala.json"), "--puerto", "0"]), 1)


class PerfilNotebook(Base):
    perfil_datos = "notebook"

    def test_ambos_niveles_disponibles_y_config_con_perfil(self):
        config = json.loads((self.dir / "servicio.json").read_text())
        self.assertEqual((config["perfil"], config["cuota"]["gps_hasta"]), ("notebook", "2026-06-22"))
        _, h = self.pedir("/health")
        self.assertEqual(h["niveles"]["contrato"], {"disponible": True, "fecha_corte": "2026-06-15", "total": 60})
        self.assertEqual(h["niveles"]["cuota"], {"disponible": True, "fecha_corte": "2026-06-22", "total": 120})

    def test_predicciones_con_la_forma_acordada(self):
        estado, r = self.pedir("/v1/predict", "POST", {**P, "contratos": self.ids(6)})
        self.assertEqual(estado, 200)
        self.assertEqual(r["datos_hasta"], "2026-06-15")
        self.assertTrue(any(p["dias_con_senal"] is None or p["confianza"] == "baja" for p in r["predicciones"]))
        self.assertTrue(all(p["indicadores"]["pagos_evaluados"] == 4 for p in r["predicciones"]))
        pedidas = self.cuotas(12)
        estado, r = self.pedir("/v1/predict-cuotas", "POST", {**PC, "cuotas": pedidas})
        self.assertEqual(estado, 200)
        vence = {q["id_cuota"]: q["fecha_vencimiento"] for q in pedidas}
        for p in r["predicciones"]:
            self.assertLessEqual(p["datos_hasta"], "2026-06-22")
            self.assertLess(p["datos_hasta"], vence[p["id_cuota"]])
            self.assertIsNone(p["indicadores"]["uso_relativo"])

    def test_configuracion_de_perfil_invalida(self):
        base = json.loads((self.dir / "servicio.json").read_text())
        casos = []
        sin = json.loads(json.dumps(base))
        del sin["cuota"]["gps_hasta"]
        casos.append(sin)
        tarde = json.loads(json.dumps(base))
        tarde["cuota"]["gps_hasta"] = "2026-06-23"
        casos.append(tarde)
        mal = json.loads(json.dumps(base))
        mal["cuota"]["gps_hasta"] = "2026-6-1"
        casos.append(mal)
        casos.append({**base, "perfil": "otro"})
        sobra = json.loads(json.dumps(base))
        sobra["contrato"]["gps_hasta"] = "2026-06-15"
        casos.append(sobra)
        pipeline = json.loads(json.dumps(base))
        pipeline["perfil"] = "pipeline"
        casos.append(pipeline)
        for config in casos:
            (self.dir / "mala.json").write_text(json.dumps(config))
            with unittest.mock.patch.dict(os.environ, {"MODELO_API_KEY": CLAVE}), contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(sv.main(["--config", str(self.dir / "mala.json"), "--puerto", "0"]), 1)


class PerfilNotebookConFuga(Base):
    perfil_datos = "notebook"
    con_fuga = True

    def test_cuota_rechazada_y_contrato_publicado(self):
        _, h = self.pedir("/health")
        self.assertEqual(h["niveles"]["cuota"], {"disponible": False, "motivo": "fuga_temporal"})
        self.assertTrue(h["niveles"]["contrato"]["disponible"])
        self.assertEqual(self.pedir("/v1/cuotas"), (409, {"error": "fuga_temporal"}))


class Demo(unittest.TestCase):
    def test_determinista_y_con_variedad_de_motivos(self):
        with tempfile.TemporaryDirectory() as a, tempfile.TemporaryDirectory() as b:
            gd.generar(Path(a))
            gd.generar(Path(b))
            for nombre in ("predicciones_contrato.csv", "predicciones_cuota.csv", "servicio.json"):
                self.assertEqual((Path(a) / nombre).read_bytes(), (Path(b) / nombre).read_bytes())
            s = sv.cargar(Path(a) / "servicio.json", avisar=lambda m: None)
            self.assertEqual((s.contrato.total, s.cuota.total), (60, 120))
            self.assertTrue(all(c.startswith("DEMO-P") for c in s.contrato.predicciones))
            atraso = {c["dias_atraso"] for c in s.contrato.catalogo}
            self.assertTrue(any(x >= 7 for x in atraso) and any(1 <= x < 7 for x in atraso) and 0 in atraso)

    def test_demo_notebook_determinista_y_con_las_columnas_acordadas(self):
        with tempfile.TemporaryDirectory() as a, tempfile.TemporaryDirectory() as b:
            gd.generar(Path(a), perfil_datos="notebook")
            gd.generar(Path(b), perfil_datos="notebook")
            for nombre in ("predicciones_contrato.csv", "predicciones_cuota.csv", "servicio.json"):
                self.assertEqual((Path(a) / nombre).read_bytes(), (Path(b) / nombre).read_bytes())
            contrato = pd.read_parquet(Path(a) / "senales_contrato.parquet")
            cuota = pd.read_parquet(Path(a) / "senales_cuota.parquet")
            for c in ("id_contrato", "fecha_corte", "antiguedad_cuotas", "pct_senal_7", "ratio_km_7_vs_prev", "km_dia_prev"):
                self.assertIn(c, contrato.columns)
            for c in ("id_contrato", "n_cuota", "fecha_venc", "fecha_corte", "gps_dias", "gps_dias_con_senal", "gps_km_dia", "gps_silencio_max_h"):
                self.assertIn(c, cuota.columns)
            self.assertTrue(((cuota["fecha_corte"] < cuota["fecha_venc"]) & (cuota["fecha_corte"] <= pd.Timestamp("2026-06-22"))).all())
            fuga = Path(a) / "fuga"
            gd.generar(fuga, con_fuga=True, perfil_datos="notebook")
            self.assertTrue((pd.read_parquet(fuga / "senales_cuota.parquet")["fecha_corte"] > pd.Timestamp("2026-06-22")).all())

    def test_t_gps_de_cada_cuota_y_variante_con_fuga(self):
        with tempfile.TemporaryDirectory() as a, tempfile.TemporaryDirectory() as b:
            gd.generar(Path(a))
            gd.generar(Path(b), con_fuga=True)
            normal = pd.read_parquet(Path(a) / "features_cuota.parquet")
            self.assertTrue(((normal["T_gps"] - pd.Timestamp("2026-06-22")).dt.days <= 1).all())
            self.assertTrue((normal["T_gps"] <= normal["fecha_esp"]).all())
            self.assertEqual(pd.read_parquet(Path(b) / "features_cuota.parquet")["T_gps"].nunique(), 1)


if __name__ == "__main__":
    unittest.main()
