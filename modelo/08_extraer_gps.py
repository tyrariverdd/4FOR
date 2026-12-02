"""Extrae agregados diarios y conserva el JSON crudo para recalcular sin otra descarga.

Los CSV no incluyen coordenadas. Reanudable: salta lo ya hecho, salvo con --reprocesar.

Uso:
  python 08_extraer_gps.py --ultimas 1                 # semana nueva: 2-8 nov
  python 08_extraer_gps.py --ultimas 1 --limite 10     # piloto con 10 unidades

No ejecutes sin --ultimas 1 para esta actualizacion: volveria a recorrer semanas anteriores.
"""
import argparse
import csv
import gzip
import json
import random
import sys
import time
import unicodedata
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from datetime import date, datetime, timedelta, timezone
from threading import Lock

import requests

from config import BASE, DATA, RAW, cargar_codigos, cargar_codigos_plantilla_cuota, get_key

DIARIO = DATA / "diario"
DIARIO.mkdir(parents=True, exist_ok=True)

LUNES_INICIO = datetime(2026, 8, 31)   # lunes, semana ISO 36
N_SEMANAS = 10                          # semanas ISO 36 a 45, hasta el 8 de noviembre
OFFSET = 5 * 3600                       # Lima = UTC-5, sin horario de verano
GAP_SEG = 30 * 60                       # hueco > 30 min entre registros = silencio
V_ALTA = 80                             # kph, umbral de velocidad alta
INTERVALO_API = 0.3                     # maximo aproximado de 200 peticiones/minuto
_bloqueo_api = Lock()
_proxima_peticion = 0.0

CAMPOS = ["fecha", "km", "seg_mov", "seg_parado", "n_viajes", "vel_max", "n_vel_alta",
          "km_noche", "seg_noche", "n_frenado", "n_aceleracion", "n_giro",
          "n_manipulacion", "n_alerta_noche", "seg_silencio", "max_silencio_seg",
          "n_desconexion", "n_corte_energia", "n_offline", "tiene_datos"]
FLOTANTES = {"km", "km_noche"}


def num(txt):
    """'0.01 Km' o '102 kph' -> float."""
    try:
        return float(str(txt).split()[0].replace(",", "."))
    except (ValueError, IndexError):
        return None


def a_segundos(txt):
    """'01:02:03' -> segundos."""
    try:
        h, m, s = str(txt).split(":")
        return int(h) * 3600 + int(m) * 60 + int(s)
    except ValueError:
        return None


def stat(item, clave):
    for s in item.get("stats") or []:
        if s.get("key") == clave:
            return s.get("value")
    return None


def tiempo(item, lado):
    """Epoch UTC real del inicio o fin de un segmento.

    En la API, `timestamp` de los segmentos viene adelantado 5 h respecto de `formatted` y de
    positions[].t (verificado en 11 471 segmentos del piloto; el último segmento termina 5 h
    después del `hasta` de la respuesta). Se usa `formatted`, que está en hora de Lima.
    """
    try:
        t = item[lado]["time"]
    except (KeyError, TypeError):
        return None
    texto = t.get("formatted") if isinstance(t, dict) else None
    if texto:
        try:
            dt = datetime.strptime(texto, "%d-%m-%Y %H:%M:%S")
            return int(dt.replace(tzinfo=timezone(timedelta(seconds=-OFFSET))).timestamp())
        except ValueError:
            pass
    try:
        return int(t["timestamp"]) - OFFSET
    except (KeyError, TypeError, ValueError):
        return None


def dia(ts):
    """Indice de dia (hora de Lima) desde 1970-01-01."""
    return (ts - OFFSET) // 86400


def a_fecha(idx):
    return (date(1970, 1, 1) + timedelta(days=idx)).isoformat()


def partir(ini, fin):
    """Reparte el intervalo [ini, fin] en segundos por dia de Lima."""
    while ini < fin:
        d = dia(ini)
        fin_dia = (d + 1) * 86400 + OFFSET
        corte = min(fin, fin_dia)
        yield d, corte - ini
        ini = corte


def posicion_ts(pos):
    """Convierte timestamps de la API, incluidos los textos locales de posiciones."""
    if not isinstance(pos, dict):
        return None
    candidatos = [pos.get("timestamp"), pos.get("time"), pos.get("t")]
    for valor in candidatos:
        if isinstance(valor, dict):
            valor = valor.get("timestamp") or valor.get("time")
        if isinstance(valor, (int, float)):
            return int(valor)
        try:
            return int(valor)
        except (TypeError, ValueError):
            if not isinstance(valor, str):
                continue
        try:
            dt = datetime.fromisoformat(valor.replace("Z", "+00:00"))
        except ValueError:
            continue
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone(timedelta(seconds=-OFFSET)))
        return int(dt.timestamp())
    return None


def evento_ts(evento):
    """Convierte la hora UTC de eventos; no comparte la zona local de positions[].t."""
    for valor in (evento.get("timestamp"), evento.get("time")):
        if isinstance(valor, dict):
            valor = valor.get("timestamp") or valor.get("time")
        if isinstance(valor, (int, float)):
            return int(valor)
        if not isinstance(valor, str):
            continue
        try:
            return int(valor)
        except ValueError:
            pass
        try:
            dt = datetime.fromisoformat(valor.replace("Z", "+00:00"))
        except ValueError:
            continue
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return int(dt.timestamp())
    return None


def categoria_evento(texto):
    """Normaliza títulos de segmentos y eventos de la API a categorías del agregado."""
    texto = unicodedata.normalize("NFKD", texto.casefold())
    texto = "".join(c for c in texto if not unicodedata.combining(c))
    if "power" in texto or "corte" in texto or (
        "energia" in texto and ("desconect" in texto or "externa" in texto)
    ):
        return "corte_energia"
    if "unplugged" in texto or "disconnect" in texto or "desconex" in texto:
        return "desconexion"
    if "offline" in texto or "fuera de linea" in texto or "sin senal" in texto or "cobertura" in texto:
        return "offline"
    if "frenad" in texto:
        return "frenado"
    if "aceler" in texto:
        return "aceleracion"
    if "giro" in texto:
        return "giro"
    if "manipul" in texto:
        return "manipulacion"
    if "conducci" in texto and "nocturn" in texto:
        return "alerta_noche"
    return None


def sumar_evento(fila_dia, categoria):
    campos = {
        "desconexion": "n_desconexion",
        "corte_energia": "n_corte_energia",
        "offline": "n_offline",
        "frenado": "n_frenado",
        "aceleracion": "n_aceleracion",
        "giro": "n_giro",
        "manipulacion": "n_manipulacion",
        "alerta_noche": "n_alerta_noche",
    }
    campo = campos.get(categoria)
    if campo:
        fila_dia[campo] += 1


def agregar(datos, d0, d1):
    items = (datos.get("historial") or {}).get("items") or []
    dias = {}
    posiciones = []
    dias_con_posiciones = set()

    def fila(d):
        if d not in dias:
            dias[d] = dict.fromkeys(CAMPOS[1:], 0)
        return dias[d]

    vistos = set()
    huecos = []
    eventos_vistos = set()
    for it in items:
        for pos in it.get("positions") or []:
            ts = posicion_ts(pos)
            if ts is not None:
                posiciones.append(ts)
                dias_con_posiciones.add(dia(ts))
                if d0 <= dia(ts) <= d1:
                    fila(dia(ts))
        ini = tiempo(it, "start")
        if ini is None:
            continue
        fin = tiempo(it, "end")
        if fin is None or fin < ini:
            fin = ini
        st = it.get("status")
        titulo = (it.get("title") or "").strip().lower()
        clave = (st, titulo, ini, fin)
        if clave in vistos:          # reportes duplicados
            continue
        vistos.add(clave)

        if st == "drive":
            km = num(stat(it, "distance")) or 0.0
            vmax = num(stat(it, "speed_max")) or 0.0
            for d, s in partir(ini, fin):
                fila(d)["seg_mov"] += s
            f0 = fila(dia(ini))
            f0["km"] += km
            f0["n_viajes"] += 1
            f0["vel_max"] = max(f0["vel_max"], vmax)
            if vmax >= V_ALTA:
                f0["n_vel_alta"] += 1
            hora = ((ini - OFFSET) % 86400) // 3600
            if hora >= 22 or hora < 5:
                f0["km_noche"] += km
                f0["seg_noche"] += fin - ini
            huecos.append((ini, fin))
        elif st == "stop":
            for d, s in partir(ini, fin):
                fila(d)["seg_parado"] += s
            huecos.append((ini, fin))
        elif st == "event":
            categoria = categoria_evento(titulo)
            if categoria:
                sumar_evento(fila(dia(ini)), categoria)
                eventos_vistos.add((categoria, ini))

    # Eventos oficiales: desconexiones, energia y periodos offline.
    bloque_eventos = datos.get("eventos") or datos.get("events") or {}
    for ev in bloque_eventos.get("items") or []:
        ini = evento_ts(ev)
        if ini is None:
            ini = tiempo({"start": ev.get("start")} if "start" in ev else ev, "start")
        if ini is None:
            continue
        texto = " ".join(str(ev.get(k) or "") for k in
                         ("type", "type_title", "title", "name", "message"))
        categoria = categoria_evento(texto)
        if categoria and (categoria, ini) not in eventos_vistos:
            sumar_evento(fila(dia(ini)), categoria)

    # Silencios reales: huecos >30 min entre posiciones, incluyendo los bordes
    # antes de la primera posicion y despues de la ultima de la semana.
    posiciones = sorted(set(p for p in posiciones if d0 * 86400 + OFFSET <= p < (d1 + 1) * 86400 + OFFSET))
    limites = [d0 * 86400 + OFFSET] + posiciones + [(d1 + 1) * 86400 + OFFSET]
    for anterior, siguiente in zip(limites, limites[1:]):
        if siguiente - anterior > GAP_SEG:
            for d, s in partir(anterior, siguiente):
                fila(d)["seg_silencio"] += s
            f = fila(dia(anterior))
            f["max_silencio_seg"] = max(f["max_silencio_seg"], siguiente - anterior)

    # Sin posiciones no significa cero: marca cobertura como ausente.
    for d, v in dias.items():
        v["tiene_datos"] = int(d in dias_con_posiciones)

    return {d: v for d, v in dias.items() if d0 <= d <= d1}, len(items)


def espera_429(r):
    try:
        return int(r.headers.get("Retry-After", "60")) + 1
    except ValueError:
        return 61


def esperar_turno_api():
    global _proxima_peticion
    with _bloqueo_api:
        ahora = time.monotonic()
        espera = max(0.0, _proxima_peticion - ahora)
        _proxima_peticion = max(ahora, _proxima_peticion) + INTERVALO_API
    if espera:
        time.sleep(espera)


def leer_raw_solapantes(code, desde, hasta):
    """Combina los JSON grandes de 03_descargar_gps.py que solapan con la semana."""
    archivos = sorted((RAW / code).glob("*.json"))
    if not archivos:
        return None
    historiales = []
    eventos = []
    eventos_incompletos = False
    datos_encontrados = False
    desde_ts = int(desde.timestamp())
    hasta_ts = int(hasta.timestamp())
    for archivo in archivos:
        try:
            datos = json.loads(archivo.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, OSError):
            continue
        dato_desde = datos.get("desde")
        dato_hasta = datos.get("hasta")
        try:
            if dato_desde:
                inicio = int(datetime.fromisoformat(str(dato_desde)).timestamp())
            else:
                inicio = desde_ts
            if dato_hasta:
                fin = int(datetime.fromisoformat(str(dato_hasta)).timestamp())
            else:
                fin = hasta_ts
        except (TypeError, ValueError):
            continue
        if inicio > hasta_ts or fin < desde_ts:
            continue
        datos_encontrados = True
        historial = datos.get("historial") or {}
        historiales.extend(historial.get("items") or [])
        bloque_eventos = datos.get("eventos") or datos.get("events") or {}
        eventos.extend(bloque_eventos.get("items") or [])
        eventos_incompletos = eventos_incompletos or bool(bloque_eventos.get("hasMore"))
    if not datos_encontrados:
        return None
    return {
        "historial": {"items": historiales},
        "eventos": {
            "items": eventos,
            "page": 1,
            "offset": 0,
            "limit": 500,
            "hasMore": eventos_incompletos,
            "count": len(eventos),
        },
    }


def pedir(code, desde, hasta, key, extra_params=None):
    params = {"from": desde.isoformat(), "to": hasta.isoformat()}
    if extra_params:
        params.update(extra_params)
    for i in range(4):
        try:
            esperar_turno_api()
            r = requests.get(
                BASE + code,
                headers={"X-API-Key": key},
                params=params,
                timeout=900,
            )
        except requests.RequestException:
            time.sleep(5 * (i + 1))
            continue
        if r.status_code == 200:
            return r
        if r.status_code == 429:
            time.sleep(espera_429(r))
            continue
        if r.status_code >= 500:
            time.sleep(5 * (i + 1))
            continue
        return r
    return None


def completar_eventos(code, lunes, hasta, key, raw_destino, datos):
    """Trae y cachea las paginas faltantes sin volver a descargar el historial."""
    bloque = datos.get("eventos") or datos.get("events") or {}
    if not bloque.get("hasMore"):
        return bloque, "ok"

    limite = 2000
    eventos = []
    ids_vistos = set()
    pagina = 1
    carpeta_cache = raw_destino.parent / "eventos"
    carpeta_cache.mkdir(parents=True, exist_ok=True)

    while True:
        cache = carpeta_cache / f"{lunes:%Y%m%d}_limit{limite}_pagina{pagina:03}.json"
        guardar_cache = False
        if cache.exists():
            pagina_data = json.loads(cache.read_text(encoding="utf-8"))
        else:
            if not key:
                return None, "falta_MILLENNIUM_KEY"
            r = pedir(code, lunes, hasta, key, {"page": pagina, "limit": limite})
            if r is None:
                return None, "sin_respuesta_eventos"
            if r.status_code != 200:
                return None, f"eventos_{r.status_code}"
            respuesta = r.json()
            pagina_data = respuesta.get("eventos") or respuesta.get("events") or {}
            if respuesta.get("ok") is False:
                return None, "eventos_ok_false"
            guardar_cache = True

        if int(pagina_data.get("page") or 0) != pagina:
            return None, "pagina_eventos_no_coincide"
        if int(pagina_data.get("limit") or 0) != limite:
            return None, "limite_eventos_no_coincide"
        if guardar_cache:
            tmp = cache.with_suffix(".tmp")
            tmp.write_text(json.dumps(pagina_data, ensure_ascii=False), encoding="utf-8")
            tmp.replace(cache)
        items = pagina_data.get("items") or []
        nuevos_items = []
        for item in items:
            if not isinstance(item, dict) or item.get("id") is None:
                return None, "evento_sin_id"
            event_id = str(item["id"])
            if event_id not in ids_vistos:
                ids_vistos.add(event_id)
                nuevos_items.append(item)
        if items and not nuevos_items:
            return None, "pagina_eventos_duplicada"
        eventos.extend(nuevos_items)
        if not pagina_data.get("hasMore"):
            break
        if not items or pagina >= 100:
            return None, "paginacion_eventos_incompleta"
        pagina += 1

    return {"items": eventos, "hasMore": False}, "ok"


def tarea(code, lunes, key, reprocesar=False):
    try:
        destino = DIARIO / code / f"{lunes:%Y%m%d}.csv"
        if destino.exists() and not reprocesar:
            return code, lunes, "ya", 0
        hasta = lunes + timedelta(days=7) - timedelta(seconds=1)
        # Crudo comprimido: cada semana pesa ~25 MB sin comprimir y ~1 MB comprimida
        raw_destino = RAW / code / f"{lunes:%Y%m%d}_semana.json.gz"
        raw_antiguo = RAW / code / f"{lunes:%Y%m%d}_semana.json"
        raw_destino.parent.mkdir(parents=True, exist_ok=True)
        datos = None
        if raw_destino.exists():
            try:
                with gzip.open(raw_destino, "rt", encoding="utf-8") as f:
                    datos = json.load(f)
            except (OSError, EOFError, ValueError):
                datos = None      # crudo incompleto (descarga interrumpida): se vuelve a pedir
        if datos is None and raw_antiguo.exists():
            datos = json.loads(raw_antiguo.read_text(encoding="utf-8"))
        if datos is None:
            datos = leer_raw_solapantes(code, lunes, hasta)
            if datos is None:
                if not key:
                    return code, lunes, "falta_MILLENNIUM_KEY", 0
                r = pedir(code, lunes, hasta, key)
                if r is None:
                    return code, lunes, "sin_respuesta", 0
                if r.status_code != 200:
                    return code, lunes, str(r.status_code), 0
                tmp_raw = raw_destino.with_name(raw_destino.name + ".tmp")
                with gzip.open(tmp_raw, "wt", encoding="utf-8") as f:
                    f.write(r.text)
                tmp_raw.replace(raw_destino)      # escritura atómica: nunca queda un crudo a medias
                datos = r.json()
        if datos.get("ok") is False:
            return code, lunes, "ok_false", 0
        bloque_eventos, estado_eventos = completar_eventos(
            code, lunes, hasta, key, raw_destino, datos
        )
        if estado_eventos != "ok":
            return code, lunes, estado_eventos, 0
        datos["eventos"] = bloque_eventos
        d0 = (lunes.date() - date(1970, 1, 1)).days
        dias, n_items = agregar(datos, d0, d0 + 6)
        destino.parent.mkdir(parents=True, exist_ok=True)
        tmp = destino.with_suffix(".tmp")
        with open(tmp, "w", newline="", encoding="utf-8") as f:
            w = csv.writer(f)
            w.writerow(CAMPOS)
            for d in sorted(dias):
                v = dias[d]
                fila = [a_fecha(d)]
                for c in CAMPOS[1:]:
                    fila.append(round(v[c], 3) if c in FLOTANTES else int(round(v[c])))
                w.writerow(fila)
        tmp.replace(destino)
        return code, lunes, "ok", n_items
    except Exception as e:
        return code, lunes, f"error: {type(e).__name__}", 0


def semanas_disponibles(ultimas=N_SEMANAS):
    if not 1 <= ultimas <= N_SEMANAS:
        raise ValueError(f"--ultimas debe estar entre 1 y {N_SEMANAS}.")
    semanas = [LUNES_INICIO + timedelta(days=7 * k) for k in range(N_SEMANAS)]
    return semanas[-ultimas:][::-1]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--workers", type=int, default=16)
    ap.add_argument("--limite", type=int, default=None, help="muestra aleatoria de N unidades")
    ap.add_argument("--ultimas", type=int, default=N_SEMANAS, help="solo las N semanas mas recientes")
    ap.add_argument("--solo-cuotas", action="store_true",
                    help="descarga solo las unidades de la plantilla de predicciones por cuota")
    ap.add_argument("--parte", default=None, help="reparto entre personas, ej. 1/3")
    ap.add_argument("--reprocesar", action="store_true",
                    help="recalcula tambien semanas con CSV, conservando el JSON crudo")
    args = ap.parse_args()

    key = get_key()
    codigos = (
        cargar_codigos_plantilla_cuota() if args.solo_cuotas else sorted(cargar_codigos())
    )
    if args.parte:
        i, n = (int(x) for x in args.parte.split("/"))
        codigos = codigos[i - 1::n]
    if args.limite and args.limite < len(codigos):
        codigos = sorted(random.Random(42).sample(codigos, args.limite))

    try:
        semanas = semanas_disponibles(args.ultimas)  # mas recientes primero
    except ValueError as e:
        ap.error(str(e))

    pendientes = [(c, w) for w in semanas for c in codigos
                  if args.reprocesar or not (DIARIO / c / f"{w:%Y%m%d}.csv").exists()]
    print(f"Unidades: {len(codigos)} | Semanas: {len(semanas)} | Pendientes: {len(pendientes)} | Hilos: {args.workers}")
    if not pendientes:
        print("Nada pendiente.")
        return

    ex = ThreadPoolExecutor(max_workers=args.workers)
    futuros = [ex.submit(tarea, c, w, key, args.reprocesar) for c, w in pendientes]
    fallos = []
    hechas = 0
    completadas = 0
    t0 = time.time()
    futuros_pendientes = set(futuros)
    try:
        detener = False
        while futuros_pendientes and not detener:
            listas, futuros_pendientes = wait(
                futuros_pendientes, timeout=30, return_when=FIRST_COMPLETED
            )
            if not listas:
                seg = time.time() - t0
                print(
                    f"{completadas}/{len(pendientes)} | ok {hechas} | "
                    f"fallos {len(fallos)} | {len(futuros_pendientes)} activas; "
                    "sin tareas finalizadas en los ultimos 30 s"
                )
                continue
            for futuro in listas:
                completadas += 1
                code, w, estado, n = futuro.result()
                if estado == "ok":
                    hechas += 1
                else:
                    fallos.append((code, f"{w:%Y-%m-%d}", estado))
                if estado in ("401", "eventos_401"):
                    print("Token invalido o no cargado.")
                    detener = True
                    break
                seg = time.time() - t0
                resta = (
                    len(futuros_pendientes) * seg / completadas / max(args.workers, 1)
                )
                print(
                    f"{completadas}/{len(pendientes)} | ok {hechas} | "
                    f"fallos {len(fallos)} | quedan ~{resta / 60:.0f} min"
                )
    except KeyboardInterrupt:
        print("\nInterrumpido. Lo hecho queda guardado; vuelve a ejecutar para continuar.")
    finally:
        ex.shutdown(wait=False, cancel_futures=True)

    ruta = DATA / "fallidos_gps.csv"
    with open(ruta, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["unidad", "semana", "estado"])
        w.writerows(fallos)
    print(f"\nListo. ok {hechas} | fallos {len(fallos)} (detalle en {ruta})")
    if fallos:
        print("Vuelve a ejecutar el script para reintentar los fallos.")
        print("No regeneres gps_diario.parquet, features.parquet ni el modelo hasta que los fallos sean 0.")
        sys.exit(1)


if __name__ == "__main__":
    main()

