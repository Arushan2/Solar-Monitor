from pathlib import Path
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))

from intelligence import (
    HourlyPVForecaster,
    MLState,
    calculate_and_verify_soc,
    compute_smart_insights,
    evaluate_mode_behavior,
    evaluate_weather_pv_expectation,
    get_shading_status,
    infer_mode_from_power_flow,
)


def test_five_modes_and_dod():
    res = evaluate_mode_behavior("General Mode", pv_w=3000, load_w=1000, batt_w=-2000, grid_w=0, soc_pct=50, batt_charging=True, batt_discharging=False)
    assert res["compliant"] is True
    assert res["dod_floor_pct"] == 20.0

    res = evaluate_mode_behavior("General Mode", pv_w=0, load_w=1000, batt_w=1000, grid_w=0, soc_pct=18, batt_charging=False, batt_discharging=True)
    assert res["status"] == "ALERT"

    res = evaluate_mode_behavior("UPS Mode", pv_w=0, load_w=800, batt_w=800, grid_w=0, soc_pct=90, grid_online=True, batt_charging=False, batt_discharging=True)
    assert res["compliant"] is False
    assert res["status"] == "WARNING"

    res = evaluate_mode_behavior("Off-Grid Mode", pv_w=0, load_w=1000, batt_w=1000, grid_w=0, soc_pct=15, grid_online=False, batt_charging=False, batt_discharging=True)
    assert res["dod_floor_pct"] == 10.0
    assert res["compliant"] is True

    res = evaluate_mode_behavior("Economic Mode", pv_w=0, load_w=1000, batt_w=1000, grid_w=0, soc_pct=50, batt_charging=False, batt_discharging=True, economic_discharge_allowed=False)
    assert res["compliant"] is False

    res = evaluate_mode_behavior("Force Mode", pv_w=0, load_w=500, batt_w=0, grid_w=0, soc_pct=50, grid_online=False)
    assert res["status"] == "ALERT"


def test_16kwh_soc_verification_with_swapped_fields():
    res = calculate_and_verify_soc(
        reported_soc_pct=34.0,
        daily_energy={"batteryDischarge": 7.6, "batteryCharge": 7.4},
        day_curve=[
            {"dateStamp": "2026-12-01 00:00", "batteryKw": 0.0, "soc": 35.0},
            {"dateStamp": "2026-12-01 00:10", "batteryKw": 1.6, "soc": 33.3},
        ],
    )
    assert res["true_charging_kwh"] == 7.6
    assert res["true_discharging_kwh"] == 7.4
    assert res["soc_status"] == "VALID"


def test_shading_window():
    morning = get_shading_status("2026-12-01T09:15:00+05:30", "Asia/Colombo")
    assert morning["window"] == "MORNING_SHADE"
    noon = get_shading_status("2026-12-01T11:15:00+05:30", "Asia/Colombo")
    assert noon["window"] == "FULL_SUN"


def test_mode_inference_and_smart_insights():
    assert infer_mode_from_power_flow(pv_kw=0.0, load_kw=0.5, batt_kw=-1.5, grid_kw=2.0, soc_pct=90, hour_float=22.0) == "UPS Mode"
    assert infer_mode_from_power_flow(pv_kw=3.2, load_kw=1.0, batt_kw=-2.2, grid_kw=0.0, soc_pct=60, hour_float=12.0) == "General Mode"

    with tempfile.TemporaryDirectory() as tmp:
        state = MLState.load(Path(tmp))
        rows = [
            {"timestamp": f"2026-12-01T{10+i%10:02d}:00", "hour_float": 10.0 + (i % 10), "is_full_sun": True, "pv_kw": 3.0 if i % 2 == 0 else 0.0, "load_kw": 1.0, "batt_kw": -1.5 if i % 2 == 0 else 1.0, "grid_kw": 0.0, "soc_pct": 50.0, "mode_id": 0 if i % 2 == 0 else 2}
            for i in range(14)
        ]
        state.append_bulk(rows)
        trained = state.train()
        assert trained["model_trained"] is True
        scored = state.score(rows[0])
        assert scored["predicted_mode"] in ("General Mode", "UPS Mode")

    insights = compute_smart_insights(
        pv_w=0, load_w=1000, batt_w=1000, soc_pct=40, dod_floor=20,
        daily_energy={"loadKwh": 10.0, "eBuyKwh": 2.0},
        shading={"window": "FULL_SUN"},
        ml_pred={"expected_pv_kw": 3.0, "predicted_mode": "General Mode", "mode_confidence": 0.9},
        mode_check={"mode": "General Mode"},
    )
    assert insights["usable_kwh_remaining"] == 3.2
    assert insights["hours_to_dod"] == 3.2
    assert insights["self_sufficiency_pct"] == 80.0


def test_weather_pv_expectation():
    # Clear sky at noon -> low PV should flag UNDERPERFORMING
    w_clear = {"location": "Manipay, Jaffna", "condition": "Sunny", "tempC": 31, "cloudPct": 5, "precipMm": 0, "uv": 8, "isDay": True}
    res_bad = evaluate_weather_pv_expectation(pv_w=400, shading={"window": "FULL_SUN", "hour_float": 12.25}, weather=w_clear)
    assert res_bad["pv_health"] == "UNDERPERFORMING"

    # Heavy rain -> low PV is WEATHER_EXPLAINED_DROP
    w_rain = {"location": "Manipay, Jaffna", "condition": "Moderate rain", "tempC": 26, "cloudPct": 90, "precipMm": 2.4, "uv": 2, "isDay": True}
    res_rain = evaluate_weather_pv_expectation(pv_w=450, shading={"window": "FULL_SUN", "hour_float": 12.25}, weather=w_rain)
    assert res_rain["pv_health"] == "WEATHER_EXPLAINED_DROP"

    # Nighttime -> NIGHTTIME
    w_night = {"location": "Manipay, Jaffna", "condition": "Clear", "tempC": 25, "cloudPct": 10, "precipMm": 0, "uv": 0, "isDay": False}
    res_night = evaluate_weather_pv_expectation(pv_w=0, shading={"window": "FULL_SUN", "hour_float": 23.5}, weather=w_night)
    assert res_night["pv_health"] == "NIGHTTIME"


def test_hourly_pv_forecaster():
    with tempfile.TemporaryDirectory() as tmp:
        fc = HourlyPVForecaster.load(Path(tmp))
        rows = []
        for day in range(1, 3):
            for h in range(6, 19):
                rows.append({
                    "date_hour": f"2026-12-0{day} {h:02d}:00",
                    "hour": h,
                    "cloud_pct": 20.0,
                    "cloud_cover_low": 15.0,
                    "cloud_cover_mid": 10.0,
                    "cloud_cover_high": 5.0,
                    "shortwave_radiation": 750.0 if 10 <= h <= 15 else 250.0,
                    "direct_radiation": 550.0 if 10 <= h <= 15 else 150.0,
                    "diffuse_radiation": 200.0 if 10 <= h <= 15 else 100.0,
                    "sunshine_duration": 3600.0 if 10 <= h <= 15 else 1800.0,
                    "humidity": 72.0,
                    "precip_mm": 0.0,
                    "temp_c": 30.0,
                    "uv": 6.0,
                    "is_day": True,
                    "actual_pv_kw": 3.5 if 10 <= h <= 15 else 1.2,
                })
        fc.append_bulk(rows)
        t = fc.train()
        assert t["model_trained"] is True
        assert t["training_days"] == 2
        assert fc.stumps is not None and len(fc.stumps) > 0
        assert len(fc._design_row(rows[0])) == 16

        forecast_in = [
            {
                "date_hour": "2026-12-03 12:00",
                "hour": 12,
                "cloud_pct": 20,
                "shortwave_radiation": 760.0,
                "direct_radiation": 560.0,
                "diffuse_radiation": 200.0,
                "sunshine_duration": 3600.0,
                "humidity": 70.0,
                "precip_mm": 0,
                "temp_c": 30,
                "uv": 6,
                "is_day": True,
            },
            {
                "date_hour": "2026-12-04 12:00",
                "hour": 12,
                "cloud_pct": 20,
                "shortwave_radiation": 760.0,
                "direct_radiation": 560.0,
                "diffuse_radiation": 200.0,
                "sunshine_duration": 3600.0,
                "humidity": 70.0,
                "precip_mm": 0,
                "temp_c": 30,
                "uv": 6,
                "is_day": True,
            },
        ]
        pred = fc.predict_hours(forecast_in)
        assert pred["today_predicted_kwh"] > 2.0
        assert pred["tomorrow_predicted_kwh"] > 2.0

        # Verify export_state / import_state round-trip (cold-start D1 restore)
        exported = fc.export_state()
        with tempfile.TemporaryDirectory() as tmp2:
            fc2 = HourlyPVForecaster.load(Path(tmp2))
            assert fc2.model_trained is False
            fc2.import_state(exported)
            assert fc2.model_trained is True
            pred2 = fc2.predict_hours(forecast_in)
            assert pred2["today_predicted_kwh"] == pred["today_predicted_kwh"]
            assert pred2["tomorrow_predicted_kwh"] == pred["tomorrow_predicted_kwh"]
