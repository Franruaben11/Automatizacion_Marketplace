#!/usr/bin/env python3
"""Chat interactivo por consola para probar el bot con historial multi-turno."""

from __future__ import annotations

import sys
from datetime import datetime
from pathlib import Path

# Permite ejecutarlo desde la raíz o desde backend/
BACKEND_DIR = Path(__file__).resolve().parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from alerts import log_alert
from config import GEMINI_MODEL
from gemini_client import generate_reply

PUBLICACIONES = {
    "1": "CDI Programable 4 Pines - 2382c2 ($34.000)",
    "2": "CDI Programable 6 Pines Magneto (AC) - 2379c2 ($34.000)",
    "3": "CDI Programable 5 Pines Magneto (AC) - 2380c2 ($34.000)",
}


def elegir_publicacion() -> str:
    print("\nElegí la publicación (Enter = opción 1, o escribí un título propio):")
    for k, titulo in PUBLICACIONES.items():
        print(f"  {k}) {titulo}")
    opcion = input("> ").strip()
    if not opcion:
        return PUBLICACIONES["1"]
    return PUBLICACIONES.get(opcion, opcion)


def main() -> None:
    print(f"=== Chat Interactivo Marketplace ({GEMINI_MODEL}) ===")
    print("Comandos: /reset (nuevo chat) | /salir (terminar)")

    publicacion = elegir_publicacion()
    chat_id = f"cli-{datetime.now().strftime('%Y%m%d%H%M%S')}"
    historial: list[str] = [f"Publicación: {publicacion}"]
    print(f"\nChat iniciado [{chat_id}] sobre: {publicacion}\n")

    while True:
        try:
            texto = input("Comprador> ").strip()
        except (EOFError, KeyboardInterrupt):
            print("\nChau!")
            break

        if not texto:
            continue
        if texto.lower() in {"/salir", "/exit", "salir"}:
            print("Chau!")
            break
        if texto.lower() == "/reset":
            publicacion = elegir_publicacion()
            chat_id = f"cli-{datetime.now().strftime('%Y%m%d%H%M%S')}"
            historial = [f"Publicación: {publicacion}"]
            print(f"\nChat reiniciado [{chat_id}] sobre: {publicacion}\n")
            continue

        historial.append(f"Comprador: {texto}")
        raw_text = "\n".join(historial)

        try:
            res = generate_reply(chat_id=chat_id, raw_text=raw_text)
        except Exception as exc:
            print(f"[ERROR] {exc}\n")
            historial.pop()
            continue

        if res.responder:
            print(f"\nBot> {res.mensaje}")
            historial.append(f"Vendedor (Vos): {res.mensaje}")
        else:
            print("\nBot> [NO INTERVIENE (responder=false)]")

        if res.alerta_franco:
            log_alert(chat_id, res.motivo_alerta)
            print(f"[ALERTA FRANCO] {res.motivo_alerta} (registrada en alertas.log)")

        print()


if __name__ == "__main__":
    main()
