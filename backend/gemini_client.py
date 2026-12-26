"""Cliente oficial google-genai para generar respuestas estructuradas con gemini-2.5-flash."""

from __future__ import annotations

import re
import threading
from google import genai
from google.genai import types

try:
    from .config import GEMINI_API_KEY, GEMINI_MODEL
    from .prompts import build_user_prompt, load_system_instruction
    from .schemas import ReplyResponse
except ImportError:
    from config import GEMINI_API_KEY, GEMINI_MODEL
    from prompts import build_user_prompt, load_system_instruction
    from schemas import ReplyResponse

_client_lock = threading.Lock()
_client: genai.Client | None = None


def _get_client() -> genai.Client:
    global _client
    if not GEMINI_API_KEY:
        raise RuntimeError(
            "GEMINI_API_KEY no está configurada. Definila en el archivo .env en la raíz del proyecto."
        )
    with _client_lock:
        if _client is None:
            _client = genai.Client(api_key=GEMINI_API_KEY)
        return _client


_LEADING_GREETING_RE = re.compile(
    r"^\s*[¡!]?\s*"
    r"(?i:hola+|buenas(?:\s+(?:tardes|noches|d[ií]as))?|buen\s+d[ií]a|qu[eé]\s+tal|c[oó]mo\s+(?:and[aá]s|est[aá]s|va))"
    r"(?:\s*,?\s+(?:(?i:amigo|crack|capo|genio|maestro|loco|che)|[A-ZÁÉÍÓÚÑ][a-záéíóúñ]{2,}))?"
    r"\s*[!.,:;?]*\s*"
)


def _capitalize_first_letter(text: str) -> str:
    if not text:
        return text
    if text[0] in {"¿", "¡"} and len(text) > 1 and text[1].isalpha():
        return text[0] + text[1].upper() + text[2:]
    if text[0].isalpha():
        return text[0].upper() + text[1:]
    return text


def _strip_leading_greeting(text: str) -> str:
    """Elimina cualquier saludo inicial accidental (Hola, Buenas, etc.) y preserva el resto del mensaje."""
    result = text.strip()
    for _ in range(2):
        # También cubre saludos en forma de pregunta como "¿Cómo andás?" o "¿Qué tal?"
        candidate = result[1:].lstrip() if result.startswith("¿") else result
        updated = _LEADING_GREETING_RE.sub("", candidate, count=1).strip()
        if updated == candidate or not updated:
            break
        result = updated

    return _capitalize_first_letter(result)


def _sanitize_plain_text(text: str) -> str:
    """Elimina artefactos simples de Markdown y cualquier saludo inicial."""
    cleaned = text.replace("**", "").replace("__", "").strip()
    return _strip_leading_greeting(cleaned)


def _normalize_response(parsed: ReplyResponse) -> ReplyResponse:
    responder = bool(parsed.responder)
    mensaje = _sanitize_plain_text(parsed.mensaje) if responder else ""
    if responder and not mensaje:
        responder = False

    alerta_franco = bool(parsed.alerta_franco)
    motivo_alerta = " ".join(parsed.motivo_alerta.splitlines()).strip() if alerta_franco else ""
    if alerta_franco and not motivo_alerta:
        motivo_alerta = "Requiere revisión humana de Franco"

    return ReplyResponse(
        responder=responder,
        mensaje=mensaje,
        alerta_franco=alerta_franco,
        motivo_alerta=motivo_alerta,
    )


def generate_reply(chat_id: str, raw_text: str) -> ReplyResponse:
    """Invoca gemini-2.5-flash con system_instruction y salida JSON estructurada estricta."""
    client = _get_client()
    system_instruction = load_system_instruction()
    user_prompt = build_user_prompt(chat_id=chat_id, raw_text=raw_text)

    response = client.models.generate_content(
        model=GEMINI_MODEL,
        contents=user_prompt,
        config=types.GenerateContentConfig(
            system_instruction=system_instruction,
            response_mime_type="application/json",
            response_schema=ReplyResponse,
            temperature=0.55,
        ),
    )

    if isinstance(response.parsed, ReplyResponse):
        parsed = response.parsed
    elif isinstance(response.parsed, dict):
        parsed = ReplyResponse.model_validate(response.parsed)
    elif response.text:
        parsed = ReplyResponse.model_validate_json(response.text)
    else:
        raise RuntimeError("Gemini devolvió una respuesta vacía sin contenido JSON.")

    return _normalize_response(parsed)
