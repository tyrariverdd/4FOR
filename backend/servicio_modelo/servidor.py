#!/usr/bin/env python3
"""Servicio local que publica por HTTP los resultados del pipeline por lotes con el contrato acordado con el backend.

Uso: python servicio_modelo/servidor.py --config datos/servicio.json [--puerto 8001]
Necesita la variable de entorno MODELO_API_KEY (12 caracteres o más); el backend la envía en el header x-api-key.
Escucha solo en 127.0.0.1. Carga todo al iniciar, con las mismas reglas del convertidor (scripts/convertir_modelo.py).
Un nivel con posible fuga temporal o entrada inválida queda no disponible sin tumbar al otro.
Nunca registra ids, cuerpos ni probabilidades: solo método, ruta fija y estado.
Códigos de salida: 0 normal, 1 entrada o configuración inválida, 2 posible fuga temporal (ningún nivel disponible).
Requiere Python 3.10 o superior, pandas y pyarrow.
"""

from __future__ import annotations

import argparse
import hmac
import json
import os
import sys
from argparse import Namespace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import convertir_modelo as cm  # noqa: E402

HOST = "127.0.0.1"
MAX_CUERPO = 1 << 20
MAX_DRENAR = 16 << 20
MAX_LOTE = 100
MIN_CLAVE = 12
NIVELES = ("contrato", "cuota")
CLAVES_GENERALES = {"perfil", "version", "modelo_id", "modelo_usa_gps", "umbral_dias", "ventana_dias", "contrato", "cuota"}
CLAVES_NIVEL = {"contrato": {"features", "predicciones", "fecha_corte", "col_contrato"}, "cuota": {"features", "predicciones", "fecha_corte", "col_contrato", "col_cuota", "col_fecha", "gps_hasta"}}
RUTAS = {"/health": "GET", "/v1/contratos": "GET", "/v1/cuotas": "GET", "/v1/predict": "POST", "/v1/predict-cuotas": "POST"}


class ErrorConfig(Exception):
    """Configuración inválida. El mensaje nunca lleva datos."""


class SinNiveles(Exception):
    def __init__(self, codigo: int):
        super().__init__("Ningún nivel quedó disponible")
        self.codigo = codigo


class Nivel:
    def __init__(self, nombre: str):
        self.nombre = nombre
        self.disponible = False
        self.motivo = "no_configurado"
        self.fecha_corte = None
        self.total = 0
        self.catalogo: list = []  # contratos (nivel contrato) o cuotas (nivel cuota)
        self.contratos_de_cuotas: list = []  # nivel cuota: contratos de sus cuotas, para el catálogo si falta el nivel contrato
        self.predicciones: dict = {}
        self.datos_hasta = None

    def fallar(self, motivo: str) -> None:
        self.disponible, self.motivo = False, motivo
        self.catalogo, self.contratos_de_cuotas, self.predicciones = [], [], {}


class Servicio:
    def __init__(self, general: dict):
        self.version = general["version"]
        self.modelo_id = general["modelo_id"]
        self.usa_gps = general["modelo_usa_gps"]
        self.umbral_dias = general["umbral_dias"]
        self.ventana_dias = general["ventana_dias"]
        self.contrato = Nivel("contrato")
        self.cuota = Nivel("cuota")

    def nivel(self, nombre: str) -> Nivel:
        return self.contrato if nombre == "contrato" else self.cuota

    def salud(self) -> dict:
        niveles = {}
        for n in NIVELES:
            x = self.nivel(n)
            niveles[n] = {"disponible": True, "fecha_corte": x.fecha_corte, "total": x.total} if x.disponible else {"disponible": False, "motivo": x.motivo}
        return {"estado": "ok", "modelo_id": self.modelo_id, "version": self.version, "niveles": niveles}


# ---------- Carga ----------
def entero(valor, nombre: str) -> int:
    if isinstance(valor, bool) or not isinstance(valor, int) or valor < 1:
        raise ErrorConfig(f"{nombre} debe ser un entero positivo")
    return valor


def texto(valor, nombre: str, maximo: int) -> str:
    if not isinstance(valor, str) or not 1 <= len(valor) <= maximo:
        raise ErrorConfig(f"{nombre} debe ser un texto de 1 a {maximo} caracteres")
    return valor


def leer_config(ruta: Path) -> tuple:
    try:
        crudo = json.loads(ruta.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raise ErrorConfig("No se pudo leer el archivo de configuración") from None
    if not isinstance(crudo, dict) or not CLAVES_GENERALES.issuperset(crudo):
        raise ErrorConfig("La configuración tiene claves desconocidas o no es un objeto")
    if not isinstance(crudo.get("modelo_usa_gps"), bool):
        raise ErrorConfig("modelo_usa_gps debe ser true o false")
    general = {
        "version": texto(crudo.get("version"), "version", 40),
        "modelo_id": texto(crudo.get("modelo_id"), "modelo_id", 60),
        "modelo_usa_gps": crudo["modelo_usa_gps"],
        "umbral_dias": entero(crudo.get("umbral_dias", 7), "umbral_dias"),
        "ventana_dias": entero(crudo.get("ventana_dias", 14), "ventana_dias"),
        "perfil": crudo.get("perfil", "pipeline"),
    }
    if general["perfil"] not in ("pipeline", "notebook"):
        raise ErrorConfig("perfil debe ser pipeline o notebook")
    niveles = {}
    for n in NIVELES:
        c = crudo.get(n)
        if c is None:
            continue
        if not isinstance(c, dict) or not CLAVES_NIVEL[n].issuperset(c):
            raise ErrorConfig(f"El nivel {n} tiene claves desconocidas o no es un objeto")
        for k in ("features", "predicciones", "fecha_corte"):
            texto(c.get(k), f"{n}.{k}", 400)
        try:
            cm.fecha_arg(c["fecha_corte"], f"{n}.fecha_corte")
        except cm.ErrorEntrada as e:
            raise ErrorConfig(str(e)) from None
        if n == "cuota" and general["perfil"] == "notebook":
            texto(c.get("gps_hasta"), "cuota.gps_hasta", 400)
            try:
                if cm.fecha_arg(c["gps_hasta"], "cuota.gps_hasta") > cm.fecha_arg(c["fecha_corte"], "cuota.fecha_corte"):
                    raise ErrorConfig("cuota.gps_hasta no puede ser posterior a cuota.fecha_corte")
            except cm.ErrorEntrada as e:
                raise ErrorConfig(str(e)) from None
        elif "gps_hasta" in c:
            raise ErrorConfig("gps_hasta solo existe en el nivel cuota con perfil notebook")
        niveles[n] = c
    if not niveles:
        raise ErrorConfig("Hace falta al menos un nivel (contrato o cuota)")
    return general, niveles


def argumentos(general: dict, nombre: str, c: dict, base: Path) -> Namespace:
    notebook = general["perfil"] == "notebook"
    a = Namespace(
        features=str(base / c["features"]), predicciones=str(base / c["predicciones"]), nivel=nombre, fecha_corte=c["fecha_corte"],
        modelo_usa_gps="si" if general["modelo_usa_gps"] else "no", version=general["version"], modelo_id=general["modelo_id"],
        umbral_dias=general["umbral_dias"], ventana_dias=general["ventana_dias"],
        col_contrato=c.get("col_contrato", "id_contrato"), col_cuota=c.get("col_cuota", "n_cuota"), col_fecha=c.get("col_fecha", "fecha_vencimiento"),
        features_col_contrato=None, features_col_cuota=None, features_col_fecha=None, prefijo_demo=None,
        perfil=general["perfil"], gps_hasta=c.get("gps_hasta") if notebook else None,
    )
    cm.resolver_columnas(a)
    return a


def cargar_nivel(nivel: Nivel, general: dict, c: dict, base: Path, avisar) -> None:
    """Deja el nivel disponible o con el motivo por el que no lo está."""
    if cm.pd is None:
        raise ErrorConfig("Falta instalar pandas y pyarrow (pip install pandas pyarrow)")
    nivel.fecha_corte = c["fecha_corte"]
    try:
        res = cm.construir(argumentos(general, nivel.nombre, c, base))
    except cm.ErrorEntrada as e:
        avisar(f"El nivel {nivel.nombre} no se cargó: {e}")
        return nivel.fallar("entrada_invalida")
    except Exception as e:  # el mensaje de pandas podría traer datos: solo se muestra el tipo
        avisar(f"El nivel {nivel.nombre} no se cargó: error inesperado ({type(e).__name__})")
        return nivel.fallar("entrada_invalida")
    if res.fugas:
        avisar(f"El nivel {nivel.nombre} se rechazó: posible fuga temporal en {res.fugas} filas")
        return nivel.fallar("fuga_temporal")
    archivo = res.corrida["archivo"]
    if nivel.nombre == "contrato":
        nivel.catalogo = res.contratos
        nivel.predicciones = {p["id_contrato"]: p for p in archivo["predicciones"]}
        nivel.datos_hasta = archivo.get("datos_hasta")
    else:
        nivel.catalogo = res.cuotas
        nivel.contratos_de_cuotas = res.contratos
        nivel.predicciones = {p["id_cuota"]: p for p in archivo["predicciones"]}
    nivel.total = len(nivel.predicciones)
    nivel.disponible, nivel.motivo = True, ""


def cargar(ruta_config, avisar=lambda m: print(m, file=sys.stderr)) -> Servicio:
    """Lee la configuración y los datos. Lanza ErrorConfig o SinNiveles (con el código de salida)."""
    ruta = Path(ruta_config).resolve()
    general, niveles = leer_config(ruta)
    s = Servicio(general)
    for n, c in niveles.items():
        cargar_nivel(s.nivel(n), general, c, ruta.parent, avisar)
    if s.contrato.disponible and s.cuota.disponible:
        sin_contrato = {q["id_contrato"] for q in s.cuota.catalogo} - set(s.contrato.predicciones)
        if sin_contrato:
            avisar(f"El nivel cuota se rechazó: {len(sin_contrato)} contratos de cuotas no están en el nivel contrato")
            s.cuota.fallar("entrada_invalida")
    if not (s.contrato.disponible or s.cuota.disponible):
        raise SinNiveles(2 if any(s.nivel(n).motivo == "fuga_temporal" for n in NIVELES) else 1)
    return s


# ---------- HTTP ----------
class Rechazo(Exception):
    def __init__(self, estado: int, codigo: str):
        self.estado, self.codigo = estado, codigo


def entero_json(v) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


class Manejador(BaseHTTPRequestHandler):
    server_version = "servicio-modelo"
    sys_version = ""
    timeout = 30

    # --- registros: nada de ids ni cuerpos ---
    def log_message(self, format, *args):  # noqa: A002
        pass

    def log_request(self, code="-", size="-"):
        ruta = getattr(self, "ruta_registro", "-")
        self.server.registro(f"{self.command} {ruta} {code}")

    # --- entrada ---
    def do_GET(self):
        self.atender("GET")

    def do_POST(self):
        self.atender("POST")

    do_PUT = do_DELETE = do_PATCH = do_HEAD = do_OPTIONS = lambda self: self.atender(self.command)

    def responder(self, estado: int, cuerpo: dict, extra: dict | None = None) -> None:
        datos = json.dumps(cuerpo, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")
        self.send_response(estado)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(datos)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(datos)
        self.close_connection = True

    def autorizado(self) -> bool:
        recibida = self.headers.get("x-api-key")
        return recibida is not None and hmac.compare_digest(recibida.encode("utf-8"), self.server.clave)

    def leer_cuerpo(self):
        largo = self.headers.get("Content-Length")
        if self.headers.get("Transfer-Encoding") or largo is None or not largo.isdigit():
            raise Rechazo(400, "json_invalido")
        largo = int(largo)
        if largo > MAX_CUERPO:
            # Se descarta lo que llegue para que el cliente reciba la respuesta y no un corte de conexión.
            restante = min(largo, MAX_DRENAR)
            while restante > 0:
                trozo = self.rfile.read(min(65536, restante))
                if not trozo:
                    break
                restante -= len(trozo)
            raise Rechazo(413, "cuerpo_muy_grande")
        crudo = self.rfile.read(largo)

        def constante(_):
            raise ValueError("constante no permitida")

        try:
            return json.loads(crudo.decode("utf-8"), parse_constant=constante)
        except (ValueError, RecursionError):
            raise Rechazo(400, "json_invalido") from None

    def atender(self, metodo: str) -> None:
        ruta = self.path.split("?", 1)[0]
        self.ruta_registro = ruta if ruta in RUTAS else "otra"
        try:
            if ruta != "/health" and not self.autorizado():
                raise Rechazo(401, "no_autorizado")
            if ruta not in RUTAS:
                raise Rechazo(404, "no_encontrado")
            if metodo != RUTAS[ruta]:
                raise Rechazo(405, "metodo_no_permitido")
            s = self.server.servicio
            if ruta == "/health":
                return self.responder(200, s.salud())
            if ruta in ("/v1/contratos", "/v1/cuotas"):
                return self.responder(200, self.catalogo(s, ruta))
            cuerpo = self.leer_cuerpo()
            nivel = s.contrato if ruta == "/v1/predict" else s.cuota
            if not nivel.disponible:
                raise Rechazo(409, nivel.motivo)
            self.responder(200, self.predecir_contratos(s, cuerpo) if nivel is s.contrato else self.predecir_cuotas(s, cuerpo))
        except Rechazo as r:
            extra = {"Allow": RUTAS[ruta]} if r.estado == 405 and ruta in RUTAS else None
            self.responder(r.estado, {"error": r.codigo}, extra)
        except Exception:  # nunca se devuelve el detalle: podría contener datos
            self.responder(500, {"error": "error_interno"})

    # --- rutas ---
    @staticmethod
    def catalogo(s: Servicio, ruta: str) -> dict:
        if ruta == "/v1/cuotas":
            if not s.cuota.disponible:
                raise Rechazo(409, s.cuota.motivo)
            return {"cuotas": s.cuota.catalogo}
        if s.contrato.disponible:
            return {"contratos": s.contrato.catalogo}
        if s.cuota.disponible:
            return {"contratos": s.cuota.contratos_de_cuotas}
        raise Rechazo(409, s.contrato.motivo)

    @staticmethod
    def exigir_parametros(s: Servicio, nivel: Nivel, d: dict, con_ventana: bool) -> None:
        valido = d["fecha_corte"] == nivel.fecha_corte and d["umbral_dias"] == s.umbral_dias and entero_json(d["umbral_dias"])
        if con_ventana:
            valido = valido and d["ventana_dias"] == s.ventana_dias and entero_json(d["ventana_dias"])
        if not valido:
            raise Rechazo(422, "parametros_no_soportados")

    @staticmethod
    def lista(d: dict, clave: str) -> list:
        x = d[clave]
        if not isinstance(x, list) or not 1 <= len(x) <= MAX_LOTE:
            raise Rechazo(422, "solicitud_invalida")
        return x

    def predecir_contratos(self, s: Servicio, d) -> dict:
        n = s.contrato
        if not isinstance(d, dict) or set(d) != {"fecha_corte", "umbral_dias", "ventana_dias", "contratos"}:
            raise Rechazo(422, "solicitud_invalida")
        ids = self.lista(d, "contratos")
        if not all(isinstance(i, str) for i in ids) or len(set(ids)) != len(ids):
            raise Rechazo(422, "solicitud_invalida")
        self.exigir_parametros(s, n, d, True)
        if any(i not in n.predicciones for i in ids):
            raise Rechazo(422, "ids_desconocidos")
        respuesta = {"modelo_id": s.modelo_id, "version": s.version, "fecha_corte": n.fecha_corte, "umbral_dias": s.umbral_dias, "ventana_dias": s.ventana_dias}
        if n.datos_hasta is not None:
            respuesta["datos_hasta"] = n.datos_hasta
        respuesta["predicciones"] = [n.predicciones[i] for i in ids]
        return respuesta

    def predecir_cuotas(self, s: Servicio, d) -> dict:
        n = s.cuota
        if not isinstance(d, dict) or set(d) != {"fecha_corte", "umbral_dias", "cuotas"}:
            raise Rechazo(422, "solicitud_invalida")
        pedidas = self.lista(d, "cuotas")
        forma = all(isinstance(q, dict) and set(q) == {"id_cuota", "id_contrato", "fecha_vencimiento"} and all(isinstance(v, str) for v in q.values()) for q in pedidas)
        if not forma or len({q["id_cuota"] for q in pedidas}) != len(pedidas):
            raise Rechazo(422, "solicitud_invalida")
        self.exigir_parametros(s, n, d, False)
        if any(q["id_cuota"] not in n.predicciones for q in pedidas):
            raise Rechazo(422, "ids_desconocidos")
        vencimientos = {c["id_cuota"]: c["fecha_vencimiento"] for c in n.catalogo}
        if any(n.predicciones[q["id_cuota"]]["id_contrato"] != q["id_contrato"] or vencimientos[q["id_cuota"]] != q["fecha_vencimiento"] for q in pedidas):
            raise Rechazo(422, "cuotas_no_coinciden")
        return {
            "modelo_id": s.modelo_id, "version": s.version, "fecha_corte": n.fecha_corte, "umbral_dias": s.umbral_dias,
            "predicciones": [n.predicciones[q["id_cuota"]] for q in pedidas],
        }


class Servidor(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, servicio: Servicio, clave: str, puerto: int = 0, registro=None):
        super().__init__((HOST, puerto), Manejador)
        self.servicio = servicio
        self.clave = clave.encode("utf-8")
        self.registro = registro or (lambda linea: print(linea, file=sys.stderr, flush=True))

    def handle_error(self, request, client_address):  # sin trazas: podrían mostrar datos
        pass


def clave_del_entorno() -> str:
    clave = os.environ.get("MODELO_API_KEY", "")
    if len(clave) < MIN_CLAVE:
        raise ErrorConfig(f"Falta MODELO_API_KEY en el entorno (mínimo {MIN_CLAVE} caracteres)")
    return clave


def main(argv=None) -> int:
    for flujo in (sys.stdout, sys.stderr):
        if hasattr(flujo, "reconfigure"):
            flujo.reconfigure(encoding="utf-8")
    p = argparse.ArgumentParser(description="Publica por HTTP los resultados del pipeline por lotes.", allow_abbrev=False)
    p.add_argument("--config", required=True, help="Ruta de servicio.json")
    p.add_argument("--puerto", type=int, default=8001)
    a = p.parse_args(argv)
    try:
        if not 0 <= a.puerto <= 65535:
            raise ErrorConfig("--puerto debe estar entre 0 y 65535")
        clave = clave_del_entorno()
        servicio = cargar(a.config)
    except ErrorConfig as e:
        print(f"Error: {e}", file=sys.stderr)
        return 1
    except SinNiveles as e:
        print("Error: ningún nivel quedó disponible" + (" (posible fuga temporal)" if e.codigo == 2 else ""), file=sys.stderr)
        return e.codigo
    try:
        servidor = Servidor(servicio, clave, a.puerto)
    except OSError:
        print("Error: no se pudo abrir el puerto", file=sys.stderr)
        return 1
    estado = ", ".join(f"{n}: " + ("disponible" if servicio.nivel(n).disponible else servicio.nivel(n).motivo) for n in NIVELES)
    print(f"Servicio listo en http://{HOST}:{servidor.server_address[1]} ({estado})", flush=True)
    try:
        servidor.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        servidor.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
