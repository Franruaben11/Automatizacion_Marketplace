"""Servidor FastAPI local (http://127.0.0.1:8000) para respuestas de Facebook Marketplace."""

from __future__ import annotations

import asyncio
import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException, Response
from fastapi.middleware.cors import CORSMiddleware

try:
    from .alerts import log_alert
    from .config import ALERTS_LOG_PATH, DB_PATH, GEMINI_API_KEY, GEMINI_MODEL
    from .db import delete_processed_chat, init_db, is_chat_processed, list_processed_chats, save_processed_chat
    from .gemini_client import generate_reply
    from .prompts import get_doc_paths, load_system_instruction
    from .schemas import ReplyRequest, ReplyResponse
except ImportError:
    from alerts import log_alert
    from config import ALERTS_LOG_PATH, DB_PATH, GEMINI_API_KEY, GEMINI_MODEL
    from db import delete_processed_chat, init_db, is_chat_processed, list_processed_chats, save_processed_chat
    from gemini_client import generate_reply
    from prompts import get_doc_paths, load_system_instruction
    from schemas import ReplyRequest, ReplyResponse

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("marketplace_backend")

_chat_locks: dict[str, asyncio.Lock] = {}
_chat_locks_guard = asyncio.Lock()


async def _get_chat_lock(chat_id: str) -> asyncio.Lock:
    async with _chat_locks_guard:
        lock = _chat_locks.get(chat_id)
        if lock is None:
            lock = asyncio.Lock()
            _chat_locks[chat_id] = lock
        return lock


@asynccontextmanager
async def lifespan(_: FastAPI):
    init_db()
    agents_path, memory_path = get_doc_paths()
    load_system_instruction()
    logger.info("SQLite inicializado en: %s", DB_PATH)
    logger.info("Documentos cargados: %s, %s", agents_path.name, memory_path.name)
    logger.info("Archivo de alertas configurado en: %s", ALERTS_LOG_PATH)
    if not GEMINI_API_KEY:
        logger.warning("GEMINI_API_KEY no encontrada en .env; /reply fallará hasta configurarla.")
    yield


app = FastAPI(
    title="Marketplace Local Auto-Reply Backend",
    version="1.0.0",
    lifespan=lifespan,
)

# Permitir peticiones desde la futura extensión Chrome MV3 y pruebas locales
app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=r"^(https://www\.facebook\.com|chrome-extension://.*|http://127\.0\.0\.1:\d+|http://localhost:\d+)$",
    allow_credentials=False,
    allow_methods=["GET", "POST", "DELETE", "OPTIONS"],
    allow_headers=["*"],
    expose_headers=["X-Chat-Status"],
)


@app.get("/health")
async def health() -> dict[str, object]:
    agents_path, memory_path = get_doc_paths()
    return {
        "status": "ok",
        "model": GEMINI_MODEL,
        "api_key_configured": bool(GEMINI_API_KEY),
        "docs": [agents_path.name, memory_path.name],
        "db_path": str(DB_PATH),
        "alerts_log": str(ALERTS_LOG_PATH),
    }


@app.post("/reply", response_model=ReplyResponse)
async def reply(payload: ReplyRequest, response: Response) -> ReplyResponse:
    """Evalúa un chat crudo de Marketplace y devuelve la respuesta JSON estructurada."""
    chat_lock = await _get_chat_lock(payload.chat_id)

    async with chat_lock:
        if is_chat_processed(payload.chat_id, payload.raw_text):
            logger.info(
                "chat_id=%s con el mismo contenido ya fue procesado; omitiendo duplicado.",
                payload.chat_id,
            )
            response.headers["X-Chat-Status"] = "duplicate"
            return ReplyResponse(
                responder=False,
                mensaje="",
                alerta_franco=False,
                motivo_alerta="",
            )

        try:
            result = await asyncio.to_thread(generate_reply, payload.chat_id, payload.raw_text)
        except FileNotFoundError as exc:
            logger.exception("Archivo de instrucciones faltante")
            raise HTTPException(status_code=500, detail=str(exc)) from exc
        except RuntimeError as exc:
            logger.exception("Error de configuración o respuesta de Gemini")
            raise HTTPException(status_code=500, detail=str(exc)) from exc
        except Exception as exc:
            logger.exception("Error inesperado llamando a Gemini para chat_id=%s", payload.chat_id)
            raise HTTPException(status_code=502, detail=f"Error al consultar Gemini: {exc}") from exc

        if not payload.dry_run:
            save_processed_chat(payload.chat_id, payload.raw_text, result)

        if result.alerta_franco:
            entry = log_alert(payload.chat_id, result.motivo_alerta)
            logger.warning("Alerta registrada en %s -> %s", ALERTS_LOG_PATH.name, entry.strip())

        logger.info(
            "chat_id=%s procesado (dry_run=%s) | responder=%s | alerta_franco=%s",
            payload.chat_id,
            payload.dry_run,
            result.responder,
            result.alerta_franco,
        )
        response.headers["X-Chat-Status"] = "dry_run" if payload.dry_run else "processed"
        return result


@app.get("/chats")
async def get_chats(limit: int = 50) -> dict[str, object]:
    """Devuelve los chats ya procesados almacenados en SQLite."""
    safe_limit = max(1, min(limit, 500))
    return {"chats": list_processed_chats(limit=safe_limit)}


@app.delete("/chats/{chat_id}")
async def reset_chat(chat_id: str) -> dict[str, object]:
    """Elimina un chat_id de SQLite para habilitar un nuevo procesamiento manual."""
    deleted = delete_processed_chat(chat_id)
    if not deleted:
        raise HTTPException(status_code=404, detail=f"chat_id '{chat_id}' no encontrado en SQLite.")
    return {"deleted": True, "chat_id": chat_id}


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="127.0.0.1", port=8000)
