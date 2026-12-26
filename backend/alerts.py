"""Registro local de alertas para Franco en alertas.log (sin Telegram ni servicios externos)."""

from __future__ import annotations

import threading
from datetime import datetime
from pathlib import Path

try:
    from .config import ALERTS_LOG_PATH
except ImportError:
    from config import ALERTS_LOG_PATH

_log_lock = threading.Lock()


def _single_line(text: str) -> str:
    return " ".join(text.splitlines()).strip()


def log_alert(chat_id: str, motivo_alerta: str, log_path: Path = ALERTS_LOG_PATH) -> str:
    """Registra fecha, chat_id y motivo en alertas.log en la raíz del proyecto."""
    timestamp = datetime.now().astimezone().strftime("%Y-%m-%d %H:%M:%S")
    clean_chat_id = _single_line(chat_id)
    clean_motivo = _single_line(motivo_alerta) or "Requiere revisión humana de Franco"
    entry = f"[{timestamp}] chat_id={clean_chat_id} | motivo={clean_motivo}\n"

    with _log_lock:
        log_path.parent.mkdir(parents=True, exist_ok=True)
        with log_path.open("a", encoding="utf-8") as handle:
            handle.write(entry)

    return entry
