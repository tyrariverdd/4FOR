"""Mundo sintético calibrado: cuotas, pagos y GPS diario de contratos ficticios, semana a semana.

Cada contrato ficticio tiene una propensión propia al atraso y rasgos propios de uso y señal de su unidad,
relacionados entre sí con las correlaciones medidas en los datos reales (cópula gaussiana). Cada semana:
  - el atraso de la cuota combina la propensión del contrato con un choque semanal (misma proporción de
    varianza persistente y misma autocorrelación que en los datos reales) y se lleva a la distribución real
    de días de atraso por cuantiles;
  - el uso de la semana previa a cada vencimiento varía con ese choque, con la correlación real;
  - la señal GPS tiene caídas propias de la unidad y caídas comunes a toda la flota.
Solo usa artefactos/calibracion.json (estadísticas agregadas). Los ids llevan el prefijo DEMO-, el único que
acepta el backend desplegado con DATOS=ficticios.

Es determinista: la misma semilla da la misma historia, y una semana nueva no cambia las anteriores.
"""

from __future__ import annotations

import numpy as np
import pandas as pd
from scipy.stats import norm

COLUMNAS_GPS = ["unidad", "fecha", "km", "seg_mov", "seg_parado", "n_viajes", "n_vel_alta", "km_noche",
                "n_frenado", "n_aceleracion", "n_giro", "seg_silencio", "max_silencio_seg", "n_desconexion",
                "n_corte_energia", "n_offline", "tiene_datos"]
COLUMNAS_CUOTAS = ["id_contrato", "code", "n_cuota", "fecha_venc", "n_pagos", "fecha_primer_pago", "fecha_completa",
                   "dias_primer_pago", "dias_atraso", "comentario"]


def _cuantil(tabla, u):
    """Función cuantil por interpolación lineal de una tabla de cuantiles equiespaciados."""
    tabla = np.asarray(tabla, dtype=float)
    return np.interp(u, np.linspace(0, 1, len(tabla)), tabla)


def _cerca_psd(m):
    w, v = np.linalg.eigh(m)
    m = v @ np.diag(np.clip(w, 1e-6, None)) @ v.T
    d = np.sqrt(np.diag(m))
    return m / np.outer(d, d)


class _Flujos:
    """Un generador aleatorio independiente por bloque de un contrato. Cada bloque saca sus números en orden de
    semana o de día, así que alargar el horizonte agrega números al final sin cambiar los anteriores."""

    def __init__(self, semilla: int, i: int):
        self.semilla, self.i = semilla, i

    def __call__(self, bloque: int) -> np.random.Generator:
        return np.random.default_rng([self.semilla, self.i, bloque])


class MundoSintetico:
    def __init__(self, cal: dict, n_contratos: int = 500, semilla: int = 2026, inicio: str = "2026-08-31",
                 prefijo: str = "DEMO", semanas_historia: int = 10, semanas_futuro: int = 2):
        self.cal = cal
        self.n = n_contratos
        self.semilla = semilla
        self.inicio = pd.Timestamp(inicio)
        self.prefijo = prefijo
        self.semanas_historia = semanas_historia
        self.semanas_futuro = semanas_futuro
        r = cal["relaciones"]
        # latentes: 0 atraso, 1 km medio, 2 días sin trabajar, 3 días sin señal
        m = np.eye(4)
        for (i, j), k in {(0, 1): "atraso_vs_km_medio", (0, 2): "atraso_vs_no_trab", (0, 3): "atraso_vs_sin_senal",
                          (1, 2): "km_medio_vs_no_trab"}.items():
            m[i, j] = m[j, i] = r[k]
        self.chol = np.linalg.cholesky(_cerca_psd(m))

    # ---------------------------------------------------------------- contratos
    def _contrato(self, i: int, hasta: pd.Timestamp):
        cal, p, g = self.cal, self.cal["pagos"], self.cal["gps"]
        rng = np.random.default_rng([self.semilla, i])
        flujo = _Flujos(self.semilla, i)
        # Rasgos fijos (siempre en el mismo orden, para que alargar el horizonte no cambie lo anterior)
        lat = self.chol @ rng.standard_normal(4)
        u_lat = norm.cdf(lat)
        n0 = int(round(_cuantil(p["antiguedad_cuantiles"], rng.random())))
        dow = int(rng.choice(7, p=np.asarray(p["dia_semana_venc"]) / np.sum(p["dia_semana_venc"])))
        pu = g["por_unidad"]
        rasgo = {
            "km_medio": _cuantil(pu["km_medio"], u_lat[1]),
            "pct_no_trab": _cuantil(pu["pct_no_trab"], u_lat[2]),
            "pct_sin_senal": _cuantil(pu["pct_sin_senal"], u_lat[3]),
        }
        for k in ("pct_parcial", "vel", "noche", "viajes_km", "excesos_km", "bruscos_km", "descon_dia"):
            rasgo[k] = _cuantil(pu[k], rng.random())
        reserva = rng.standard_normal(8)  # rasgos adicionales sin alterar el orden de los anteriores
        rasgo["pct_dias_silencio"] = _cuantil(pu["pct_dias_silencio"], norm.cdf(reserva[0])) if "pct_dias_silencio" in pu else None
        for j, k in enumerate(("sd_dia", "viajes_dia", "horas_mov_dia"), start=2):
            rasgo[k] = _cuantil(pu[k], norm.cdf(reserva[j])) if k in pu else None
        estabilidad = np.exp(p.get("dispersion_estabilidad", 0.0) * reserva[1])  # cuánto varía su atraso semana a semana

        # Calendario semanal desde el primer día con ese día de la semana
        primero = self.inicio + pd.Timedelta(days=(dow - self.inicio.dayofweek) % 7)
        fechas = pd.date_range(primero, hasta, freq="7D")
        k = len(fechas)
        icc, ar1 = p["icc_atraso"], p["ar1_atraso"]
        choque = np.empty(k)
        e = flujo(1).standard_normal(k + 1)
        u_cuota = np.column_stack([flujo(10 + j).random(k) for j in range(6)])
        prev = e[0]
        for t in range(k):
            prev = ar1 * prev + np.sqrt(1 - ar1 ** 2) * e[t + 1]
            choque[t] = prev
        z = np.sqrt(icc) * lat[0] + np.sqrt(1 - icc) * choque * estabilidad / np.sqrt(np.exp(2 * p.get("dispersion_estabilidad", 0.0) ** 2))
        atraso = _cuantil(p["atraso_cuantiles"], norm.cdf(z))
        abierta = atraso >= p["codigo_abierta"] - 1
        atraso = np.where(abierta, 22 + np.floor(-np.log(u_cuota[:, 0]) * 25), np.round(atraso))
        p_abierta = float(np.mean(np.asarray(p["atraso_cuantiles"]) >= p["codigo_abierta"] - 1))  # de la calibración, no de esta historia
        p_ref = min(1.0, p["p_refinanciada"] / max(p_abierta, 1e-3))
        refin = abierta & (u_cuota[:, 1] < p_ref)
        tramos = np.asarray([-np.inf if t is None and j == 0 else (np.inf if t is None else t)
                             for j, t in enumerate(p["tramos_atraso"])])
        tramo = np.clip(np.searchsorted(tramos, np.where(abierta, 1e6, atraso), side="left") - 1, 0, len(p["p_parcial_por_tramo"]) - 1)
        parcial = u_cuota[:, 2] < np.asarray(p["p_parcial_por_tramo"])[tramo]
        brecha = np.round(_cuantil(p["brecha_parcial_cuantiles"], u_cuota[:, 3]))
        dp = np.where(parcial, np.minimum(atraso, atraso - np.maximum(brecha, 1)), atraso)
        if p.get("dias_primer_pago_abierta_cuantiles"):
            dp_ab = np.round(_cuantil(p["dias_primer_pago_abierta_cuantiles"], u_cuota[:, 4]))
            con_pago = u_cuota[:, 5] < p["p_abierta_con_pago"]
            dp = np.where(abierta & ~parcial, np.where(con_pago, np.minimum(dp_ab, atraso - 1), atraso), dp)
            parcial = parcial | (abierta & con_pago)
        cuotas = pd.DataFrame({
            "id_contrato": f"{self.prefijo}-{i:04d}", "code": f"UNI{i:04d}", "n_cuota": n0 + np.arange(k),
            "fecha_venc": fechas, "_atraso": np.where(refin, np.nan, atraso), "_dp": np.where(refin, np.nan, dp),
            "_parcial": parcial & ~refin, "_refin": refin, "_choque": choque,
        })
        return cuotas, rasgo, flujo

    # ---------------------------------------------------------------- GPS
    def _gps(self, i, cuotas, rasgo, flujo, dias, flota_rel):
        g = self.cal["gps"]
        nd = len(dias)
        rho = self.cal["relaciones"]["uso_previo_vs_atraso"]
        # factor de la semana previa a cada vencimiento, ligado al choque de esa cuota
        k = len(cuotas)
        eta = flujo(2).standard_normal(k + 1)
        ar = g["ar1_semana"]
        f = np.empty(k)
        prev = eta[0]
        for t in range(k):
            prev = ar * prev + np.sqrt(1 - ar ** 2) * eta[t + 1]
            f[t] = rho * cuotas["_choque"].iat[t] + np.sqrt(1 - rho ** 2) * prev
        log_f = g["sd_log_semana"] * f - g["sd_log_semana"] ** 2 / 2
        # cada día toma el factor de la próxima cuota que vence después de ese día
        idx = np.searchsorted(cuotas["fecha_venc"].to_numpy(), dias.to_numpy(), side="right")
        log_f_dia = np.where(idx < k, log_f[np.minimum(idx, k - 1)], log_f[-1])
        u = np.column_stack([flujo(20 + j).random(nd) for j in range(8)])
        p0 = np.clip(rasgo["pct_sin_senal"] * flota_rel, 0, 0.98)
        sin = u[:, 0] < p0
        parcial = ~sin & (u[:, 1] < rasgo["pct_parcial"])
        p_sil = rasgo["pct_dias_silencio"] if rasgo.get("pct_dias_silencio") is not None else 1 - g["silencio_completo_p0"]
        sil_comp = np.where(u[:, 3] >= p_sil, 0.0,
                            _cuantil(g["silencio_completo_pos_cuantiles"], u[:, 3] / max(p_sil, 1e-6)))
        horas = np.where(sin, 0.0, np.where(parcial, _cuantil(g["horas_parcial_cuantiles"], u[:, 2]), 24 - sil_comp / 3600))
        no_trab = u[:, 4] < rasgo["pct_no_trab"]
        dow = np.asarray(g["factor_dia_semana"])[dias.dayofweek]
        sd_d = rasgo["sd_dia"] if rasgo.get("sd_dia") is not None else g["sd_log_dia"]
        km_trab = rasgo["km_medio"] * dow * np.exp(log_f_dia + sd_d * flujo(30).standard_normal(nd) - sd_d ** 2 / 2)
        km = np.where(no_trab, _cuantil(g["km_no_trabajado_cuantiles"], u[:, 5]), km_trab) * horas / 24
        km = np.round(np.where(sin, 0.0, km), 2)
        seg_senal = horas * 3600
        rel_km = np.clip(km / rasgo["km_medio"], 1e-3, None)
        if rasgo.get("horas_mov_dia") is not None:
            sd_h = g["sd_log_horas_res"]
            horas_mov = rasgo["km_medio"] / max(rasgo["vel"], 5) * rel_km ** g["elasticidad_horas_km"] * np.exp(sd_h * flujo(31).standard_normal(nd) - sd_h ** 2 / 2)
            seg_mov = np.minimum(np.where(km > 0, horas_mov * 3600, 0.0), seg_senal)
        else:
            seg_mov = np.minimum(km / max(rasgo["vel"], 5) * 3600 * np.exp(0.15 * flujo(31).standard_normal(nd)), seg_senal)
        if rasgo.get("viajes_dia") is not None:
            sd_v = g["sd_log_viajes_res"]
            viajes = flujo(33).poisson(np.where(km > 0, rasgo["viajes_dia"] * rel_km ** g["elasticidad_viajes_km"]
                                                * np.exp(sd_v * flujo(32).standard_normal(nd) - sd_v ** 2 / 2), 0.0)).astype(float)
        else:
            viajes = flujo(33).poisson(km * rasgo["viajes_km"]).astype(float)
        sd_n = g.get("sd_log_noche", 0.4)
        km_noche = km * rasgo["noche"] * np.exp(sd_n * flujo(34).standard_normal(nd) - sd_n ** 2 / 2)
        km_noche = np.round(np.minimum(km, np.where(u[:, 7] < g.get("p_noche_cero", 0.0), 0.0, km_noche / max(1 - g.get("p_noche_cero", 0.0), 0.05))), 2)
        bruscos = flujo(35).poisson(km * rasgo["bruscos_km"])
        frenado = flujo(36).binomial(bruscos, 0.64)
        acel = flujo(37).binomial(bruscos - frenado, 0.53)
        silencio = 86400 - seg_senal
        return pd.DataFrame({
            "unidad": f"UNI{i:04d}", "fecha": dias, "km": km, "seg_mov": np.round(seg_mov),
            "seg_parado": np.round(seg_senal - seg_mov),
            "n_viajes": viajes,
            "n_vel_alta": flujo(38).poisson(km * rasgo["excesos_km"]).astype(float), "km_noche": km_noche,
            "n_frenado": frenado.astype(float), "n_aceleracion": acel.astype(float),
            "n_giro": (bruscos - frenado - acel).astype(float), "seg_silencio": np.round(silencio),
            "max_silencio_seg": self._max_silencio(silencio, u[:, 6]), "n_desconexion": 0.0,
            "n_corte_energia": 0.0, "n_offline": flujo(39).poisson(rasgo["descon_dia"], nd).astype(float),
            "tiene_datos": (~sin).astype(int),
        })

    def _max_silencio(self, silencio, u):
        g = self.cal["gps"]
        tramos = np.asarray(g["max_silencio_tramos_h"])
        h = silencio / 3600
        t = np.clip(np.searchsorted(tramos, h, side="left") - 1, 0, len(tramos) - 2)
        out = np.zeros(len(h))
        for j, tabla in enumerate(g["max_silencio_cuantiles_por_tramo"]):
            m = (t == j) & (h > 0)
            out[m] = np.minimum(_cuantil(tabla, u[m]), np.maximum(silencio[m], 3600) * 4)
        return np.round(out)

    # ---------------------------------------------------------------- semana
    def generar(self, fecha_datos, con_gps: bool = True) -> tuple[pd.DataFrame, pd.DataFrame | None]:
        """Cuotas y GPS tal como se verían el día fecha_datos: pagos y GPS hasta ese día, calendario hasta +2 semanas."""
        fecha_datos = pd.Timestamp(fecha_datos).normalize()
        hasta = fecha_datos + pd.Timedelta(days=7 * self.semanas_futuro)
        desde = fecha_datos - pd.Timedelta(days=7 * self.semanas_historia - 1)
        dias = pd.date_range(self.inicio, fecha_datos, freq="D")
        # caídas comunes de la flota: un nivel por semana y variación diaria, con la distribución real
        qf = self.cal["gps"]["flota_sin_senal_rel_cuantiles"]
        n_sem = len(dias) // 7 + 2
        semana_f = _cuantil(qf, np.random.default_rng([self.semilla, 0, 1]).random(n_sem))
        dia_f = np.exp(0.3 * np.random.default_rng([self.semilla, 0, 2]).standard_normal(len(dias)) - 0.045)
        flota_rel = semana_f[np.arange(len(dias)) // 7] * dia_f / max(float(np.mean(qf)), 1e-6)
        partes_c, partes_g = [], []
        for i in range(1, self.n + 1):
            cuotas, rasgo, flujo = self._contrato(i, hasta)
            if con_gps:
                partes_g.append(self._gps(i, cuotas, rasgo, flujo, dias, flota_rel))
            partes_c.append(cuotas)
        c = pd.concat(partes_c, ignore_index=True)
        f1 = c["fecha_venc"] + pd.to_timedelta(c["_dp"], unit="D")
        fc = c["fecha_venc"] + pd.to_timedelta(c["_atraso"], unit="D")
        visto1 = f1.notna() & (f1 <= fecha_datos)
        vistoc = fc.notna() & (fc <= fecha_datos)
        c["fecha_primer_pago"] = f1.where(visto1)
        c["fecha_completa"] = fc.where(vistoc)
        c["n_pagos"] = np.where(vistoc, np.where(c["_parcial"], 2, 1), np.where(visto1, 1, 0)).astype(int)
        c["dias_primer_pago"] = (c["fecha_primer_pago"] - c["fecha_venc"]).dt.days.astype(float)
        c["dias_atraso"] = (c["fecha_completa"] - c["fecha_venc"]).dt.days.astype(float)
        c["comentario"] = np.select(
            [c["_refin"] & (c["fecha_venc"] <= fecha_datos), c["_parcial"] & vistoc, c["_parcial"] & visto1],
            ["Refinanciada", "Fraccionada (acuerdo de pago), completada", "Fraccionada (acuerdo de pago), en curso"], "")
        c = c[(c["fecha_venc"] >= desde) & (c["fecha_venc"] <= hasta)]
        c = c[COLUMNAS_CUOTAS].sort_values(["id_contrato", "n_cuota"]).reset_index(drop=True)
        if not con_gps:
            return c, None
        gps = pd.concat(partes_g, ignore_index=True)
        gps = gps[gps["fecha"] >= desde - pd.Timedelta(days=28)].reset_index(drop=True)
        return c, gps[COLUMNAS_GPS]
