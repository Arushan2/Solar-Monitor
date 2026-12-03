"""FastAPI ML & Inverter Intelligence service for Solar Monitor."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

from intelligence import (
    BATTERY_CAPACITY_KWH,
    INVERTER_MAX_POWER_W,
    INVERTER_MODEL,
    MIN_TRAIN_SAMPLES,
    MODE_IDS,
    PV_CAPACITY_KW,
    HourlyPVForecaster,
    MLState,
    calculate_and_verify_soc,
    compute_smart_insights,
    evaluate_mode_behavior,
    evaluate_weather_pv_expectation,
    get_shading_status,
    infer_mode_from_power_flow,
)

app = FastAPI(title="Sunways Solar ML & Intelligence", version="1.2.0")
DATA_DIR = Path("/tmp/solar-ml-data") if os.environ.get("VERCEL") else Path(__file__).resolve().parent / "data"
ml_state = MLState.load(DATA_DIR)
pv_forecaster = HourlyPVForecaster.load(DATA_DIR)
latest_report: dict[str, Any] = {
    "status": "WAITING_FOR_DATA",
    "inverter_model": INVERTER_MODEL,
    "pv_capacity_kwp": PV_CAPACITY_KW,
    "battery_capacity_kwh": BATTERY_CAPACITY_KWH,
    "active_mode": "General Mode",
    "mode_check": None,
    "soc_verification": None,
    "shading_window": get_shading_status(),
    "ml_prediction": {"anomaly": False, "expected_pv_kw": None, "model_trained": ml_state.model_trained},
    "insights": None,
    "sample_count": len(ml_state.samples),
    "mode_counts": ml_state.mode_counts or {},
    "model_trained": ml_state.model_trained,
    "min_train_samples": MIN_TRAIN_SAMPLES,
}


class IngestPayload(BaseModel):
    timestamp: str | None = None
    stationId: str = "1969676104058744834"
    stationName: str = ""
    timezone: str = "Asia/Colombo"
    live: dict[str, Any] = Field(default_factory=dict)
    device: dict[str, Any] = Field(default_factory=dict)
    dailyEnergy: dict[str, Any] = Field(default_factory=dict)
    weather: dict[str, Any] | None = None
    dayCurve: list[dict[str, Any]] = Field(default_factory=list)


class BackfillPayload(BaseModel):
    timezone: str = "Asia/Colombo"
    points: list[dict[str, Any]] = Field(default_factory=list)
    autoTrain: bool = True


class PVTrainPayload(BaseModel):
    samples: list[dict[str, Any]] = Field(default_factory=list)
    forecast_hours: list[dict[str, Any]] = Field(default_factory=list)
    today_actual_hours: dict[int, float] | None = None


class PVPredictPayload(BaseModel):
    forecast_hours: list[dict[str, Any]] = Field(default_factory=list)
    today_actual_hours: dict[int, float] | None = None


def mode_is_ongrid(raw_mode: str) -> bool:
    return "off" not in str(raw_mode).lower()


def evaluate_snapshot(payload: IngestPayload, persist: bool = True) -> dict[str, Any]:
    live = payload.live
    device = payload.device
    pv_w = float(live.get("pacW") or 0.0)
    load_w = float(live.get("pLoadW") or 0.0)
    batt_w = float(live.get("batteryPW") or 0.0)
    grid_w = float(live.get("pmeterTotalW") or 0.0)
    soc_pct = float(live.get("soc") or 0.0)
    raw_mode = device.get("hybirdWorkMode") or "General Mode"

    shading = get_shading_status(payload.timestamp, payload.timezone)
    mode_check = evaluate_mode_behavior(
        mode=raw_mode,
        pv_w=pv_w,
        load_w=load_w,
        batt_w=batt_w,
        grid_w=grid_w,
        soc_pct=soc_pct,
        grid_online=mode_is_ongrid(raw_mode),
    )
    soc_verification = calculate_and_verify_soc(
        reported_soc_pct=soc_pct,
        daily_energy=payload.dailyEnergy,
        day_curve=payload.dayCurve,
        is_offgrid=(mode_check["mode"] == "Off-Grid Mode"),
    )

    sample_row = {
        "timestamp": payload.timestamp,
        "hour_float": shading["hour_float"],
        "is_full_sun": shading["window"] == "FULL_SUN",
        "pv_kw": round(pv_w / 1000.0, 3),
        "load_kw": round(load_w / 1000.0, 3),
        "batt_kw": round(batt_w / 1000.0, 3),
        "grid_kw": round(grid_w / 1000.0, 3),
        "soc_pct": soc_pct,
        "mode_id": mode_check["mode_id"],
    }
    if persist:
        ml_state.append_sample(sample_row)

    ml_pred = ml_state.score(sample_row)
    weather_pv_check = evaluate_weather_pv_expectation(
        pv_w=pv_w,
        shading=shading,
        weather=payload.weather,
    )
    insights = compute_smart_insights(
        pv_w=pv_w,
        load_w=load_w,
        batt_w=batt_w,
        soc_pct=soc_pct,
        dod_floor=mode_check["dod_floor_pct"],
        daily_energy=payload.dailyEnergy,
        shading=shading,
        ml_pred=ml_pred,
        mode_check=mode_check,
        weather_pv_check=weather_pv_check,
    )

    overall = "NORMAL"
    if mode_check["status"] == "ALERT" or soc_verification["soc_status"] == "MISMATCH":
        overall = "ALERT"
    elif (
        mode_check["status"] == "WARNING"
        or soc_verification["soc_status"] == "DRIFT_WARNING"
        or ml_pred.get("anomaly")
        or (weather_pv_check and weather_pv_check.get("pv_health") == "UNDERPERFORMING")
    ):
        overall = "WARNING"

    return {
        "status": overall,
        "timestamp": payload.timestamp,
        "station_id": payload.stationId,
        "inverter_model": device.get("model") or INVERTER_MODEL,
        "inverter_max_power_w": INVERTER_MAX_POWER_W,
        "pv_capacity_kwp": PV_CAPACITY_KW,
        "battery_capacity_kwh": BATTERY_CAPACITY_KWH,
        "active_mode": mode_check["mode"],
        "mode_check": mode_check,
        "soc_verification": soc_verification,
        "shading_window": shading,
        "weather_pv_check": weather_pv_check,
        "ml_prediction": ml_pred,
        "insights": insights,
        "sample_count": len(ml_state.samples),
        "mode_counts": ml_state.mode_counts or {},
        "model_trained": ml_state.model_trained,
        "min_train_samples": MIN_TRAIN_SAMPLES,
    }


@app.get("/health")
def health() -> dict[str, Any]:
    return {"ok": True, "samples": len(ml_state.samples), "model_trained": ml_state.model_trained}


@app.get("/status")
def status() -> dict[str, Any]:
    return {
        **latest_report,
        "sample_count": len(ml_state.samples),
        "mode_counts": ml_state.mode_counts or {},
        "model_trained": ml_state.model_trained,
    }


@app.post("/ingest")
def ingest(payload: IngestPayload) -> dict[str, Any]:
    global latest_report
    latest_report = evaluate_snapshot(payload, persist=True)
    return latest_report


@app.post("/backfill")
def backfill(payload: BackfillPayload) -> dict[str, Any]:
    rows: list[dict[str, Any]] = []
    for pt in payload.points:
        ts = pt.get("dateStamp") or pt.get("timestamp")
        if not ts:
            continue
        pv_kw = float(pt.get("powerKw") or 0.0)
        load_kw = float(pt.get("loadPowerKw") or 0.0)
        batt_kw = float(pt.get("batteryKw") or 0.0)
        grid_kw = float(pt.get("pMeterKw") or 0.0)
        soc_pct = float(pt.get("soc") if pt.get("soc") is not None else 50.0)
        shading = get_shading_status(str(ts), payload.timezone)
        mode_name = pt.get("mode") or infer_mode_from_power_flow(
            pv_kw=pv_kw,
            load_kw=load_kw,
            batt_kw=batt_kw,
            grid_kw=grid_kw,
            soc_pct=soc_pct,
            hour_float=shading["hour_float"],
        )
        rows.append(
            {
                "timestamp": str(ts),
                "hour_float": shading["hour_float"],
                "is_full_sun": shading["window"] == "FULL_SUN",
                "pv_kw": round(pv_kw, 3),
                "load_kw": round(load_kw, 3),
                "batt_kw": round(batt_kw, 3),
                "grid_kw": round(grid_kw, 3),
                "soc_pct": soc_pct,
                "mode_id": MODE_IDS.get(mode_name, 0),
            }
        )

    added = ml_state.append_bulk(rows)
    train_res = None
    if payload.autoTrain and len(ml_state.samples) >= MIN_TRAIN_SAMPLES:
        train_res = ml_state.train()
        latest_report["model_trained"] = True
        latest_report["mode_counts"] = ml_state.mode_counts or {}

    return {
        "added": added,
        "total_samples": len(ml_state.samples),
        "trained": train_res,
    }


@app.post("/train")
def train() -> dict[str, Any]:
    try:
        res = ml_state.train()
        latest_report["model_trained"] = True
        latest_report["mode_counts"] = ml_state.mode_counts or {}
        return res
    except ValueError as err:
        raise HTTPException(status_code=400, detail=str(err)) from err


@app.post("/pv-forecast/train")
def pv_forecast_train(payload: PVTrainPayload) -> dict[str, Any]:
    added = pv_forecaster.append_bulk(payload.samples)
    train_res = None
    if len(pv_forecaster.samples) >= 12:
        train_res = pv_forecaster.train()
    prediction = (
        pv_forecaster.predict_hours(payload.forecast_hours, payload.today_actual_hours)
        if payload.forecast_hours
        else None
    )
    return {
        "added": added,
        "trained": train_res,
        "prediction": prediction,
    }


@app.post("/pv-forecast/predict")
def pv_forecast_predict(payload: PVPredictPayload) -> dict[str, Any]:
    return pv_forecaster.predict_hours(payload.forecast_hours, payload.today_actual_hours)


@app.get("/pv-forecast/export-model")
def pv_forecast_export() -> dict[str, Any]:
    return pv_forecaster.export_state()


@app.post("/pv-forecast/import-model")
def pv_forecast_import(state: dict[str, Any]) -> dict[str, Any]:
    ok = pv_forecaster.import_state(state)
    return {"ok": ok, "model_trained": pv_forecaster.model_trained}


@app.post("/test-trigger")
def test_trigger() -> dict[str, Any]:
    synthetic = IngestPayload(
        timestamp="2026-12-01T11:30:00+05:30",
        live={"pacW": 3400, "pLoadW": 950, "batteryPW": -2450, "pmeterTotalW": 0, "soc": 62},
        device={"hybirdWorkMode": "General Mode", "model": INVERTER_MODEL},
        dailyEnergy={"trueChargingKwh": 7.6, "trueDischargingKwh": 7.4},
        weather={"location": "Manipay, Jaffna", "condition": "Partly cloudy", "tempC": 29, "cloudPct": 35, "precipMm": 0, "uv": 7, "isDay": True},
        dayCurve=[
            {"dateStamp": "2026-12-01 00:00:00", "batteryKw": 0.6, "soc": 62},
            {"dateStamp": "2026-12-01 00:10:00", "batteryKw": 0.6, "soc": 61},
        ],
    )
    return evaluate_snapshot(synthetic, persist=False)
