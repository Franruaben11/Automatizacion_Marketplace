"""Persistencia local en SQLite para registrar chat_id procesados y evitar respuestas duplicadas."""

from __future__ import annotations

import hashlib
import sqlite3
import threading
from datetime import datetime
from pathlib import Path
from typing import Any

try:
    from .config import DB_PATH
    from .schemas import ReplyResponse
except ImportError:
    from config import DB_PATH
    from schemas import ReplyResponse

_db_lock = threading.Lock()


def _connect(db_path: Path = DB_PATH) -> sqlite3.Connection:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(db_path, timeout=10.0)
    conn.row_factory = sqlite3.Row
    return conn


def hash_raw_text(raw_text: str) -> str:
    """Genera un hash estable del contenido normalizado del chat para deduplicación por turno."""
    normalized = " ".join(raw_text.strip().lower().split())
    return hashlib.sha256(normalized.encode("utf-8")).hexdigest()


def _create_processed_chats_table(conn: sqlite3.Connection) -> None:
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS processed_chats (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            chat_id TEXT NOT NULL,
            raw_text_hash TEXT NOT NULL,
            responder INTEGER NOT NULL,
            mensaje TEXT NOT NULL,
            alerta_franco INTEGER NOT NULL,
            motivo_alerta TEXT NOT NULL,
            created_at TEXT NOT NULL,
            UNIQUE(chat_id, raw_text_hash)
        );
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_processed_chats_chat_id ON processed_chats(chat_id);"
    )


def init_db(db_path: Path = DB_PATH) -> None:
    """Crea (o migra automáticamente) la tabla de turnos procesados por (chat_id, raw_text_hash)."""
    with _db_lock:
        with _connect(db_path) as conn:
            conn.execute("PRAGMA journal_mode=WAL;")
            existing_cols = [
                row["name"]
                for row in conn.execute("PRAGMA table_info(processed_chats);").fetchall()
            ]
            if existing_cols and "id" not in existing_cols:
                # Migrar esquema legacy (chat_id PRIMARY KEY) a esquema multi-turno UNIQUE(chat_id, raw_text_hash)
                conn.execute("ALTER TABLE processed_chats RENAME TO processed_chats_legacy;")
                _create_processed_chats_table(conn)
                conn.execute(
                    """
                    INSERT OR IGNORE INTO processed_chats (
                        chat_id, raw_text_hash, responder, mensaje, alerta_franco, motivo_alerta, created_at
                    )
                    SELECT chat_id, raw_text_hash, responder, mensaje, alerta_franco, motivo_alerta, created_at
                    FROM processed_chats_legacy;
                    """
                )
                conn.execute("DROP TABLE processed_chats_legacy;")
            else:
                _create_processed_chats_table(conn)
            conn.commit()


def is_chat_processed(
    chat_id: str,
    raw_text: str | None = None,
    db_path: Path = DB_PATH,
) -> bool:
    """Devuelve True si ese chat_id (y ese contenido exacto de turno si se pasa raw_text) ya fue procesado."""
    with _connect(db_path) as conn:
        if raw_text is not None:
            text_hash = hash_raw_text(raw_text)
            row = conn.execute(
                "SELECT 1 FROM processed_chats WHERE chat_id = ? AND raw_text_hash = ? LIMIT 1;",
                (chat_id, text_hash),
            ).fetchone()
        else:
            row = conn.execute(
                "SELECT 1 FROM processed_chats WHERE chat_id = ? LIMIT 1;",
                (chat_id,),
            ).fetchone()
        return row is not None


def save_processed_chat(
    chat_id: str,
    raw_text: str,
    response: ReplyResponse,
    db_path: Path = DB_PATH,
) -> bool:
    """Guarda el turno (chat_id, raw_text_hash) procesado. Devuelve True si se insertó, False si ya existía."""
    text_hash = hash_raw_text(raw_text)
    now_iso = datetime.now().astimezone().isoformat(timespec="seconds")

    with _db_lock:
        with _connect(db_path) as conn:
            cursor = conn.execute(
                """
                INSERT OR IGNORE INTO processed_chats (
                    chat_id,
                    raw_text_hash,
                    responder,
                    mensaje,
                    alerta_franco,
                    motivo_alerta,
                    created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?);
                """,
                (
                    chat_id,
                    text_hash,
                    int(response.responder),
                    response.mensaje,
                    int(response.alerta_franco),
                    response.motivo_alerta,
                    now_iso,
                ),
            )
            conn.commit()
            return cursor.rowcount > 0


def list_processed_chats(limit: int = 50, db_path: Path = DB_PATH) -> list[dict[str, Any]]:
    """Lista los últimos chats procesados (para inspección local)."""
    with _connect(db_path) as conn:
        rows = conn.execute(
            """
            SELECT chat_id, raw_text_hash, responder, mensaje, alerta_franco, motivo_alerta, created_at
            FROM processed_chats
            ORDER BY created_at DESC
            LIMIT ?;
            """,
            (limit,),
        ).fetchall()
        return [
            {
                "chat_id": row["chat_id"],
                "raw_text_hash": row["raw_text_hash"],
                "responder": bool(row["responder"]),
                "mensaje": row["mensaje"],
                "alerta_franco": bool(row["alerta_franco"]),
                "motivo_alerta": row["motivo_alerta"],
                "created_at": row["created_at"],
            }
            for row in rows
        ]


def delete_processed_chat(chat_id: str, db_path: Path = DB_PATH) -> bool:
    """Elimina un chat_id de SQLite para permitir reprocesarlo manualmente."""
    with _db_lock:
        with _connect(db_path) as conn:
            cursor = conn.execute(
                "DELETE FROM processed_chats WHERE chat_id = ?;",
                (chat_id,),
            )
            conn.commit()
            return cursor.rowcount > 0
