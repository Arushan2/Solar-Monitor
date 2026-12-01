from pathlib import Path
import sys

SOLAR_ML_DIR = Path(__file__).resolve().parent.parent / "solar-ml"
if str(SOLAR_ML_DIR) not in sys.path:
    sys.path.insert(0, str(SOLAR_ML_DIR))

from app import app as fastapi_app  # noqa: E402


async def app(scope, receive, send):
    """Strip /api/ml prefix when invoked via Vercel Python Serverless."""
    if scope.get("type") in ("http", "websocket"):
        path = scope.get("path", "")
        if path.startswith("/api/ml"):
            scope = dict(scope)
            scope["path"] = path[len("/api/ml"):] or "/"
    await fastapi_app(scope, receive, send)
