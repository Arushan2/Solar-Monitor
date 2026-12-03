"""Inverter intelligence, 16 kWh SOC verification, 5-day mode-aware ML for Sunways STH-5KTL-LS-P."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
import json
import math
import os
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import numpy as np

# Hardware & Site Constants (configurable via env vars; defaults for Manipay, Jaffna STH-5KTL-LS-P)
INVERTER_MODEL = os.getenv("INVERTER_MODEL", "STH-5KTL-LS-P")
INVERTER_MAX_POWER_W = float(os.getenv("INVERTER_MAX_POWER_W", "5000.0"))
PV_CAPACITY_KW = float(os.getenv("PV_CAPACITY_KW", "5.8"))
BATTERY_CAPACITY_KWH = 16.0
BATTERY_EFFICIENCY_ROUNDTRIP = 0.947
ETA_ONE_WAY = math.sqrt(BATTERY_EFFICIENCY_ROUNDTRIP)  # ~0.9731
ONGRID_DOD_PCT = 80.0
ONGRID_MIN_SOC = 100.0 - ONGRID_DOD_PCT  # 20.0%
OFFGRID_DOD_PCT = 90.0
OFFGRID_MIN_SOC = 100.0 - OFFGRID_DOD_PCT  # 10.0%
SHADE_END_MINUTES = 10 * 60 + 30  # 10:30 AM Asia/Colombo
MIN_TRAIN_SAMPLES = 10

MODE_ALIASES = {
    "0": "General Mode",
    "general": "General Mode",
    "general mode": "General Mode",
    "self-use": "General Mode",
    "1": "Economic Mode",
    "economic": "Economic Mode",
    "economic mode": "Economic Mode",
    "tou": "Economic Mode",
    "2": "UPS Mode",
    "ups": "UPS Mode",
    "ups mode": "UPS Mode",
    "backup": "UPS Mode",
    "3": "Off-Grid Mode",
    "off-grid": "Off-Grid Mode",
    "off-grid mode": "Off-Grid Mode",
    "offgrid": "Off-Grid Mode",
    "4": "Force Mode",
    "force": "Force Mode",
    "force mode": "Force Mode",
}

MODE_IDS = {
    "General Mode": 0,
    "Economic Mode": 1,
    "UPS Mode": 2,
    "Off-Grid Mode": 3,
    "Force Mode": 4,
}
ID_TO_MODE = {v: k for k, v in MODE_IDS.items()}


def normalize_mode(raw_mode: Any) -> str:
    cleaned = " ".join(str(raw_mode or "General Mode").replace("\u00a0", " ").split())
    key = cleaned.lower()
    return MODE_ALIASES.get(key, cleaned or "General Mode")


def infer_mode_from_power_flow(
    pv_kw: float,
    load_kw: float,
    batt_kw: float,
    grid_kw: float,
    soc_pct: float,
    hour_float: float,
) -> str:
    """Infer likely STH-5KTL-LS-P mode from historical 10-min power flow when mode isn't logged."""
    # Grid charging battery significantly at night or low PV -> UPS / Force Charge
    if pv_kw < 0.2 and batt_kw < -0.4 and grid_kw > 0.3:
        return "UPS Mode" if soc_pct >= 85 else "Force Mode"
    # Battery held near 100% while grid serves load -> UPS Mode
    if pv_kw < 0.2 and load_kw > 0.2 and abs(batt_kw) < 0.08 and soc_pct >= 96 and abs(grid_kw) > 0.2:
        return "UPS Mode"
    # Peak evening grid export from battery -> Force / Economic Discharge
    if pv_kw < 0.2 and batt_kw > 1.5 and grid_kw < -0.5:
        return "Force Mode"
    # Off-grid signature: no grid interaction while PV/battery cover load at low SOC < 20%
    if abs(grid_kw) < 0.02 and soc_pct < ONGRID_MIN_SOC and (pv_kw > 0.05 or batt_kw > 0.05):
        return "Off-Grid Mode"
    # Scheduled TOU window hint (late night / peak evening discharge)
    if (hour_float >= 18.5 or hour_float < 5.5) and abs(grid_kw) > 0.3 and soc_pct > 30 and abs(batt_kw) < 0.08:
        return "Economic Mode"
    return "General Mode"


def get_shading_status(timestamp_iso: str | None = None, timezone_name: str = "Asia/Colombo") -> dict[str, Any]:
    tz = ZoneInfo(timezone_name or "Asia/Colombo")
    if timestamp_iso:
        raw = str(timestamp_iso).strip()
        if raw.isdigit() and len(raw) in (10, 13):
            sec = int(raw) / (1000.0 if len(raw) == 13 else 1.0)
            dt = datetime.fromtimestamp(sec, tz=tz)
        else:
            raw = raw.replace(" ", "T")
            if len(raw) == 16:
                raw += ":00"
            if "+" not in raw and "Z" not in raw:
                dt = datetime.fromisoformat(raw).replace(tzinfo=tz)
            else:
                dt = datetime.fromisoformat(raw.replace("Z", "+00:00")).astimezone(tz)
    else:
        dt = datetime.now(tz)
    minutes = dt.hour * 60 + dt.minute
    in_shade = minutes < SHADE_END_MINUTES
    return {
        "local_time": dt.strftime("%Y-%m-%d %H:%M"),
        "hour_float": round(dt.hour + dt.minute / 60.0, 2),
        "window": "MORNING_SHADE" if in_shade else "FULL_SUN",
        "shade_end": "10:30",
        "note": "Morning shading expected (< 10:30 AM)" if in_shade else "Full sun window (>= 10:30 AM)",
    }


def evaluate_mode_behavior(
    mode: str,
    pv_w: float,
    load_w: float,
    batt_w: float,
    grid_w: float,
    soc_pct: float,
    grid_online: bool = True,
    batt_charging: bool | None = None,
    batt_discharging: bool | None = None,
    economic_discharge_allowed: bool = True,
) -> dict[str, Any]:
    """Evaluate live power flow against STH-5KTL-LS-P Section 3.1.5 mode rules."""
    norm_mode = normalize_mode(mode)
    is_offgrid = norm_mode == "Off-Grid Mode" or not grid_online
    dod_floor = OFFGRID_MIN_SOC if is_offgrid else ONGRID_MIN_SOC
    dod_pct = OFFGRID_DOD_PCT if is_offgrid else ONGRID_DOD_PCT

    if batt_charging is None and batt_discharging is None:
        if abs(batt_w) <= 50:
            batt_charging = False
            batt_discharging = False
        elif pv_w > load_w + 100 and grid_w <= 100:
            batt_charging = True
            batt_discharging = False
        else:
            batt_discharging = batt_w > 50
            batt_charging = batt_w < -50

    warnings: list[str] = []
    status = "OK"

    if soc_pct < dod_floor - 0.5:
        warnings.append(f"SOC ({soc_pct:.1f}%) below DOD floor ({dod_floor:.0f}%).")
        status = "ALERT"

    if abs(load_w) > INVERTER_MAX_POWER_W + 250 and is_offgrid:
        warnings.append(f"Off-grid load ({load_w:.0f} W) exceeds {INVERTER_MAX_POWER_W:.0f} W inverter limit.")
        status = "ALERT"

    if norm_mode == "General Mode":
        if soc_pct <= dod_floor and batt_discharging:
            warnings.append(f"Battery discharging at/below On-Grid DOD floor ({dod_floor:.0f}%).")
            status = "WARNING" if status == "OK" else status
        if pv_w > load_w + 200 and batt_discharging:
            warnings.append("PV surplus available, but battery is discharging instead of charging.")
            status = "WARNING" if status == "OK" else status
    elif norm_mode == "Economic Mode":
        if not economic_discharge_allowed and batt_discharging:
            warnings.append("Battery discharging outside configured Economic TOU discharge window.")
            status = "WARNING" if status == "OK" else status
        if soc_pct <= dod_floor and batt_discharging:
            warnings.append(f"Economic Mode discharge below {dod_floor:.0f}% DOD floor.")
            status = "WARNING" if status == "OK" else status
    elif norm_mode == "UPS Mode":
        if grid_online and batt_discharging:
            warnings.append("UPS Mode active while grid is online, but battery is discharging (>50 W).")
            status = "WARNING" if status == "OK" else status
    elif norm_mode == "Off-Grid Mode":
        if grid_online and abs(grid_w) > 100:
            warnings.append("Off-Grid Mode reported while grid power is active.")
            status = "WARNING" if status == "OK" else status
        if soc_pct <= OFFGRID_MIN_SOC and batt_discharging:
            warnings.append(f"Battery discharging at/below Off-Grid DOD floor ({OFFGRID_MIN_SOC:.0f}%).")
            status = "ALERT"
    elif norm_mode == "Force Mode":
        if not grid_online:
            warnings.append("Force Mode requires grid connection, but grid appears offline.")
            status = "ALERT"

    return {
        "mode": norm_mode,
        "mode_id": MODE_IDS.get(norm_mode, 0),
        "dod_pct": dod_pct,
        "dod_floor_pct": dod_floor,
        "status": status,
        "compliant": len(warnings) == 0,
        "warnings": warnings,
    }


def _parse_ts_seconds(raw_ts: Any) -> float | None:
    if raw_ts is None:
        return None
    s = str(raw_ts).strip()
    if s.isdigit() and len(s) in (10, 13):
        return int(s) / (1000.0 if len(s) == 13 else 1.0)
    try:
        iso = s.replace(" ", "T")
        if len(iso) == 16:
            iso += ":00"
        return datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp()
    except Exception:
        return None


def calculate_and_verify_soc(
    reported_soc_pct: float,
    daily_energy: dict[str, Any],
    day_curve: list[dict[str, Any]] | None = None,
    is_offgrid: bool = False,
) -> dict[str, Any]:
    """Verify BMS-reported SOC against 16 kWh energy balance and variable-dt curve integration."""
    dod_floor = OFFGRID_MIN_SOC if is_offgrid else ONGRID_MIN_SOC

    if "trueChargingKwh" in daily_energy and "trueDischargingKwh" in daily_energy:
        true_chg = float(daily_energy.get("trueChargingKwh") or 0.0)
        true_dis = float(daily_energy.get("trueDischargingKwh") or 0.0)
    else:
        true_chg = float(daily_energy.get("batteryDischarge") or 0.0)
        true_dis = float(daily_energy.get("batteryCharge") or 0.0)

    daily_net_delta_pct = ((true_chg * ETA_ONE_WAY - true_dis / ETA_ONE_WAY) / BATTERY_CAPACITY_KWH) * 100.0

    calculated_soc = None
    curve_points = [pt for pt in (day_curve or []) if pt.get("soc") is not None]
    if len(curve_points) >= 2:
        soc0 = float(curve_points[0]["soc"])
        # Quiescent inverter + BMS standby draw (~35 W)
        standby_kw = 0.035

        def integrate(positive_is_charge: bool) -> float:
            soc = soc0
            prev_ts = _parse_ts_seconds(curve_points[0].get("dateStamp") or curve_points[0].get("date"))
            for pt in curve_points[1:]:
                cur_ts = _parse_ts_seconds(pt.get("dateStamp") or pt.get("date"))
                if prev_ts is not None and cur_ts is not None and cur_ts > prev_ts:
                    dt_h = max(1.0 / 60.0, min(0.5, (cur_ts - prev_ts) / 3600.0))
                else:
                    dt_h = 10.0 / 60.0
                prev_ts = cur_ts

                p_kw = float(pt.get("batteryKw") if pt.get("batteryKw") is not None else pt.get("battery") or 0.0)
                if not positive_is_charge:
                    p_kw = -p_kw
                # Trapezoidal / net power with standby adjustment when active
                if p_kw > 0.02:
                    delta_kwh = (p_kw * ETA_ONE_WAY - standby_kw * 0.5) * dt_h
                elif p_kw < -0.02:
                    delta_kwh = ((p_kw / ETA_ONE_WAY) - standby_kw) * dt_h
                else:
                    delta_kwh = -standby_kw * 0.5 * dt_h
                soc = max(dod_floor, min(100.0, soc + (delta_kwh / BATTERY_CAPACITY_KWH) * 100.0))
            return soc

        cand_pos = integrate(True)
        cand_neg = integrate(False)
        calculated_soc = cand_pos if abs(cand_pos - reported_soc_pct) <= abs(cand_neg - reported_soc_pct) else cand_neg
    elif len(curve_points) == 1:
        soc0 = float(curve_points[0]["soc"])
        calculated_soc = max(dod_floor, min(100.0, soc0 + daily_net_delta_pct))
    else:
        calculated_soc = max(dod_floor, min(100.0, reported_soc_pct))

    calculated_soc = round(calculated_soc, 1)
    reported_soc = round(float(reported_soc_pct), 1)
    error_pct = round(reported_soc - calculated_soc, 1)
    abs_err = abs(error_pct)

    if abs_err <= 3.5:
        soc_status = "VALID"
    elif abs_err <= 8.0:
        soc_status = "DRIFT_WARNING"
    else:
        soc_status = "MISMATCH"

    return {
        "battery_capacity_kwh": BATTERY_CAPACITY_KWH,
        "eta_roundtrip": BATTERY_EFFICIENCY_ROUNDTRIP,
        "dod_floor_pct": dod_floor,
        "reported_soc_pct": reported_soc,
        "calculated_soc_pct": calculated_soc,
        "soc_error_pct": error_pct,
        "soc_status": soc_status,
        "daily_net_soc_delta_pct": round(daily_net_delta_pct, 1),
        "true_charging_kwh": round(true_chg, 2),
        "true_discharging_kwh": round(true_dis, 2),
    }


def evaluate_weather_pv_expectation(
    pv_w: float,
    shading: dict[str, Any],
    weather: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """Check actual PV output against WeatherAPI cloud, rain, UV, and <10:30 AM shading."""
    if not weather:
        return None
    cloud_pct = float(weather.get("cloudPct") or 0.0)
    precip_mm = float(weather.get("precipMm") or 0.0)
    uv = float(weather.get("uv") or 0.0)
    temp_c = float(weather.get("tempC") or 0.0)
    condition = str(weather.get("condition") or "")
    is_day = bool(weather.get("isDay", True))
    hour = float(shading.get("hour_float") or 12.0)

    if not is_day or hour < 6.0 or hour > 18.5:
        return {
            "location": weather.get("location", "Manipay, Jaffna"),
            "condition": condition,
            "temp_c": temp_c,
            "cloud_pct": cloud_pct,
            "precip_mm": precip_mm,
            "uv": uv,
            "is_day": False,
            "actual_pv_w": round(pv_w, 1),
            "weather_expected_pv_w": 0.0,
            "pv_health": "NIGHTTIME",
            "reason": "Nighttime — zero PV expected.",
        }

    # Clear-sky solar elevation bell (6:00 -> 18:30) scaled to 5.8 kWp
    elevation = max(0.0, math.sin(math.pi * (hour - 6.0) / 12.5))
    clear_sky_w = (PV_CAPACITY_KW * 1000.0) * 0.85 * elevation
    shade_factor = 0.35 if shading.get("window") == "MORNING_SHADE" else 1.0
    cloud_factor = max(0.20, 1.0 - 0.72 * (cloud_pct / 100.0))
    is_rain = precip_mm > 0.2 or any(k in condition.lower() for k in ("rain", "thunder", "drizzle", "storm"))
    rain_factor = 0.45 if is_rain else 1.0

    expected_pv_w = round(clear_sky_w * shade_factor * cloud_factor * rain_factor, 1)

    if shading.get("window") == "MORNING_SHADE" and pv_w < expected_pv_w * 0.8:
        health = "WEATHER_EXPLAINED_DROP"
        reason = f"Low PV during morning shading (<10:30 AM) + {condition or 'current weather'} ({cloud_pct:.0f}% cloud)."
    elif (is_rain or cloud_pct >= 65.0) and pv_w < expected_pv_w * 1.15:
        health = "WEATHER_EXPLAINED_DROP"
        reason = f"Reduced PV matches {condition or 'cloudy/rainy weather'} ({cloud_pct:.0f}% cloud, {precip_mm:.1f} mm rain)."
    elif expected_pv_w > 1200.0 and pv_w < expected_pv_w * 0.45:
        health = "UNDERPERFORMING"
        reason = f"Clear/mild weather ({cloud_pct:.0f}% cloud, UV {uv}), yet PV ({pv_w:.0f} W) is below expected ({expected_pv_w:.0f} W)."
    else:
        health = "NORMAL"
        reason = f"PV output ({pv_w:.0f} W) aligns with {condition or 'current weather'} ({cloud_pct:.0f}% cloud)."

    return {
        "location": weather.get("location", "Manipay, Jaffna"),
        "condition": condition,
        "temp_c": temp_c,
        "cloud_pct": cloud_pct,
        "precip_mm": precip_mm,
        "uv": uv,
        "is_day": True,
        "actual_pv_w": round(pv_w, 1),
        "weather_expected_pv_w": expected_pv_w,
        "pv_health": health,
        "reason": reason,
    }


def compute_smart_insights(
    pv_w: float,
    load_w: float,
    batt_w: float,
    soc_pct: float,
    dod_floor: float,
    daily_energy: dict[str, Any],
    shading: dict[str, Any],
    ml_pred: dict[str, Any],
    mode_check: dict[str, Any],
    weather_pv_check: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Compute battery runtime to DOD, self-sufficiency %, and actionable recommendations."""
    usable_kwh = max(0.0, ((soc_pct - dod_floor) / 100.0) * BATTERY_CAPACITY_KWH)
    # Estimate discharge power in kW (positive batt_w when pv < load indicates discharge)
    discharge_kw = max(0.0, batt_w / 1000.0) if pv_w < load_w + 50 and batt_w > 50 else 0.0
    hours_to_dod = round(usable_kwh / discharge_kw, 1) if discharge_kw > 0.05 else None

    load_kwh = float(daily_energy.get("loadKwh") or 0.0)
    buy_kwh = float(daily_energy.get("eBuyKwh") or 0.0)
    self_sufficiency_pct = round(max(0.0, min(100.0, ((load_kwh - buy_kwh) / load_kwh) * 100.0)), 1) if load_kwh > 0.05 else None

    recommendations: list[str] = []
    if soc_pct <= dod_floor + 5.0:
        recommendations.append(
            f"Battery SOC ({soc_pct:.0f}%) is near {dod_floor:.0f}% DOD floor; consider UPS Mode if backup reserve is needed."
        )
    if hours_to_dod is not None and hours_to_dod < 2.0:
        recommendations.append(f"At current discharge ({discharge_kw:.2f} kW), ~{hours_to_dod}h remaining until {dod_floor:.0f}% DOD.")
    expected_pv = ml_pred.get("expected_pv_kw")
    if shading["window"] == "FULL_SUN" and expected_pv and expected_pv > 1.2 and (pv_w / 1000.0) < expected_pv * 0.55:
        recommendations.append(
            f"Post-10:30 PV ({pv_w/1000:.2f} kW) is well below learned baseline ({expected_pv:.2f} kW) — check clouds or shading."
        )
    predicted_mode = ml_pred.get("predicted_mode")
    if predicted_mode and predicted_mode != mode_check["mode"] and (ml_pred.get("mode_confidence") or 0) >= 0.7:
        recommendations.append(
            f"Power flow resembles {predicted_mode} ({int(ml_pred['mode_confidence']*100)}% conf.) while inverter reports {mode_check['mode']}."
        )
    if weather_pv_check and weather_pv_check.get("pv_health") == "UNDERPERFORMING":
        recommendations.append(weather_pv_check["reason"])
    if not recommendations:
        recommendations.append("System operating within learned 5-day baseline, weather expectation, and inverter mode rules.")

    return {
        "usable_kwh_remaining": round(usable_kwh, 2),
        "hours_to_dod": hours_to_dod,
        "self_sufficiency_pct": self_sufficiency_pct,
        "recommendations": recommendations,
    }


@dataclass
class MLState:
    samples_path: Path
    samples: list[dict[str, Any]]
    X_train: np.ndarray | None = None
    X_mean: np.ndarray | None = None
    X_std: np.ndarray | None = None
    y_pv: np.ndarray | None = None
    y_load: np.ndarray | None = None
    y_mode: np.ndarray | None = None
    model_trained: bool = False
    last_trained_at: str | None = None
    mode_counts: dict[str, int] | None = None

    @classmethod
    def load(cls, data_dir: Path) -> "MLState":
        data_dir.mkdir(parents=True, exist_ok=True)
        samples_path = data_dir / "samples.jsonl"
        samples: list[dict[str, Any]] = []
        if samples_path.exists():
            for line in samples_path.read_text(encoding="utf-8").splitlines():
                if line.strip():
                    try:
                        samples.append(json.loads(line))
                    except json.JSONDecodeError:
                        continue
        state = cls(samples_path=samples_path, samples=samples)
        if len(samples) >= MIN_TRAIN_SAMPLES:
            try:
                state.train()
            except Exception:
                pass
        return state

    def _feature_vector(self, row: dict[str, Any]) -> list[float]:
        return [
            float(row.get("hour_float", 12.0)),
            1.0 if row.get("is_full_sun") else 0.0,
            float(row.get("pv_kw", 0.0)),
            float(row.get("load_kw", 0.0)),
            float(row.get("batt_kw", 0.0)),
            float(row.get("grid_kw", 0.0)),
            float(row.get("soc_pct", 50.0)),
            float(row.get("mode_id", 0)),
        ]

    def append_sample(self, row: dict[str, Any]) -> None:
        ts = row.get("timestamp")
        if ts and any(s.get("timestamp") == ts for s in self.samples[-200:]):
            return
        self.samples.append(row)
        with self.samples_path.open("a", encoding="utf-8") as f:
            f.write(json.dumps(row) + "\n")

    def append_bulk(self, rows: list[dict[str, Any]]) -> int:
        existing_ts = {s.get("timestamp") for s in self.samples if s.get("timestamp")}
        added = 0
        with self.samples_path.open("a", encoding="utf-8") as f:
            for row in rows:
                ts = row.get("timestamp")
                if ts and ts in existing_ts:
                    continue
                if ts:
                    existing_ts.add(ts)
                self.samples.append(row)
                f.write(json.dumps(row) + "\n")
                added += 1
        return added

    def train(self) -> dict[str, Any]:
        if len(self.samples) < MIN_TRAIN_SAMPLES:
            raise ValueError(f"Need at least {MIN_TRAIN_SAMPLES} samples to train (have {len(self.samples)}).")
        X = np.array([self._feature_vector(r) for r in self.samples], dtype=float)
        self.X_train = X
        self.X_mean = X.mean(axis=0)
        self.X_std = np.where(X.std(axis=0) > 1e-6, X.std(axis=0), 1.0)
        self.y_pv = np.array([float(r.get("pv_kw", 0.0)) for r in self.samples], dtype=float)
        self.y_load = np.array([float(r.get("load_kw", 0.0)) for r in self.samples], dtype=float)
        self.y_mode = np.array([int(r.get("mode_id", 0)) for r in self.samples], dtype=int)

        counts: dict[str, int] = {}
        for mid in self.y_mode:
            name = ID_TO_MODE.get(int(mid), "General Mode")
            counts[name] = counts.get(name, 0) + 1
        self.mode_counts = counts

        self.model_trained = True
        self.last_trained_at = datetime.utcnow().isoformat() + "Z"
        return {
            "model_trained": True,
            "sample_count": len(self.samples),
            "mode_counts": counts,
            "last_trained_at": self.last_trained_at,
        }

    def score(self, row: dict[str, Any]) -> dict[str, Any]:
        if not self.model_trained or self.X_train is None or self.X_mean is None or self.X_std is None:
            return {
                "anomaly": False,
                "expected_pv_kw": None,
                "expected_load_kw": None,
                "predicted_mode": None,
                "mode_confidence": None,
                "model_trained": False,
            }
        vec = np.array(self._feature_vector(row), dtype=float)
        z_vec = (vec - self.X_mean) / self.X_std
        z_train = (self.X_train - self.X_mean) / self.X_std

        # Nearest-neighbor distance for anomaly detection
        dists = np.linalg.norm(z_train - z_vec, axis=1)
        min_dist = float(np.min(dists))
        anomaly = min_dist > 3.2

        # k-NN regression (time, shading, soc, mode -> expected PV & Load)
        k = min(9, len(self.X_train))
        reg_cols = [0, 1, 6, 7]
        reg_dists = np.linalg.norm(z_train[:, reg_cols] - z_vec[reg_cols], axis=1)
        nn_idx = np.argpartition(reg_dists, k - 1)[:k]
        weights = 1.0 / (reg_dists[nn_idx] + 0.1)
        weights /= weights.sum()
        expected_pv = float(np.sum(self.y_pv[nn_idx] * weights))
        expected_load = float(np.sum(self.y_load[nn_idx] * weights))

        # k-NN mode classifier (time, pv, load, batt, grid, soc -> mode)
        cls_cols = [0, 2, 3, 4, 5, 6]
        cls_dists = np.linalg.norm(z_train[:, cls_cols] - z_vec[cls_cols], axis=1)
        cls_idx = np.argpartition(cls_dists, k - 1)[:k]
        cls_weights = 1.0 / (cls_dists[cls_idx] + 0.1)
        cls_weights /= cls_weights.sum()
        mode_scores: dict[int, float] = {}
        for idx, w in zip(cls_idx, cls_weights):
            m = int(self.y_mode[idx])
            mode_scores[m] = mode_scores.get(m, 0.0) + float(w)
        best_mode_id = max(mode_scores, key=mode_scores.get)
        predicted_mode = ID_TO_MODE.get(best_mode_id, "General Mode")
        mode_confidence = round(mode_scores[best_mode_id], 2)

        return {
            "anomaly": anomaly,
            "expected_pv_kw": round(max(0.0, expected_pv), 2),
            "expected_load_kw": round(max(0.0, expected_load), 2),
            "predicted_mode": predicted_mode,
            "mode_confidence": mode_confidence,
            "model_trained": True,
        }


SITE_LAT_DEG = float(os.getenv("SITE_LAT_DEG", "9.7269"))
SITE_LNG_DEG = float(os.getenv("SITE_LNG_DEG", "79.9917"))
PV_TILT_DEG = float(os.getenv("PV_TILT_DEG", "8.0"))
PV_AZIMUTH_DEG = float(os.getenv("PV_AZIMUTH_DEG", "315.0"))  # Compass degrees: 0=N, 90=E, 180=S, 270=W, 315=NW
INVERTER_MAX_AC_KW = float(os.getenv("INVERTER_MAX_AC_KW", "5.0"))


def clear_sky_pv_kw(date_str: str, hour_float: float, temp_c: float = 29.0) -> float:
    """Physical tilted POA clear-sky PV estimate (kW) for site lat/lng, tilt, and azimuth."""
    if hour_float < 5.75 or hour_float > 18.5:
        return 0.0
    try:
        dt = datetime.strptime(date_str[:10], "%Y-%m-%d")
        doy = dt.timetuple().tm_yday
    except Exception:
        doy = 180
    # Solar declination & hour angle (UTC+5:30 -> solar noon ~12:10 local)
    decl = math.radians(23.44 * math.sin(math.radians((360.0 / 365.0) * (doy - 81))))
    lat = math.radians(SITE_LAT_DEG)
    solar_time = hour_float + (4.0 * (SITE_LNG_DEG - 82.5)) / 60.0
    hour_angle = math.radians(15.0 * (solar_time - 12.0))
    sin_elev = math.sin(lat) * math.sin(decl) + math.cos(lat) * math.cos(decl) * math.cos(hour_angle)
    if sin_elev <= 0.02:
        return 0.0

    # Plane-of-Array (POA) incidence factor for panel tilt & compass azimuth (North-East-Up dot product)
    sin_zen = math.sqrt(max(1e-8, 1.0 - sin_elev * sin_elev))
    s_n = math.sin(decl) * math.cos(lat) - math.cos(decl) * math.sin(lat) * math.cos(hour_angle)
    s_e = -math.cos(decl) * math.sin(hour_angle)
    s_u = sin_elev
    tilt_rad = math.radians(PV_TILT_DEG)
    az_rad = math.radians(PV_AZIMUTH_DEG)
    p_n = math.sin(tilt_rad) * math.cos(az_rad)
    p_e = math.sin(tilt_rad) * math.sin(az_rad)
    p_u = math.cos(tilt_rad)
    # Normalize horizontal sun components only if needed (s_n^2 + s_e^2 == sin_zen^2 already)
    cos_aoi = max(0.0, p_n * s_n + p_e * s_e + p_u * s_u)
    poa_ratio = max(0.55, min(1.25, 0.85 * (cos_aoi / max(0.15, sin_elev)) + 0.15))

    # Air-mass & temperature derating (~-0.38%/C above 25C)
    temp_factor = max(0.82, min(1.04, 1.0 - 0.0038 * (temp_c - 25.0)))
    dc_kw = PV_CAPACITY_KW * (sin_elev ** 1.15) * poa_ratio * temp_factor
    return min(INVERTER_MAX_AC_KW, max(0.0, dc_kw))


@dataclass
class HourlyPVForecaster:
    """Physics + Pure-NumPy Non-Linear Ensemble (RBF Kernel Ridge + Boosted Stumps) for Today & Tomorrow PV."""

    samples_path: Path
    samples: list[dict[str, Any]]
    Z_train: np.ndarray | None = None
    X_mean: np.ndarray | None = None
    X_std: np.ndarray | None = None
    alpha: np.ndarray | None = None
    stumps: list[dict[str, float]] | None = None
    y_mean: float = 1.0
    gamma: float = 0.15
    lam: float = 0.25
    kr_weight: float = 0.55
    hour_shade: dict[int, float] | None = None
    accuracy_pct: float | None = None
    mae_kw: float | None = None
    model_trained: bool = False
    last_trained_at: str | None = None

    @classmethod
    def load(cls, data_dir: Path) -> "HourlyPVForecaster":
        data_dir.mkdir(parents=True, exist_ok=True)
        samples_path = data_dir / "hourly_pv_samples.jsonl"
        samples: list[dict[str, Any]] = []
        if samples_path.exists():
            for line in samples_path.read_text(encoding="utf-8").splitlines():
                if line.strip():
                    try:
                        samples.append(json.loads(line))
                    except json.JSONDecodeError:
                        continue
        state = cls(samples_path=samples_path, samples=samples)
        if len(samples) >= 12:
            try:
                state.train()
            except Exception:
                pass
        return state

    def _design_row(self, row: dict[str, Any]) -> list[float]:
        hour = float(row.get("hour", 12))
        rad = 2.0 * math.pi * (hour / 24.0)
        sw = max(0.0, float(row.get("shortwave_radiation", row.get("shortwave_rad_wm2", 0.0)) or 0.0))
        gti = max(0.0, float(row.get("global_tilted_irradiance", sw) or sw))
        terr = max(100.0, float(row.get("terrestrial_radiation", 1000.0) or 1000.0))
        kt = max(0.0, min(1.1, sw / terr)) if sw > 0 else 0.0
        wind = max(0.0, float(row.get("wind_speed_10m", 0.0) or 0.0))
        dr = max(0.0, float(row.get("direct_radiation", row.get("direct_rad_wm2", 0.0)) or 0.0))
        df = max(0.0, float(row.get("diffuse_radiation", row.get("diffuse_rad_wm2", 0.0)) or 0.0))
        sun_dur = max(0.0, float(row.get("sunshine_duration", row.get("sunshine_duration_s", 0.0)) or 0.0))
        cloud = max(0.0, min(1.0, float(row.get("cloud_pct", 0.0) or 0.0) / 100.0))
        c_low = max(0.0, min(1.0, float(row.get("cloud_cover_low", row.get("cloud_low_pct", row.get("cloud_pct", 0.0))) or 0.0) / 100.0))
        c_mid = max(0.0, min(1.0, float(row.get("cloud_cover_mid", row.get("cloud_mid_pct", row.get("cloud_pct", 0.0))) or 0.0) / 100.0))
        c_high = max(0.0, min(1.0, float(row.get("cloud_cover_high", row.get("cloud_high_pct", row.get("cloud_pct", 0.0))) or 0.0) / 100.0))
        precip = max(0.0, float(row.get("precip_mm", 0.0) or 0.0))
        temp = float(row.get("temp_c", 29.0) or 29.0) / 40.0
        hum = max(0.0, min(1.0, float(row.get("humidity", row.get("humidity_pct", 75.0)) or 75.0) / 100.0))
        uv = max(0.0, float(row.get("uv", 0.0) or 0.0) / 10.0)
        is_shade = 1.0 if hour < 10.5 else 0.0
        daylight_prog = max(0.0, min(1.0, (hour - 6.0) / 12.0))
        return [
            math.sin(rad),
            math.cos(rad),
            min(1.2, sw / 1000.0),
            min(1.2, gti / 1000.0),
            kt,
            min(1.2, dr / 1000.0),
            min(1.2, df / 600.0),
            min(1.0, sun_dur / 3600.0),
            cloud,
            c_low,
            c_mid,
            c_high,
            min(1.0, precip / 5.0),
            temp,
            min(1.5, wind / 15.0),
            hum,
            uv,
            is_shade,
            daylight_prog,
        ]

    def _fit_boosted_stumps(
        self,
        X: np.ndarray,
        targets: np.ndarray,
        w: np.ndarray,
        n_estimators: int = 35,
        lr: float = 0.12,
    ) -> list[dict[str, float]]:
        stumps: list[dict[str, float]] = []
        pred = np.zeros(len(targets), dtype=float)
        n_features = X.shape[1]
        for _ in range(n_estimators):
            res = targets - pred
            best_loss = float("inf")
            best_stump: dict[str, float] | None = None
            best_update: np.ndarray | None = None
            for feat in range(n_features):
                col = X[:, feat]
                uniq = np.unique(col)
                if len(uniq) < 2:
                    continue
                if len(uniq) > 12:
                    thresholds = np.quantile(col, np.linspace(0.08, 0.92, 12))
                else:
                    thresholds = 0.5 * (uniq[:-1] + uniq[1:])
                for thresh in thresholds:
                    left = col <= thresh
                    right = ~left
                    w_l = float(np.sum(w[left]))
                    w_r = float(np.sum(w[right]))
                    if w_l < 1e-6 or w_r < 1e-6:
                        continue
                    v_l = float(np.sum(w[left] * res[left]) / w_l)
                    v_r = float(np.sum(w[right] * res[right]) / w_r)
                    stump_pred = np.where(left, v_l, v_r)
                    loss = float(np.sum(w * (res - stump_pred) ** 2))
                    if loss < best_loss:
                        best_loss = loss
                        best_stump = {
                            "feat": int(feat),
                            "thresh": float(thresh),
                            "left_val": float(v_l * lr),
                            "right_val": float(v_r * lr),
                        }
                        best_update = stump_pred * lr
            if best_stump is None or best_update is None:
                break
            stumps.append(best_stump)
            pred += best_update
        return stumps

    def _predict_stumps_vec(self, X: np.ndarray) -> np.ndarray:
        if not self.stumps:
            return np.zeros(X.shape[0], dtype=float)
        out = np.zeros(X.shape[0], dtype=float)
        for s in self.stumps:
            col = X[:, int(s["feat"])]
            out += np.where(col <= float(s["thresh"]), float(s["left_val"]), float(s["right_val"]))
        return out

    def append_bulk(self, rows: list[dict[str, Any]]) -> int:
        by_key = {r.get("date_hour"): r for r in self.samples if r.get("date_hour")}
        added = 0
        for row in rows:
            key = row.get("date_hour")
            if not key:
                continue
            if key not in by_key:
                added += 1
            by_key[key] = row
        self.samples = sorted(by_key.values(), key=lambda r: str(r.get("date_hour", "")))
        with self.samples_path.open("w", encoding="utf-8") as f:
            for r in self.samples:
                f.write(json.dumps(r) + "\n")
        return added

    def train(self) -> dict[str, Any]:
        if len(self.samples) < 12:
            raise ValueError(f"Need at least 12 hourly samples to train PV forecaster (have {len(self.samples)}).")

        day_samples = []
        dates_sorted = sorted({str(r.get("date_hour", ""))[:10] for r in self.samples if r.get("date_hour")})
        date_rank = {d: len(dates_sorted) - 1 - i for i, d in enumerate(dates_sorted)}

        hour_ratios: dict[int, list[float]] = {}
        for r in self.samples:
            hr = int(r.get("hour", 0))
            dh = str(r.get("date_hour", ""))
            cs = clear_sky_pv_kw(dh[:10], hr + 0.5, float(r.get("temp_c", 29.0)))
            if cs < 0.25:
                continue
            actual = max(0.0, float(r.get("actual_pv_kw", 0.0)))
            ratio = max(0.0, min(1.15, actual / cs))
            day_samples.append((r, cs, ratio, date_rank.get(dh[:10], 0)))
            if float(r.get("cloud_pct", 0.0)) <= 45.0 and float(r.get("precip_mm", 0.0)) <= 0.1:
                hour_ratios.setdefault(hr, []).append(ratio)

        self.hour_shade = {}
        for hr in range(6, 19):
            vals = hour_ratios.get(hr, [])
            if vals:
                self.hour_shade[hr] = float(np.median(vals))
            else:
                self.hour_shade[hr] = 0.42 if hr < 10 else (0.72 if hr == 10 else 0.92)

        if len(day_samples) >= 6:
            X = np.array([self._design_row(r) for r, _, _, _ in day_samples], dtype=float)
            self.X_mean = X.mean(axis=0)
            self.X_std = np.where(X.std(axis=0) > 1e-6, X.std(axis=0), 1.0)
            Z = (X - self.X_mean) / self.X_std
            self.Z_train = Z

            y = np.array(
                [ratio / max(0.2, self.hour_shade.get(int(r.get("hour", 12)), 0.9)) for r, _, ratio, _ in day_samples],
                dtype=float,
            )
            self.y_mean = float(np.mean(y))
            y_centered = y - self.y_mean

            # Adaptive RBF bandwidth via median pairwise distance
            diff = Z[:, None, :] - Z[None, :, :]
            d2 = np.sum(diff * diff, axis=2)
            med_d2 = float(np.median(d2[d2 > 0])) if np.any(d2 > 0) else 4.0
            self.gamma = 1.0 / max(1.0, med_d2)
            K = np.exp(-self.gamma * d2)

            # Recency-weighted Kernel Ridge solve + Leave-One-Day-Out CV auto-tuning
            w = np.array([math.exp(-0.08 * age) for _, _, _, age in day_samples], dtype=float)
            sw = np.sqrt(w)
            base_kw = np.array([cs * self.hour_shade.get(int(r.get("hour", 12)), 0.9) for r, cs, _, _ in day_samples], dtype=float)
            actuals = np.array([max(0.0, float(r.get("actual_pv_kw", 0.0))) for r, _, _, _ in day_samples], dtype=float)

            best_lam = 0.25
            best_kr_w = 0.55
            cv_mae_kw: float | None = None
            sample_dates = [str(r.get("date_hour", ""))[:10] for r, _, _, _ in day_samples]
            eval_dates = sorted(set(sample_dates))[-10:]
            if len(eval_dates) >= 3 and len(day_samples) >= 12:
                stump_oof = np.zeros(len(day_samples), dtype=float)
                oof_mask = np.zeros(len(day_samples), dtype=bool)
                for val_d in eval_dates:
                    val_idx = np.array([i for i, d in enumerate(sample_dates) if d == val_d], dtype=int)
                    tr_idx = np.array([i for i, d in enumerate(sample_dates) if d != val_d], dtype=int)
                    if len(tr_idx) < 6 or len(val_idx) == 0:
                        continue
                    oof_mask[val_idx] = True
                    y_tr_mean = float(np.mean(y[tr_idx]))
                    stumps_tr = self._fit_boosted_stumps(X[tr_idx], y[tr_idx] - y_tr_mean, w[tr_idx], n_estimators=35, lr=0.12)
                    if stumps_tr:
                        out_s = np.zeros(len(val_idx), dtype=float)
                        X_v = X[val_idx]
                        for s in stumps_tr:
                            col = X_v[:, int(s["feat"])]
                            out_s += np.where(col <= float(s["thresh"]), float(s["left_val"]), float(s["right_val"]))
                        stump_oof[val_idx] = out_s + y_tr_mean
                    else:
                        stump_oof[val_idx] = y_tr_mean

                best_cv_mae = float("inf")
                for cand_lam in (0.05, 0.15, 0.35, 0.75, 1.5):
                    kr_oof = np.zeros(len(day_samples), dtype=float)
                    for val_d in eval_dates:
                        val_idx = np.array([i for i, d in enumerate(sample_dates) if d == val_d], dtype=int)
                        tr_idx = np.array([i for i, d in enumerate(sample_dates) if d != val_d], dtype=int)
                        if len(tr_idx) < 6 or len(val_idx) == 0:
                            continue
                        y_tr_mean = float(np.mean(y[tr_idx]))
                        sw_tr = sw[tr_idx]
                        K_tr = (sw_tr[:, None] * K[np.ix_(tr_idx, tr_idx)]) * sw_tr[None, :]
                        beta_tr = np.linalg.solve(K_tr + cand_lam * np.eye(len(tr_idx)), sw_tr * (y[tr_idx] - y_tr_mean))
                        alpha_tr = sw_tr * beta_tr
                        kr_oof[val_idx] = K[np.ix_(val_idx, tr_idx)] @ alpha_tr + y_tr_mean

                    for cand_kw in (0.25, 0.45, 0.55, 0.70, 0.85):
                        blend_mult = np.clip(cand_kw * kr_oof[oof_mask] + (1.0 - cand_kw) * stump_oof[oof_mask], 0.1, 1.3)
                        cv_preds = np.clip(blend_mult * base_kw[oof_mask], 0.0, INVERTER_MAX_AC_KW)
                        c_mae = float(np.mean(np.abs(actuals[oof_mask] - cv_preds)))
                        if c_mae < best_cv_mae:
                            best_cv_mae = c_mae
                            best_lam = cand_lam
                            best_kr_w = cand_kw
                cv_mae_kw = round(best_cv_mae, 3)

            self.lam = best_lam
            self.kr_weight = best_kr_w
            K_w = (sw[:, None] * K) * sw[None, :]
            beta = np.linalg.solve(K_w + self.lam * np.eye(len(Z)), sw * y_centered)
            self.alpha = sw * beta

            # Pure-NumPy Boosted Decision Stumps ensemble member
            self.stumps = self._fit_boosted_stumps(X, y_centered, w, n_estimators=35, lr=0.12)

            kr_mult = K @ self.alpha + self.y_mean
            stump_mult = self._predict_stumps_vec(X) + self.y_mean
            preds_mult = np.clip(self.kr_weight * kr_mult + (1.0 - self.kr_weight) * stump_mult, 0.1, 1.3)
            preds = np.clip(preds_mult * base_kw, 0.0, INVERTER_MAX_AC_KW)
            mae = float(np.mean(np.abs(actuals - preds)))
            mean_act = max(0.5, float(np.mean(actuals)))
            self.mae_kw = round(mae, 3)
            self.accuracy_pct = round(max(0.0, min(99.9, (1.0 - mae / mean_act) * 100.0)), 1)
        else:
            self.Z_train = None
            self.alpha = None
            self.stumps = None
            self.mae_kw = None
            self.accuracy_pct = None
            cv_mae_kw = None

        self.model_trained = True
        self.last_trained_at = datetime.utcnow().isoformat() + "Z"
        return {
            "model_trained": True,
            "hourly_sample_count": len(self.samples),
            "training_days": len(dates_sorted),
            "accuracy_pct": self.accuracy_pct,
            "mae_kw": self.mae_kw,
            "cv_mae_kw": cv_mae_kw,
            "lam": self.lam,
            "kr_weight": self.kr_weight,
            "last_trained_at": self.last_trained_at,
        }

    def export_state(self) -> dict[str, Any]:
        return {
            "model_trained": self.model_trained,
            "last_trained_at": self.last_trained_at,
            "accuracy_pct": self.accuracy_pct,
            "mae_kw": self.mae_kw,
            "y_mean": self.y_mean,
            "gamma": self.gamma,
            "lam": self.lam,
            "kr_weight": self.kr_weight,
            "hour_shade": {str(k): v for k, v in (self.hour_shade or {}).items()},
            "Z_train": self.Z_train.tolist() if self.Z_train is not None else None,
            "X_mean": self.X_mean.tolist() if self.X_mean is not None else None,
            "X_std": self.X_std.tolist() if self.X_std is not None else None,
            "alpha": self.alpha.tolist() if self.alpha is not None else None,
            "stumps": self.stumps,
            "samples": self.samples,
        }

    def import_state(self, state: dict[str, Any]) -> dict[str, Any]:
        samples = state.get("samples")
        if isinstance(samples, list):
            self.samples = sorted(
                [r for r in samples if isinstance(r, dict) and r.get("date_hour")],
                key=lambda r: str(r.get("date_hour", "")),
            )
            with self.samples_path.open("w", encoding="utf-8") as f:
                for r in self.samples:
                    f.write(json.dumps(r) + "\n")
        self.model_trained = bool(state.get("model_trained", False))
        self.last_trained_at = state.get("last_trained_at")
        self.accuracy_pct = state.get("accuracy_pct")
        self.mae_kw = state.get("mae_kw")
        self.y_mean = float(state.get("y_mean", 1.0))
        self.gamma = float(state.get("gamma", 0.15))
        self.lam = float(state.get("lam", 0.25))
        self.kr_weight = float(state.get("kr_weight", 0.55))
        hs = state.get("hour_shade") or {}
        self.hour_shade = {int(k): float(v) for k, v in hs.items()}
        self.Z_train = np.array(state["Z_train"], dtype=float) if state.get("Z_train") is not None else None
        self.X_mean = np.array(state["X_mean"], dtype=float) if state.get("X_mean") is not None else None
        self.X_std = np.array(state["X_std"], dtype=float) if state.get("X_std") is not None else None
        self.alpha = np.array(state["alpha"], dtype=float) if state.get("alpha") is not None else None
        self.stumps = state.get("stumps")
        return {
            "model_trained": self.model_trained,
            "hourly_sample_count": len(self.samples),
            "accuracy_pct": self.accuracy_pct,
            "mae_kw": self.mae_kw,
            "last_trained_at": self.last_trained_at,
        }

    def _predict_single_kw(self, row: dict[str, Any]) -> float:
        hour = int(row.get("hour", 0))
        is_day = bool(row.get("is_day", 6 <= hour <= 18))
        if not is_day or hour < 6 or hour > 18:
            return 0.0
        dh = str(row.get("date_hour", ""))
        cs = clear_sky_pv_kw(dh[:10], hour + 0.5, float(row.get("temp_c", 29.0)))
        if cs <= 0.0:
            return 0.0
        shade = (self.hour_shade or {}).get(hour, 0.42 if hour < 10 else (0.72 if hour == 10 else 0.92))
        if self.alpha is not None and self.Z_train is not None and self.X_mean is not None and self.X_std is not None:
            x_row = np.array(self._design_row(row), dtype=float)
            z_star = (x_row - self.X_mean) / self.X_std
            d2 = np.sum((self.Z_train - z_star) ** 2, axis=1)
            k_star = np.exp(-self.gamma * d2)
            kr_mult = float(np.dot(k_star, self.alpha) + self.y_mean)
            if self.stumps:
                stump_mult = float(self._predict_stumps_vec(x_row[None, :])[0] + self.y_mean)
                mult = self.kr_weight * kr_mult + (1.0 - self.kr_weight) * stump_mult
            else:
                mult = kr_mult
            mult = max(0.12, min(1.30, mult))
        else:
            cloud = float(row.get("cloud_pct", 0.0))
            mult = max(0.2, 1.0 - 0.7 * (cloud / 100.0))
        return round(max(0.0, min(INVERTER_MAX_AC_KW, cs * shade * mult)), 2)

    def predict_hours(
        self,
        forecast_hours: list[dict[str, Any]],
        today_actual_hours: dict[int, float] | None = None,
    ) -> dict[str, Any]:
        days = len({str(r.get("date_hour", ""))[:10] for r in self.samples if r.get("date_hour")})
        if not self.model_trained:
            return {
                "model_trained": False,
                "hourly_sample_count": len(self.samples),
                "training_days": days,
                "accuracy_pct": None,
                "mae_kw": None,
                "today_predicted_kwh": None,
                "tomorrow_predicted_kwh": None,
                "today_hourly": [],
                "tomorrow_hourly": [],
            }

        hourly_out = [
            {
                "date_hour": str(row.get("date_hour", "")),
                "hour": int(row.get("hour", 0)),
                "predicted_pv_kw": self._predict_single_kw(row),
                "cloud_pct": float(row.get("cloud_pct", 0.0)),
                "precip_mm": float(row.get("precip_mm", 0.0)),
            }
            for row in forecast_hours
        ]

        dates = sorted({h["date_hour"][:10] for h in hourly_out if len(h["date_hour"]) >= 10})
        today_str = dates[0] if len(dates) >= 1 else ""
        tomorrow_str = dates[1] if len(dates) >= 2 else ""
        today_hourly = [h for h in hourly_out if h["date_hour"].startswith(today_str)] if today_str else []
        tomorrow_hourly = [h for h in hourly_out if h["date_hour"].startswith(tomorrow_str)] if tomorrow_str else []

        # Intraday live calibration for Today using completed hours
        calibration_factor = 1.0
        if today_actual_hours and today_hourly:
            act_sum = 0.0
            pred_sum = 0.0
            for h in today_hourly:
                hr = h["hour"]
                if hr in today_actual_hours and h["predicted_pv_kw"] > 0.1:
                    act_sum += float(today_actual_hours[hr])
                    pred_sum += h["predicted_pv_kw"]
            if pred_sum > 0.5:
                raw_ratio = act_sum / pred_sum
                calibration_factor = round(max(0.75, min(1.25, 1.0 + 0.6 * (raw_ratio - 1.0))), 3)
                for h in today_hourly:
                    if h["hour"] in today_actual_hours:
                        h["predicted_pv_kw"] = round(float(today_actual_hours[h["hour"]]), 2)
                    else:
                        h["predicted_pv_kw"] = round(min(INVERTER_MAX_AC_KW, h["predicted_pv_kw"] * calibration_factor), 2)

        return {
            "model_trained": True,
            "hourly_sample_count": len(self.samples),
            "training_days": days,
            "accuracy_pct": self.accuracy_pct,
            "mae_kw": self.mae_kw,
            "calibration_factor": calibration_factor,
            "today_date": today_str,
            "tomorrow_date": tomorrow_str,
            "today_predicted_kwh": round(sum(h["predicted_pv_kw"] for h in today_hourly), 2),
            "tomorrow_predicted_kwh": round(sum(h["predicted_pv_kw"] for h in tomorrow_hourly), 2),
            "today_hourly": today_hourly,
            "tomorrow_hourly": tomorrow_hourly,
            "last_trained_at": self.last_trained_at,
        }
