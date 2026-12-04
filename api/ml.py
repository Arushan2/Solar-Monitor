from pathlib import Path
import sys
import traceback

from fastapi import FastAPI

SOLAR_ML_DIR = Path(__file__).resolve().parent.parent / "solar-ml"
if str(SOLAR_ML_DIR) not in sys.path:
    sys.path.insert(0, str(SOLAR_ML_DIR))

app = FastAPI(title="Sunways Solar ML & Intelligence", version="1.2.0")

try:
    from app import app as fastapi_app  # noqa: E402

    app.mount("/api/ml", fastapi_app)
    app.mount("/", fastapi_app)
except Exception as exc:  # pragma: no cover
    _err = f"{type(exc).__name__}: {exc}"
    _tb = traceback.format_exc()

    @app.get("/api/ml/health")
    @app.get("/health")
    def _import_error_health():
        return {
            "ok": False,
            "error": _err,
            "traceback": _tb,
            "solar_ml_exists": SOLAR_ML_DIR.exists(),
            "cwd": str(Path.cwd()),
        }
