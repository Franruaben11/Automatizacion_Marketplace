"""Esquemas Pydantic estrictos para el endpoint POST /reply."""

from __future__ import annotations

from pydantic import BaseModel, Field, field_validator


class ReplyRequest(BaseModel):
    chat_id: str = Field(
        ...,
        min_length=1,
        description="Identificador único del chat de Facebook Marketplace.",
    )
    raw_text: str = Field(
        ...,
        min_length=1,
        description="Texto crudo extraído del chat abierto (publicación + mensajes).",
    )
    dry_run: bool = Field(
        default=False,
        description="Si es True (Modo Dry-Run), genera el borrador sin registrar el chat en SQLite.",
    )

    @field_validator("chat_id", "raw_text")
    @classmethod
    def must_not_be_blank(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("El campo no puede estar vacío.")
        return cleaned


class ReplyResponse(BaseModel):
    responder: bool = Field(
        ...,
        description="True si corresponde enviar una respuesta al comprador; False si no se debe intervenir.",
    )
    mensaje: str = Field(
        ...,
        description="Mensaje final en texto plano (español argentino, sin Markdown). Vacío si responder es False.",
    )
    alerta_franco: bool = Field(
        ...,
        description="True si se debe alertar o escalar a Franco según AGENTS.md y MEMORY.md.",
    )
    motivo_alerta: str = Field(
        ...,
        description="Motivo breve y concreto de la alerta en una sola línea. Vacío si alerta_franco es False.",
    )
