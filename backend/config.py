"""Configuración y resolución de rutas del backend local."""

from __future__ import annotations

import os
from pathlib import Path
from dotenv import load_dotenv

BACKEND_DIR = Path(__file__).resolve().parent
ROOT_DIR = BACKEND_DIR.parent
ENV_PATH = ROOT_DIR / ".env"

# Cargar variables desde el .env en la raíz del proyecto
load_dotenv(dotenv_path=ENV_PATH)

GEMINI_API_KEY: str = os.getenv("GEMINI_API_KEY", "").strip()
GEMINI_MODEL: str = os.getenv("GEMINI_MODEL", "gemini-3.5-flash-lite").strip() or "gemini-3.5-flash-lite"

DB_PATH: Path = Path(os.getenv("DB_PATH", str(BACKEND_DIR / "chats.db"))).resolve()
ALERTS_LOG_PATH: Path = Path(os.getenv("ALERTS_LOG_PATH", str(ROOT_DIR / "alertas.log"))).resolve()


def resolve_root_doc(filename: str) -> Path:
    """Resuelve un archivo en la raíz soportando mayúsculas/minúsculas (ej. AGENTS.md o AGENTS.MD)."""
    direct = ROOT_DIR / filename
    if direct.is_file():
        return direct

    target_lower = filename.lower()
    for candidate in ROOT_DIR.iterdir():
        if candidate.is_file() and candidate.name.lower() == target_lower:
            return candidate

    raise FileNotFoundError(
        f"No se encontró '{filename}' (ni variantes de mayúsculas/minúsculas) en {ROOT_DIR}"
    )
