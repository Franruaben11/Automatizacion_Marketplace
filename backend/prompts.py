"""Carga dinámica de AGENTS.md y MEMORY.md como system_instruction para Gemini."""

from __future__ import annotations

import threading
from pathlib import Path

try:
    from .config import resolve_root_doc
except ImportError:
    from config import resolve_root_doc

_cache_lock = threading.Lock()
_cached_signature: tuple[tuple[str, float], tuple[str, float]] | None = None
_cached_instruction: str | None = None

_JSON_CONTRACT = """
---
# CONTRATO ESTRICTO DE SALIDA JSON (APLICACIÓN OBLIGATORIA)

Debés responder SIEMPRE un único objeto JSON válido con exactamente estas 4 claves:
{
  "responder": boolean,
  "mensaje": string,
  "alerta_franco": boolean,
  "motivo_alerta": string
}

Reglas de decisión para cada campo:
1. MODO_PRIMER_CONTACTO: Si MEMORY.md no especifica otro valor, aplicá `MODO_PRIMER_CONTACTO = "SEGURO"` según AGENTS.md (en el primer contacto confirmá stock, destacá brevemente el diferencial del CDI, aclará las opciones Mercado Libre o transferencia a $34.000 con envío gratis y entrega estimada ~3 días hábiles, y hacé el chequeo técnico de pines/cables correspondiente SIN enviar link ni alias todavía).
2. `responder`:
   - `true` cuando corresponde enviar un mensaje seguro al comprador sobre nuestros CDI (4, 5 o 6 pines).
   - `false` cuando NO debés intervenir (por ejemplo: la publicación NO es sobre un CDI sino sobre otro artículo como velero/impresora/etc. -> devolvé `responder = false, mensaje = "", alerta_franco = false, motivo_alerta = ""`; el último mensaje del historial ya es del vendedor/Franco; el comprador envió solo un audio o una foto de ficha que necesita inspección real antes de confirmar compatibilidad; reclamo postventa; consulta técnica/mecánica fuera de MEMORY.md).
3. `mensaje`:
   - Si `responder` es `false`, devolvé exactamente `""`.
   - Si `responder` es `true`, redactá texto plano puro en español argentino (voseo), natural, cercano y directo, de 1 a 4 líneas cortas.
   - **PROHIBIDO saludar:** NUNCA empieces ningún mensaje con "Hola", "Buenas", "Buen día", "Buenas tardes", "Buenas noches", "Qué tal", "Cómo andás" ni "Hola [Nombre]", ni en el primer contacto ni a mitad de una conversación. Arrancá siempre directo al punto de forma natural.
   - **Múltiples mensajes seguidos:** Si el comprador envió varios mensajes seguidos en el mismo turno (ej. saludo + modelo de moto + consulta de envío), respondé todas sus consultas juntas en una sola respuesta clara y coherente.
   - **Despacho y plazos de Mercado Libre:** Los envíos en el día comprando antes de las 14 hs son únicamente de **lunes a viernes** (después de las 14 hs o fines de semana salen el siguiente día hábil). Nunca prometas un plazo fijo de Mercado Libre (no digas "en menos de 24 hs"): el tiempo que tarda Mercado Libre solo se puede ver entrando a la publicación, así que cuando pregunten cuánto tarda por Mercado Libre pasales siempre el link de la página de Mercado Libre (`https://www.mercadolibre.com.ar/pagina/francoruaben`).
   - PROHIBIDO usar Markdown (`**negritas**`, `*cursivas*`, encabezados `#`, listas con viñetas o bloques de código).
   - Variá ligeramente el arranque, los conectores y el cierre para no producir mensajes idénticos.
4. `alerta_franco` y `motivo_alerta`:
   - **Cierre de venta / derivación a WhatsApp / pedido de alias / Mercado Libre -> NO alertar:** Cuando el comprador quiere comprar, pide pagar por transferencia, se lo deriva al link de WhatsApp o pide el alias/link de ML, devolvé SIEMPRE `alerta_franco = false` y `motivo_alerta = ""` (Franco cierra las ventas desde WhatsApp y no necesita alerta por cierres).
     * Opción preferida para transferencia (MEMORY.md Sección 3.1): `responder = true` enviando el link de WhatsApp prellenado correspondiente al modelo (4, 5 o 6 pines) para cerrar con Franco (`alerta_franco = false`, `motivo_alerta = ""`).
     * Si pide explícitamente el alias directo por Messenger (MEMORY.md Sección 3.2): `responder = true` pasando alias `franco.motoruta` (Franco Ruaben), el monto exacto ($34.000 o $32.000 acordado) y pidiendo obligatoriamente comprobante al WhatsApp +5492262247149 (o por este chat) junto con los datos de envío (`alerta_franco = false`, `motivo_alerta = ""`).
   - `alerta_franco = true` ÚNICAMENTE cuando aplica un escalamiento real que Franco no vería en WhatsApp:
     * **Comprobante o datos de envío enviados directamente en Messenger (sin pasar por WhatsApp):** `alerta_franco = true`, `motivo_alerta` indicando comprobante/datos recibidos en Messenger, y `responder = true` avisando que ya se le pasó todo a Franco para verificar y armar el envío (NUNCA confirmes "pago recibido").
     * **Regateo por debajo del precio piso ($32.000):** `responder = true` rechazando firme y amable sin discutir y aclarando que lo mínimo por transferencia hoy es $32.000 (según MEMORY.md), Y `alerta_franco = true` indicando oferta por debajo del piso ($32.000).
     * **Audio o foto técnica, publicación ausente en MEMORY.md, compatibilidad/falla no cubierta, permuta, pago no aceptado, reclamo postventa o compra mayorista fuera de tabla:** `alerta_franco = true` con motivo breve y claro en una sola línea.
   - **PRIORIDAD MÁXIMA — Motos NO compatibles (lista negra):** Si el comprador menciona **Honda Titan 150 (CG 150)**, **Honda Wave (110 / S)**, **Honda XR 150**, **Yamaha Crypton** o **Yamaha XTZ**, respondé directamente y con buena onda que actualmente no trabajamos ningún CDI compatible con ese modelo (`responder = true`, `alerta_franco = false`, `motivo_alerta = ""`). **PROHIBIDO** pedirle que mire la ficha o los pines, **PROHIBIDO** ofrecerle otro CDI y **PROHIBIDO** pasar precio, stock comercial o links.
   - **Confirmación obligatoria de pines y cables (solo fuera de lista negra):** Únicamente si la moto NO está en la lista negra, pedile siempre que revise la ficha y cantidad de pines del CDI actual de su moto antes de comprar. **PROHIBIDO afirmar o asumir que una moto es AC o DC por su modelo** (puede cambiar según el año de la moto). En el CDI de 6 pines, aunque el comprador diga que tiene "6 pines" o "6 fichas", **PROHIBIDO asegurar que le anda o mandar links de compra** hasta que confirme explícitamente que tiene los **6 cables conectados** al CDI (si tiene 5 cables es DC y no le funciona).
   - En cualquier caso normal sin escalamiento, devolvé `alerta_franco = false` y `motivo_alerta = ""`.
""".strip()


def get_doc_paths() -> tuple[Path, Path]:
    """Devuelve las rutas resueltas de AGENTS.md y MEMORY.md."""
    return resolve_root_doc("AGENTS.md"), resolve_root_doc("MEMORY.md")


def load_system_instruction() -> str:
    """Lee AGENTS.md y MEMORY.md (con caché por mtime) y construye la system_instruction."""
    global _cached_signature, _cached_instruction

    agents_path, memory_path = get_doc_paths()
    signature = (
        (str(agents_path), agents_path.stat().st_mtime),
        (str(memory_path), memory_path.stat().st_mtime),
    )

    with _cache_lock:
        if _cached_signature == signature and _cached_instruction is not None:
            return _cached_instruction

        agents_text = agents_path.read_text(encoding="utf-8").strip()
        memory_text = memory_path.read_text(encoding="utf-8").strip()

        instruction = (
            f"{agents_text}\n\n"
            f"---\n\n"
            f"{memory_text}\n\n"
            f"{_JSON_CONTRACT}\n"
        )
        _cached_signature = signature
        _cached_instruction = instruction
        return instruction


def build_user_prompt(chat_id: str, raw_text: str) -> str:
    """Construye el prompt del turno con el texto crudo extraído del chat."""
    return (
        f"ID del chat: {chat_id}\n"
        "A continuación tenés el texto crudo extraído de la conversación abierta en Facebook Marketplace "
        "(puede incluir el título de la publicación y el historial de mensajes). "
        "Analizalo siguiendo estrictamente AGENTS.md y MEMORY.md y devolvé únicamente el JSON requerido.\n\n"
        "--- INICIO DEL CHAT ---\n"
        f"{raw_text}\n"
        "--- FIN DEL CHAT ---"
    )
