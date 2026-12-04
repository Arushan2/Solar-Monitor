from pathlib import Path
import sys

SOLAR_ML_DIR = Path(__file__).resolve().parent.parent / "solar-ml"
if str(SOLAR_ML_DIR) not in sys.path:
    sys.path.insert(0, str(SOLAR_ML_DIR))

from fastapi import FastAPI
from app import app as fastapi_app  # noqa: E402

app = FastAPI(title="Sunways Solar ML & Intelligence", version="1.2.0")
app.mount("/api/ml", fastapi_app)
app.mount("/", fastapi_app)
