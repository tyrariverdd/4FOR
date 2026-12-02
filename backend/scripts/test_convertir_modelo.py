"""Pruebas del convertidor con datos inventados. Uso: python -m unittest scripts/test_convertir_modelo.py

Requiere pandas y pyarrow. No lee ningún dato real: todo se crea en una carpeta temporal.
"""

import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from datetime import date
from pathlib import Path

import pandas as pd

AQUI = Path(__file__).resolve().parent
sys.path.insert(0, str(AQUI))
import convertir_modelo as cm  # noqa: E402

SCRIPT = str(AQUI / "convertir_modelo.py")
CORTE = "2026-06-15"
IDS = ["ctr-a", "ctr-b", "ctr-c"]


def fila(contrato, n, esp, T=None, T_gps=None, **cambios):
    base = dict(
        contrato=contrato, n_cuota=n, fecha_esp=esp, T=T, T_gps=T_gps,
        pct_silencio=0.2, cambio_km=-0.3, dias_trab=4.0, km_rec=70.0,
        n_hist=6.0, nlate4=1.0, n7_4=1.0, n_abiertas=0.0, max_abierta=2.0, dias_sin_datos=0.0,
    )
    base.update(cambios)
    return base


def filas_base():
    nan = float("nan")
    return [
        fila("ctr-a", 1, "2026-06-20", "2026-06-14", "2026-06-15"),
        fila("ctr-a", 2, "2026-07-20", "2026-06-14", "2026-06-15", max_abierta=0.0),
        fila("ctr-b", 1, "2026-06-18", "2026-06-10", "2026-06-12", pct_silencio=0.9, cambio_km=nan, dias_trab=nan, km_rec=nan,
             n_hist=nan, nlate4=nan, n7_4=nan, n_abiertas=nan, max_abierta=nan, dias_sin_datos=8.0),
        fila("ctr-c", 1, "2026-06-25", "2026-06-14", "2026-06-15"),  # sin predicción: debe ignorarse
    ]


PREDS_CUOTA = [("ctr-a", 1, "2026-06-20", 0.61), ("ctr-a", 2, "2026-07-20", 0.12), ("ctr-b", 1, "2026-06-18", 0.9)]


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.salida = self.dir / "datos"

    def tearDown(self):
        self.tmp.cleanup()

    def features(self, filas, nombre="features.parquet", fechas=True):
        df = pd.DataFrame(filas)
        for c in ("fecha_esp", "T", "T_gps"):
            if fechas and c in df.columns:
                df[c] = pd.to_datetime(df[c])
        ruta = self.dir / nombre
        df.to_parquet(ruta)
        return str(ruta)

    def csv(self, encabezado, filas, nombre="predicciones.csv"):
        ruta = self.dir / nombre
        ruta.write_text("\n".join([",".join(encabezado)] + [",".join(str(x) for x in f) for f in filas]) + "\n", encoding="utf-8")
        return str(ruta)

    def args(self, features, preds, nivel="cuota", gps="si", extra=()):
        return [
            "--features", features, "--predicciones", preds, "--nivel", nivel, "--fecha-corte", CORTE,
            "--modelo-usa-gps", gps, "--version", "v-prueba", "--salida", str(self.salida), *extra,
        ]

    def correr(self, argv):
        r = subprocess.run([sys.executable, SCRIPT, *argv], capture_output=True, text=True, encoding="utf-8")
        return r

    def caso_cuota(self, filas=None, preds=None, gps="si", extra=()):
        f = self.features(filas if filas is not None else filas_base())
        p = self.csv(["id_contrato", "n_cuota", "fecha_vencimiento", "probabilidad"], preds if preds is not None else PREDS_CUOTA)
        return self.correr(self.args(f, p, "cuota", gps, extra))

    def leer(self, nombre):
        return json.loads((self.salida / nombre).read_text(encoding="utf-8"))

    def sin_ids(self, r):
        texto = r.stdout + r.stderr
        for i in IDS:
            self.assertNotIn(i, texto)
        self.assertNotIn("0.61", texto)

    def sin_archivos(self):
        self.assertEqual(list(self.salida.glob("*")) if self.salida.exists() else [], [])

    def en_proceso(self, argv):
        p = cm.crear_parser()
        a = p.parse_args(argv)
        cm.validar_argumentos(p, a)
        return cm.construir(a)


class NivelCuota(Base):
    def test_convierte_indicadores_evidencias_y_contratos(self):
        r = self.caso_cuota()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.sin_ids(r)
        self.assertEqual(sorted(p.name for p in self.salida.iterdir()), ["contratos.json", "corrida_cuota.json", "cuotas.json"])
        self.assertIn("Cuotas: 3", r.stdout)
        self.assertIn("Contratos: 2", r.stdout)
        self.assertIn("Filas de features sin usar: 1", r.stdout)

        corrida = self.leer("corrida_cuota.json")
        self.assertEqual(set(corrida), {"fecha_corte", "nivel", "archivo"})
        self.assertEqual((corrida["nivel"], corrida["fecha_corte"]), ("cuota", CORTE))
        archivo = corrida["archivo"]
        self.assertEqual(set(archivo), {"modelo_id", "version", "fecha_corte", "umbral_dias", "predicciones"})
        self.assertEqual((archivo["modelo_id"], archivo["version"], archivo["umbral_dias"]), ("pipeline", "v-prueba", 7))
        p = {x["id_cuota"]: x for x in archivo["predicciones"]}
        self.assertEqual(list(p), ["ctr-a-C1", "ctr-a-C2", "ctr-b-C1"])
        a1 = p["ctr-a-C1"]
        self.assertEqual(set(a1), {"id_cuota", "id_contrato", "probabilidad", "confianza", "dias_con_senal", "evidencias", "indicadores", "datos_hasta"})
        self.assertNotIn("motivo", a1)
        self.assertEqual(a1["probabilidad"], 0.61)
        self.assertEqual((a1["confianza"], a1["dias_con_senal"], a1["datos_hasta"]), ("alta", 6, "2026-06-14"))
        self.assertEqual(
            a1["indicadores"],
            {"dias_observados": 7, "dias_sin_movimiento": None, "uso_relativo": 0.7, "pagos_a_tiempo": 3, "pagos_evaluados": 4, "variacion_dias_pago": None},
        )
        self.assertEqual(
            a1["evidencias"],
            [
                {"senal": "dias_trabajados_7d", "valor": 4.0, "unidad": "dias"},
                {"senal": "km_por_dia", "valor": 70.0, "habitual": 100.0, "unidad": "km"},
                {"senal": "cuotas_con_atraso_4", "valor": 1.0, "unidad": "cuotas"},
                {"senal": "dias_atraso_mayor", "valor": 2.0, "unidad": "dias"},
            ],
        )
        # Los ceros de cuotas y atraso no se envían.
        self.assertNotIn("dias_atraso_mayor", [e["senal"] for e in p["ctr-a-C2"]["evidencias"]])

        contratos = {c["id_contrato"]: c for c in self.leer("contratos.json")["contratos"]}
        self.assertEqual(list(contratos), ["ctr-a", "ctr-b"])
        self.assertEqual(contratos["ctr-a"], {"id_contrato": "ctr-a", "producto": None, "modelo_rastreador": None, "fecha_estado": "2026-06-14", "dias_atraso": 2})
        self.assertEqual(contratos["ctr-b"]["fecha_estado"], "2026-06-10")
        self.assertEqual(contratos["ctr-b"]["dias_atraso"], 0)

        cuotas = self.leer("cuotas.json")["cuotas"]
        self.assertEqual(cuotas[0], {"id_cuota": "ctr-a-C1", "id_contrato": "ctr-a", "n_cuota": 1, "fecha_vencimiento": "2026-06-20", "estado": "pendiente"})
        self.assertEqual([c["id_cuota"] for c in cuotas], ["ctr-a-C1", "ctr-a-C2", "ctr-b-C1"])

    def test_nan_es_null_y_dias_sin_datos_borra_la_cobertura(self):
        r = self.caso_cuota()
        self.assertEqual(r.returncode, 0, r.stderr)
        b = next(x for x in self.leer("corrida_cuota.json")["archivo"]["predicciones"] if x["id_cuota"] == "ctr-b-C1")
        self.assertEqual(
            b["indicadores"],
            {"dias_observados": None, "dias_sin_movimiento": None, "uso_relativo": None, "pagos_a_tiempo": None, "pagos_evaluados": None, "variacion_dias_pago": None},
        )
        self.assertIsNone(b["dias_con_senal"])
        self.assertEqual(b["confianza"], "baja")
        self.assertEqual(b["evidencias"], [])
        self.assertEqual(b["datos_hasta"], "2026-06-11")  # T_gps es exclusivo

    def test_columnas_ausentes_son_null(self):
        f = pd.DataFrame(filas_base()).loc[:, ["contrato", "n_cuota", "T", "pct_silencio"]]
        f.loc[:, "T"] = pd.to_datetime(f["T"])
        ruta = self.dir / "min.parquet"
        f.to_parquet(ruta)
        p = self.csv(["id_contrato", "n_cuota", "fecha_vencimiento", "probabilidad"], PREDS_CUOTA[:1])
        r = self.correr(self.args(str(ruta), p))
        self.assertEqual(r.returncode, 0, r.stderr)
        x = self.leer("corrida_cuota.json")["archivo"]["predicciones"][0]
        self.assertEqual(x["indicadores"]["pagos_evaluados"], None)
        self.assertEqual(x["indicadores"]["uso_relativo"], None)
        self.assertEqual(x["indicadores"]["dias_observados"], 7)
        self.assertEqual(x["evidencias"], [])

    def test_fuga_de_gps_con_modelo_que_lo_usa_se_declara_y_se_rechaza(self):
        filas = filas_base()
        filas[0]["T_gps"] = pd.Timestamp("2026-06-21")  # GPS hasta el 06-20 = vencimiento
        # La fecha verdadera queda declarada, aunque sea inválida.
        res = self.en_proceso(self.args(self.features(filas), self.csv(["id_contrato", "n_cuota", "fecha_vencimiento", "probabilidad"], PREDS_CUOTA)))
        declaradas = {x["id_cuota"]: x["datos_hasta"] for x in res.corrida["archivo"]["predicciones"]}
        self.assertEqual(declaradas["ctr-a-C1"], "2026-06-20")
        self.assertEqual(res.fugas, 1)
        r = self.caso_cuota(filas)
        self.assertEqual(r.returncode, 2)
        self.assertIn("1 filas", r.stderr)
        self.sin_ids(r)
        self.sin_archivos()

    def test_fuga_de_pagos_y_posterior_a_la_fecha_de_corte(self):
        for gps in ("si", "no"):
            filas = filas_base()
            filas[0]["T"] = pd.Timestamp("2026-06-20")  # llega al vencimiento
            r = self.caso_cuota(filas, gps=gps)
            self.assertEqual(r.returncode, 2, gps)
            self.sin_archivos()
        filas = filas_base()
        filas[1]["T"] = pd.Timestamp("2026-06-16")  # posterior al corte aunque falte para el vencimiento
        filas[2]["T"] = pd.Timestamp("2026-06-16")
        r = self.caso_cuota(filas)
        self.assertEqual(r.returncode, 2)
        self.assertIn("2 filas", r.stderr)
        self.sin_archivos()

    def test_sin_gps_descarta_lo_de_gps_y_usa_t(self):
        filas = filas_base()
        filas[0]["T_gps"] = pd.Timestamp("2026-06-21")
        r = self.caso_cuota(filas, gps="no")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("Filas con GPS descartado: 1", r.stdout)
        p = {x["id_cuota"]: x for x in self.leer("corrida_cuota.json")["archivo"]["predicciones"]}
        a1 = p["ctr-a-C1"]
        self.assertEqual(a1["datos_hasta"], "2026-06-14")
        self.assertEqual((a1["dias_con_senal"], a1["confianza"]), (None, "baja"))
        ind = a1["indicadores"]
        self.assertEqual((ind["dias_observados"], ind["uso_relativo"]), (None, None))
        # Los pagos se conservan.
        self.assertEqual((ind["pagos_evaluados"], ind["pagos_a_tiempo"]), (4, 3))
        self.assertEqual([e["senal"] for e in a1["evidencias"]], ["cuotas_con_atraso_4", "dias_atraso_mayor"])
        # Una fila sin exceso de GPS conserva sus indicadores.
        self.assertEqual(p["ctr-a-C2"]["dias_con_senal"], 6)

    def test_sin_gps_y_gps_corto_no_se_descarta(self):
        r = self.caso_cuota(gps="no")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("Filas con GPS descartado: 0", r.stdout)

    def test_duplicados_en_features_y_en_predicciones(self):
        self.assertEqual(self.caso_cuota(filas=filas_base() + [filas_base()[0]]).returncode, 1)
        self.sin_archivos()
        r = self.caso_cuota(preds=PREDS_CUOTA + [PREDS_CUOTA[0]])
        self.assertEqual(r.returncode, 1)
        self.sin_ids(r)
        self.sin_archivos()

    def test_columnas_faltantes(self):
        sin_n = [{k: v for k, v in f.items() if k != "n_cuota"} for f in filas_base()]
        r = self.caso_cuota(filas=sin_n)
        self.assertEqual(r.returncode, 1)
        self.assertIn("n_cuota", r.stderr)
        f = self.features(filas_base())
        for faltante in ("probabilidad", "fecha_vencimiento", "n_cuota", "id_contrato"):
            cols = [c for c in ("id_contrato", "n_cuota", "fecha_vencimiento", "probabilidad") if c != faltante]
            completa = {"id_contrato": "ctr-a", "n_cuota": 1, "fecha_vencimiento": "2026-06-20", "probabilidad": 0.5}
            p = self.csv(cols, [[completa[c] for c in cols]])
            r = self.correr(self.args(f, p))
            self.assertEqual(r.returncode, 1, faltante)
            self.assertIn(faltante, r.stderr)
        self.sin_archivos()

    def test_claves_que_no_coinciden(self):
        r = self.caso_cuota(preds=PREDS_CUOTA + [("ctr-c", 7, "2026-06-30", 0.3)])
        self.assertEqual(r.returncode, 1)
        self.assertIn("1 cuotas", r.stderr)
        self.sin_ids(r)
        self.sin_archivos()

    def test_probabilidad_invalida(self):
        for malo in ("", "abc", "1.5", "-0.1", "nan"):
            r = self.caso_cuota(preds=[("ctr-a", 1, "2026-06-20", malo)])
            self.assertEqual(r.returncode, 1, malo)
            self.assertNotIn(malo or "x@", r.stdout)
        self.sin_archivos()

    def test_fechas_e_ids_invalidos(self):
        self.assertEqual(self.caso_cuota(preds=[("ctr-a", 1, "2026-02-31", 0.5)]).returncode, 1)
        self.assertEqual(self.caso_cuota(preds=[("ctr-a", 1, "", 0.5)]).returncode, 1)
        filas = filas_base()
        filas[0]["T"] = "no es fecha"  # texto en una columna de fechas
        r = self.correr(self.args(self.features(filas, fechas=False), self.csv(["id_contrato", "n_cuota", "fecha_vencimiento", "probabilidad"], PREDS_CUOTA)))
        self.assertEqual(r.returncode, 1)
        self.assertIn("fechas inválidas", r.stderr)
        self.sin_ids(r)
        self.assertEqual(self.caso_cuota(preds=[("ctr a", 1, "2026-06-20", 0.5)]).returncode, 1)
        self.assertEqual(self.caso_cuota(preds=[("ctr-a", 0, "2026-06-20", 0.5)]).returncode, 1)
        self.assertEqual(self.caso_cuota(preds=[("ctr-a", 1.5, "2026-06-20", 0.5)]).returncode, 1)
        largo = "x" * 65
        filas = filas_base()
        filas[0]["contrato"] = largo
        self.assertEqual(self.caso_cuota(filas=filas, preds=[(largo, 1, "2026-06-20", 0.5)]).returncode, 1)
        self.sin_archivos()

    def test_cuota_sin_fecha_de_datos_falla(self):
        filas = filas_base()
        filas[0].update(T=None, T_gps=None, pct_silencio=float("nan"), cambio_km=float("nan"), dias_trab=float("nan"), km_rec=float("nan"), dias_sin_datos=float("nan"))
        self.assertEqual(self.caso_cuota(filas=filas).returncode, 1)

    def test_prefijo_demo_es_estable_y_consistente(self):
        r = self.caso_cuota(extra=["--prefijo-demo", "DEMO"])
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("no anonimiza", r.stderr)
        ids = [x["id_cuota"] for x in self.leer("corrida_cuota.json")["archivo"]["predicciones"]]
        self.assertEqual(ids, ["DEMO-0001-C1", "DEMO-0001-C2", "DEMO-0002-C1"])
        self.assertEqual([c["id_contrato"] for c in self.leer("contratos.json")["contratos"]], ["DEMO-0001", "DEMO-0002"])
        self.assertEqual([c["id_cuota"] for c in self.leer("cuotas.json")["cuotas"]], ids)
        # El mapa sale de todos los contratos de features, así el nivel contrato nombra igual.
        f = self.features(filas_base())
        p = self.csv(["id_contrato", "probabilidad"], [("ctr-b", 0.4), ("ctr-c", 0.2)], "contrato.csv")
        r = self.correr(self.args(f, p, "contrato", "si", ["--prefijo-demo", "DEMO"]))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual([c["id_contrato"] for c in self.leer("contratos.json")["contratos"]], ["DEMO-0002", "DEMO-0003"])

    def test_columnas_configurables(self):
        filas = [{("ctr" if k == "contrato" else "nc" if k == "n_cuota" else "esp" if k == "fecha_esp" else k): v for k, v in f.items()} for f in filas_base()]
        f = self.features(filas)
        p = self.csv(["cto", "nc2", "venc", "probabilidad"], [(a, b, c, d) for a, b, c, d in PREDS_CUOTA])
        r = self.correr(self.args(f, p, extra=["--features-col-contrato", "ctr", "--features-col-cuota", "nc", "--features-col-fecha", "esp",
                                               "--col-contrato", "cto", "--col-cuota", "nc2", "--col-fecha", "venc",
                                               "--modelo-id", "otro", "--umbral-dias", "5"]))
        self.assertEqual(r.returncode, 0, r.stderr)
        archivo = self.leer("corrida_cuota.json")["archivo"]
        self.assertEqual((archivo["modelo_id"], archivo["umbral_dias"]), ("otro", 5))
        self.assertEqual(len(archivo["predicciones"]), 3)

    def test_columnas_de_cuota_no_existen_en_nivel_contrato(self):
        f = self.features(filas_base())
        p = self.csv(["id_contrato", "probabilidad"], [("ctr-a", 0.5)])
        self.assertEqual(self.correr(self.args(f, p, "contrato", "si", ["--col-cuota", "x"])).returncode, 1)

    def test_argumentos_invalidos_salen_con_codigo_1(self):
        self.assertEqual(self.correr(["--nivel", "cuota"]).returncode, 1)
        f = self.features(filas_base())
        p = self.csv(["id_contrato", "n_cuota", "fecha_vencimiento", "probabilidad"], PREDS_CUOTA)
        base = self.args(f, p)
        self.assertEqual(self.correr(base + ["--modelo-id", ""]).returncode, 1)
        malo = [("2026-6-15", "--fecha-corte"), ("2026-02-30", "--fecha-corte")]
        for valor, opcion in malo:
            argv = list(base)
            argv[argv.index(opcion) + 1] = valor
            self.assertEqual(self.correr(argv).returncode, 1, valor)
        self.assertEqual(self.correr(self.args(str(self.dir / "no_existe.parquet"), p)).returncode, 1)

    def test_el_json_no_trae_valores_que_la_api_rechaza(self):
        r = self.caso_cuota()
        self.assertEqual(r.returncode, 0, r.stderr)
        texto = (self.salida / "corrida_cuota.json").read_text(encoding="utf-8")
        for malo in ("NaN", "Infinity"):
            self.assertNotIn(malo, texto)
        for x in json.loads(texto)["archivo"]["predicciones"]:
            self.assertLessEqual(len(x["evidencias"]), 10)
            if x["dias_con_senal"] is not None:
                self.assertLessEqual(x["dias_con_senal"], x["indicadores"]["dias_observados"])
            ind = x["indicadores"]
            if ind["pagos_a_tiempo"] is not None:
                self.assertLessEqual(ind["pagos_a_tiempo"], ind["pagos_evaluados"])


class NivelContrato(Base):
    def caso(self, filas, preds, gps="si", extra=()):
        f = self.features(filas)
        p = self.csv(["id_contrato", "probabilidad"], preds)
        return self.correr(self.args(f, p, "contrato", gps, extra))

    def test_usa_la_cuota_mas_proxima_y_el_maximo_de_datos(self):
        filas = [
            fila("ctr-a", 2, "2026-07-20", "2026-06-15", "2026-06-16", pct_silencio=0.0, max_abierta=9.0),
            fila("ctr-a", 1, "2026-06-20", "2026-06-12", "2026-06-13", pct_silencio=0.5, max_abierta=3.0),
            fila("ctr-b", 1, "2026-06-18", "2026-06-10", "2026-06-12", pct_silencio=0.9, dias_sin_datos=8.0),
            fila("ctr-c", 1, "2026-06-25", "2026-06-14", "2026-06-15"),
        ]
        r = self.caso(filas, [("ctr-a", 0.7), ("ctr-b", 0.2)])
        self.assertEqual(r.returncode, 0, r.stderr)
        self.sin_ids(r)
        self.assertEqual(sorted(p.name for p in self.salida.iterdir()), ["contratos.json", "corrida_contrato.json"])
        archivo = self.leer("corrida_contrato.json")["archivo"]
        self.assertEqual(set(archivo), {"modelo_id", "version", "fecha_corte", "umbral_dias", "ventana_dias", "datos_hasta", "predicciones"})
        self.assertEqual((archivo["ventana_dias"], archivo["datos_hasta"]), (14, "2026-06-12"))
        a, b = archivo["predicciones"]
        self.assertEqual((a["id_contrato"], b["id_contrato"]), ("ctr-a", "ctr-b"))
        self.assertNotIn("id_cuota", a)
        self.assertNotIn("datos_hasta", a)
        # Indicadores de la cuota 1 (la más próxima): pct_silencio 0.5.
        self.assertEqual((a["dias_con_senal"], a["confianza"]), (4, "baja"))
        self.assertEqual(a["indicadores"]["dias_observados"], 7)
        c = {x["id_contrato"]: x for x in self.leer("contratos.json")["contratos"]}
        # T más reciente de todas sus filas (06-15); dias_atraso de la fila elegida.
        self.assertEqual((c["ctr-a"]["fecha_estado"], c["ctr-a"]["dias_atraso"]), ("2026-06-15", 3))
        self.assertEqual(set(c), {"ctr-a", "ctr-b"})

    def test_varias_filas_sin_fecha_para_elegir_falla(self):
        filas = [{k: v for k, v in f.items() if k != "fecha_esp"} for f in filas_base()]
        r = self.caso(filas, [("ctr-a", 0.7)])
        self.assertEqual(r.returncode, 1)
        self.sin_archivos()
        # Con una sola fila por contrato la fecha no hace falta.
        unica = [{k: v for k, v in f.items() if k != "fecha_esp"} for f in filas_base() if f["contrato"] != "ctr-a"]
        self.assertEqual(self.caso(unica, [("ctr-b", 0.7)]).returncode, 0)

    def test_misma_cuota_mas_proxima_duplicada_falla(self):
        filas = [fila("ctr-a", 1, "2026-06-20", "2026-06-14", "2026-06-15"), fila("ctr-a", 2, "2026-06-20", "2026-06-14", "2026-06-15")]
        self.assertEqual(self.caso(filas, [("ctr-a", 0.7)]).returncode, 1)

    def test_contratos_de_predicciones_deben_estar_en_features_y_sobran_los_demas(self):
        r = self.caso(filas_base(), [("ctr-a", 0.7), ("ctr-z", 0.1)])
        self.assertEqual(r.returncode, 1)
        self.assertIn("1 contratos", r.stderr)
        self.assertNotIn("ctr-z", r.stderr)
        self.assertEqual(self.caso(filas_base(), [("ctr-b", 0.7)]).returncode, 0)
        self.assertIn("Contratos: 1", self.correr(self.args(self.features(filas_base()), self.csv(["id_contrato", "probabilidad"], [("ctr-b", 0.7)]), "contrato")).stdout)

    def test_duplicados_y_probabilidad(self):
        self.assertEqual(self.caso(filas_base(), [("ctr-a", 0.7), ("ctr-a", 0.2)]).returncode, 1)
        self.assertEqual(self.caso(filas_base(), [("ctr-a", 7)]).returncode, 1)
        self.assertEqual(self.caso(filas_base(), [("ctr-a", "")]).returncode, 1)
        self.sin_archivos()

    def test_fuga_contra_la_fecha_de_corte(self):
        filas = [fila("ctr-a", 1, "2026-06-20", "2026-06-16", "2026-06-10")]
        for gps in ("si", "no"):
            r = self.caso(filas, [("ctr-a", 0.7)], gps)
            self.assertEqual(r.returncode, 2)
            self.sin_ids(r)
        self.sin_archivos()
        # El GPS que llega después del corte se declara con "si" y se descarta con "no".
        filas = [fila("ctr-a", 1, "2026-06-20", "2026-06-14", "2026-06-18")]
        res = self.en_proceso(self.args(self.features(filas), self.csv(["id_contrato", "probabilidad"], [("ctr-a", 0.7)]), "contrato", "si"))
        self.assertEqual((res.corrida["archivo"]["datos_hasta"], res.fugas), ("2026-06-17", 1))
        r = self.caso(filas, [("ctr-a", 0.7)], "no")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.leer("corrida_contrato.json")["archivo"]["datos_hasta"], "2026-06-14")

    def test_gps_justo_en_el_corte_no_es_fuga(self):
        filas = [fila("ctr-a", 1, "2026-06-20", "2026-06-14", "2026-06-16")]  # GPS hasta el 06-15 inclusive
        r = self.caso(filas, [("ctr-a", 0.7)])
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.leer("corrida_contrato.json")["archivo"]["datos_hasta"], "2026-06-15")


NAN = float("nan")


def pagos(**cambios):
    base = dict(
        antiguedad_cuotas=6.0, atraso_actual=3.0, n_cuotas_abiertas=1.0, atraso_ultima=2.0, atraso_prom_4=1.5,
        pct_atraso_u_hist=0.2, pct_atraso_1_hist=0.25, racha_puntual=2.0,
    )
    base.update(cambios)
    return base


def fila_contrato(contrato, corte="2026-06-14", **cambios):
    base = dict(
        id_contrato=contrato, fecha_corte=corte, **pagos(), km_dia_7=70.0, km_dia_prev=100.0, dias_trab_7=4.0,
        pct_senal_7=0.7, ratio_km_7_vs_prev=0.7,
    )
    base.update(cambios)
    return base


def fila_cuota(contrato, n, venc, corte="2026-06-14", **cambios):
    base = dict(
        id_contrato=contrato, n_cuota=n, fecha_venc=venc, fecha_corte=corte, **pagos(),
        gps_dias=7.0, gps_dias_con_senal=6.0, gps_km_dia=55.0, gps_silencio_max_h=5.0,
    )
    base.update(cambios)
    return base


FECHAS_NB = ("fecha_corte", "fecha_venc")
PREDS_NB = [("ctr-a", 1, "2026-06-20", 0.61), ("ctr-a", 2, "2026-07-20", 0.12), ("ctr-b", 1, "2026-06-18", 0.9)]


class PerfilNotebook(Base):
    def tabla(self, filas, nombre="senales.parquet"):
        df = pd.DataFrame(filas)
        for c in FECHAS_NB:
            if c in df.columns:
                df[c] = pd.to_datetime(df[c])
        ruta = self.dir / nombre
        df.to_parquet(ruta)
        return str(ruta)

    def cuota(self, filas=None, preds=None, gps="si", extra=("--gps-hasta", CORTE)):
        filas = filas if filas is not None else [
            fila_cuota("ctr-a", 1, "2026-06-20"),
            fila_cuota("ctr-a", 2, "2026-07-20"),
            fila_cuota("ctr-b", 1, "2026-06-18", gps_dias=0.0, gps_dias_con_senal=NAN, gps_km_dia=NAN, gps_silencio_max_h=NAN),
            fila_cuota("ctr-c", 1, "2026-06-25"),
        ]
        p = self.csv(["id_contrato", "n_cuota", "fecha_vencimiento", "probabilidad"], preds if preds is not None else PREDS_NB)
        return self.correr(self.args(self.tabla(filas), p, "cuota", gps, ["--perfil", "notebook", *extra]))

    def contrato(self, filas, preds, gps="si", extra=()):
        p = self.csv(["id_contrato", "probabilidad"], preds)
        return self.correr(self.args(self.tabla(filas), p, "contrato", gps, ["--perfil", "notebook", *extra]))

    def test_cuota_mapea_indicadores_evidencias_y_fechas(self):
        r = self.cuota()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.sin_ids(r)
        p = {x["id_cuota"]: x for x in self.leer("corrida_cuota.json")["archivo"]["predicciones"]}
        a = p["ctr-a-C1"]
        self.assertEqual((a["confianza"], a["dias_con_senal"], a["datos_hasta"]), ("alta", 6, "2026-06-15"))
        self.assertEqual(
            a["indicadores"],
            {"dias_observados": 7, "dias_sin_movimiento": None, "uso_relativo": None, "pagos_a_tiempo": 3, "pagos_evaluados": 4, "variacion_dias_pago": None},
        )
        self.assertEqual(
            a["evidencias"],
            [
                {"senal": "km_por_dia", "valor": 55.0, "unidad": "km"},
                {"senal": "dias_con_senal", "valor": 6.0, "unidad": "dias"},
                {"senal": "dias_atraso_mayor", "valor": 3.0, "unidad": "dias"},
                {"senal": "cuotas_abiertas", "valor": 1.0, "unidad": "cuotas"},
                {"senal": "cuotas_puntuales_seguidas", "valor": 2.0, "unidad": "cuotas"},
            ],
        )
        # Vencimiento antes del último día de GPS: el GPS llega hasta la víspera.
        self.assertEqual(p["ctr-a-C2"]["datos_hasta"], "2026-06-15")
        # Sin GPS antes del vencimiento: la fecha de datos es la de pagos y la confianza, baja.
        b = p["ctr-b-C1"]
        self.assertEqual((b["datos_hasta"], b["confianza"], b["dias_con_senal"]), ("2026-06-14", "baja", None))
        self.assertEqual((b["indicadores"]["dias_observados"], b["indicadores"]["uso_relativo"]), (None, None))
        self.assertNotIn("km_por_dia", [e["senal"] for e in b["evidencias"]])
        self.assertEqual(b["indicadores"]["pagos_evaluados"], 4)
        contratos = {c["id_contrato"]: c for c in self.leer("contratos.json")["contratos"]}
        self.assertEqual(contratos["ctr-a"], {"id_contrato": "ctr-a", "producto": None, "modelo_rastreador": None, "fecha_estado": "2026-06-14", "dias_atraso": 3})
        self.assertIn("Filas de features sin usar: 1", r.stdout)

    def test_gps_hasta_limita_la_fecha_de_datos_de_la_cuota(self):
        r = self.cuota(extra=("--gps-hasta", "2026-06-10"))
        self.assertEqual(r.returncode, 0, r.stderr)
        p = {x["id_cuota"]: x for x in self.leer("corrida_cuota.json")["archivo"]["predicciones"]}
        self.assertEqual(p["ctr-a-C1"]["datos_hasta"], "2026-06-14")  # max(pagos, GPS): lo más reciente
        filas = [fila_cuota("ctr-a", 1, "2026-06-20", corte="2026-06-01")]
        r = self.cuota(filas, PREDS_NB[:1], extra=("--gps-hasta", "2026-06-10"))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.leer("corrida_cuota.json")["archivo"]["predicciones"][0]["datos_hasta"], "2026-06-10")
        filas = [fila_cuota("ctr-a", 1, "2026-06-12", corte="2026-06-01")]
        r = self.cuota(filas, [("ctr-a", 1, "2026-06-12", 0.5)])
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.leer("corrida_cuota.json")["archivo"]["predicciones"][0]["datos_hasta"], "2026-06-11")

    def test_gps_hasta_es_obligatorio_y_no_pasa_del_corte(self):
        self.assertEqual(self.cuota(extra=()).returncode, 1)
        self.assertEqual(self.cuota(extra=("--gps-hasta", "2026-06-16")).returncode, 1)
        self.assertEqual(self.cuota(extra=("--gps-hasta", "2026-6-1")).returncode, 1)
        self.sin_archivos()
        f = [fila_contrato("ctr-a")]
        self.assertEqual(self.contrato(f, [("ctr-a", 0.5)], extra=("--gps-hasta", CORTE)).returncode, 1)
        # El perfil pipeline no admite --gps-hasta.
        self.assertEqual(self.caso_cuota(extra=("--gps-hasta", CORTE)).returncode, 1)

    def test_fuga_en_cuota_por_pagos_y_por_corte(self):
        filas = [fila_cuota("ctr-a", 1, "2026-06-20", corte="2026-06-20")]  # los pagos llegan al vencimiento
        for gps in ("si", "no"):
            r = self.cuota(filas, PREDS_NB[:1], gps)
            self.assertEqual(r.returncode, 2, gps)
            self.sin_ids(r)
        filas = [fila_cuota("ctr-a", 1, "2026-06-25", corte="2026-06-16")]  # posterior a la fecha de corte
        self.assertEqual(self.cuota(filas, [("ctr-a", 1, "2026-06-25", 0.5)]).returncode, 2)
        self.sin_archivos()

    def test_cuota_conserva_el_gps_previo_al_vencimiento_con_ambos_modelos(self):
        # La ventana de GPS del notebook termina la víspera del vencimiento: es contexto válido aunque el modelo no use GPS.
        filas = [fila_cuota("ctr-a", 1, "2026-06-15", corte="2026-06-10")]
        preds = self.csv(["id_contrato", "n_cuota", "fecha_vencimiento", "probabilidad"], [("ctr-a", 1, "2026-06-15", 0.5)])
        for usa in ("no", "si"):
            res = self.en_proceso(self.args(self.tabla(filas), preds, "cuota", usa, ["--perfil", "notebook", "--gps-hasta", CORTE]))
            self.assertEqual((res.gps_descartado, res.fugas), (0, 0))
            x = res.corrida["archivo"]["predicciones"][0]
            self.assertEqual(x["datos_hasta"], "2026-06-14")
            self.assertIsNotNone(x["dias_con_senal"])

    def test_cuota_valores_nulos_y_acotados(self):
        filas = [
            fila_cuota("ctr-a", 1, "2026-06-20", gps_dias=5.0, gps_dias_con_senal=9.0, gps_km_dia=NAN, antiguedad_cuotas=NAN),
            fila_cuota("ctr-a", 2, "2026-07-20", gps_dias=5.0, gps_dias_con_senal=-2.0, pct_atraso_1_hist=NAN, atraso_actual=NAN, n_cuotas_abiertas=0.0, racha_puntual=0.0),
            fila_cuota("ctr-b", 1, "2026-06-18", antiguedad_cuotas=2.0, pct_atraso_1_hist=1.0),
        ]
        sin_columnas = {k: v for k, v in fila_cuota("ctr-c", 1, "2026-06-25").items() if not k.startswith("gps_")}
        r = self.cuota(filas + [sin_columnas], PREDS_NB + [("ctr-c", 1, "2026-06-25", 0.2)])
        self.assertEqual(r.returncode, 0, r.stderr)
        p = {x["id_cuota"]: x for x in self.leer("corrida_cuota.json")["archivo"]["predicciones"]}
        a1, a2, b, c = p["ctr-a-C1"], p["ctr-a-C2"], p["ctr-b-C1"], p["ctr-c-C1"]
        self.assertEqual((a1["dias_con_senal"], a1["indicadores"]["dias_observados"]), (5, 5))
        self.assertEqual((a1["indicadores"]["pagos_evaluados"], a1["indicadores"]["pagos_a_tiempo"]), (None, None))
        self.assertNotIn("km_por_dia", [e["senal"] for e in a1["evidencias"]])
        self.assertEqual((a2["dias_con_senal"], a2["confianza"]), (0, "baja"))
        self.assertEqual((a2["indicadores"]["pagos_evaluados"], a2["indicadores"]["pagos_a_tiempo"]), (4, None))
        self.assertEqual((b["indicadores"]["pagos_evaluados"], b["indicadores"]["pagos_a_tiempo"]), (2, 0))
        self.assertEqual((c["dias_con_senal"], c["datos_hasta"], c["indicadores"]["dias_observados"]), (None, "2026-06-14", None))
        texto = (self.salida / "corrida_cuota.json").read_text(encoding="utf-8")
        self.assertNotIn("NaN", texto)
        for x in p.values():
            self.assertLessEqual(len(x["evidencias"]), 10)

    def test_contrato_mapea_indicadores_y_fecha_de_datos(self):
        filas = [
            fila_contrato("ctr-a", corte="2026-06-15"),
            fila_contrato("ctr-b", corte="2026-06-12", pct_senal_7=NAN, ratio_km_7_vs_prev=NAN, km_dia_7=NAN, dias_trab_7=NAN, atraso_actual=0.0,
                          n_cuotas_abiertas=0.0, racha_puntual=0.0),
            fila_contrato("ctr-c", km_dia_prev=0.0, ratio_km_7_vs_prev=2.5),
        ]
        r = self.contrato(filas, [("ctr-a", 0.7), ("ctr-b", 0.2), ("ctr-c", 0.3)])
        self.assertEqual(r.returncode, 0, r.stderr)
        self.sin_ids(r)
        archivo = self.leer("corrida_contrato.json")["archivo"]
        self.assertEqual(archivo["datos_hasta"], "2026-06-15")
        a, b, c = archivo["predicciones"]
        self.assertNotIn("datos_hasta", a)
        self.assertEqual((a["confianza"], a["dias_con_senal"]), ("media", 5))
        self.assertEqual(
            a["indicadores"],
            {"dias_observados": 7, "dias_sin_movimiento": None, "uso_relativo": 0.7, "pagos_a_tiempo": 3, "pagos_evaluados": 4, "variacion_dias_pago": None},
        )
        self.assertEqual(
            a["evidencias"],
            [
                {"senal": "dias_trabajados_7d", "valor": 4.0, "unidad": "dias"},
                {"senal": "km_por_dia", "valor": 70.0, "habitual": 100.0, "unidad": "km"},
                {"senal": "dias_atraso_mayor", "valor": 3.0, "unidad": "dias"},
                {"senal": "cuotas_abiertas", "valor": 1.0, "unidad": "cuotas"},
                {"senal": "cuotas_puntuales_seguidas", "valor": 2.0, "unidad": "cuotas"},
            ],
        )
        self.assertEqual((b["dias_con_senal"], b["confianza"], b["evidencias"]), (None, "baja", []))
        self.assertEqual((b["indicadores"]["dias_observados"], b["indicadores"]["uso_relativo"]), (None, None))
        self.assertEqual(c["indicadores"]["uso_relativo"], 2.5)
        self.assertNotIn("habitual", c["evidencias"][1])
        contratos = {x["id_contrato"]: x for x in self.leer("contratos.json")["contratos"]}
        self.assertEqual((contratos["ctr-a"]["fecha_estado"], contratos["ctr-a"]["dias_atraso"]), ("2026-06-15", 3))

    def test_contrato_fuga_y_descarte_de_gps(self):
        filas = [fila_contrato("ctr-a", corte="2026-06-16")]
        for gps in ("si", "no"):
            r = self.contrato(filas, [("ctr-a", 0.5)], gps)
            self.assertEqual(r.returncode, 2, gps)
            self.sin_ids(r)
        self.sin_archivos()
        res = self.en_proceso(self.args(self.tabla(filas), self.csv(["id_contrato", "probabilidad"], [("ctr-a", 0.5)]), "contrato", "no", ["--perfil", "notebook"]))
        self.assertEqual((res.gps_descartado, res.fugas), (1, 1))

    def test_claves_configurables_y_validaciones(self):
        filas = [{("ctr" if k == "id_contrato" else "nc" if k == "n_cuota" else "venc" if k == "fecha_venc" else k): v for k, v in f.items()} for f in
                 [fila_cuota("ctr-a", 1, "2026-06-20")]]
        p = self.csv(["id_contrato", "n_cuota", "fecha_vencimiento", "probabilidad"], PREDS_NB[:1])
        r = self.correr(self.args(self.tabla(filas), p, extra=["--perfil", "notebook", "--gps-hasta", CORTE, "--features-col-contrato", "ctr",
                                                              "--features-col-cuota", "nc", "--features-col-fecha", "venc"]))
        self.assertEqual(r.returncode, 0, r.stderr)
        shutil.rmtree(self.salida)
        # Sin las claves por defecto del perfil, la columna falta.
        r = self.correr(self.args(self.tabla(filas), p, extra=["--perfil", "notebook", "--gps-hasta", CORTE]))
        self.assertEqual(r.returncode, 1)
        self.assertIn("id_contrato", r.stderr)
        # La cuota se busca por contrato, número y vencimiento.
        r = self.cuota(preds=[("ctr-a", 1, "2026-06-21", 0.5)])
        self.assertEqual(r.returncode, 1)
        self.assertIn("1 cuotas", r.stderr)
        # Filas duplicadas y fecha de corte vacía.
        self.assertEqual(self.cuota([fila_cuota("ctr-a", 1, "2026-06-20")] * 2, PREDS_NB[:1]).returncode, 1)
        self.assertEqual(self.cuota([fila_cuota("ctr-a", 1, "2026-06-20", corte=None)], PREDS_NB[:1]).returncode, 1)
        self.assertEqual(self.contrato([fila_contrato("ctr-a")] * 2, [("ctr-a", 0.5)]).returncode, 1)
        self.sin_archivos()

    def test_pipeline_sigue_siendo_el_perfil_por_defecto(self):
        explicito = self.caso_cuota(extra=["--perfil", "pipeline"])
        self.assertEqual(explicito.returncode, 0, explicito.stderr)
        primero = self.leer("corrida_cuota.json")
        otro = self.caso_cuota()
        self.assertEqual(otro.returncode, 0, otro.stderr)
        self.assertEqual(primero, self.leer("corrida_cuota.json"))


class Funciones(unittest.TestCase):
    def _fila(self, **cambios):
        base = {"T": None, "T_gps": None, **{c: None for c in cm.NUMERICAS}}
        base.update(cambios)
        return base

    def d(self, **cambios):
        return cm.derivar(self._fila(**cambios), date(2026, 6, 15), None, True)

    def test_confianza_por_cobertura(self):
        self.assertEqual(self.d(pct_silencio=0.2)["confianza"], "alta")
        self.assertEqual(self.d(pct_silencio=0.21)["confianza"], "media")
        self.assertEqual(self.d(pct_silencio=0.4)["confianza"], "media")
        self.assertEqual(self.d(pct_silencio=0.41)["confianza"], "baja")
        self.assertEqual(self.d()["confianza"], "baja")

    def test_dias_con_senal_y_uso_relativo(self):
        d = self.d(pct_silencio=0.5, cambio_km=-1.4)
        self.assertEqual((d["dias_con_senal"], d["indicadores"]["dias_observados"], d["indicadores"]["uso_relativo"]), (4, 7, 0.0))
        self.assertEqual(self.d(pct_silencio=1.0)["dias_con_senal"], 0)
        self.assertEqual(self.d(cambio_km=0.25)["indicadores"]["uso_relativo"], 1.25)

    def test_pagos(self):
        i = self.d(n_hist=2.0, nlate4=5.0)["indicadores"]
        self.assertEqual((i["pagos_evaluados"], i["pagos_a_tiempo"]), (2, 0))
        i = self.d(n_hist=9.0, nlate4=0.0)["indicadores"]
        self.assertEqual((i["pagos_evaluados"], i["pagos_a_tiempo"]), (4, 4))
        i = self.d(n_hist=9.0)["indicadores"]
        self.assertEqual((i["pagos_evaluados"], i["pagos_a_tiempo"]), (4, None))

    def test_habitual_solo_si_cambio_mayor_a_menos_uno(self):
        self.assertEqual(self.d(km_rec=10.0, cambio_km=-1.0)["evidencias"], [{"senal": "km_por_dia", "valor": 10.0, "unidad": "km"}])
        self.assertEqual(self.d(km_rec=10.0)["evidencias"], [{"senal": "km_por_dia", "valor": 10.0, "unidad": "km"}])
        self.assertEqual(self.d(km_rec=10.0, cambio_km=0.0)["evidencias"][0]["habitual"], 10.0)

    def test_evidencias_redondeadas_a_dos_decimales(self):
        e = self.d(dias_trab=2.3456, n_abiertas=0.004, n7_4=2.0)["evidencias"]
        self.assertEqual(e, [{"senal": "dias_trabajados_7d", "valor": 2.35, "unidad": "dias"}, {"senal": "cuotas_con_atraso_4", "valor": 2.0, "unidad": "cuotas"}])

    def test_valores_no_finitos_son_null(self):
        self.assertIsNone(cm.a_numero(float("inf"), "x"))
        self.assertIsNone(cm.a_numero(float("nan"), "x"))
        self.assertEqual(cm.atraso([{"max_abierta": None}]), 0)
        self.assertEqual(cm.atraso([{"max_abierta": -3.0}, {"max_abierta": None}]), 0)
        self.assertEqual(cm.atraso([{"max_abierta": 4.7}]), 4)


if __name__ == "__main__":
    unittest.main()
