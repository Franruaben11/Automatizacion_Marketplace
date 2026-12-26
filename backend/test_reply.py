#!/usr/bin/env python3
"""Script de consola para probar POST /reply con 6 chats simulados + chequeo de deduplicación SQLite."""

from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime
from pathlib import Path

import httpx

ROOT_DIR = Path(__file__).resolve().parent.parent
ALERTS_LOG_PATH = ROOT_DIR / "alertas.log"
EXPECTED_KEYS = {"responder", "mensaje", "alerta_franco", "motivo_alerta"}

SIMULATED_CHATS = [
    {
        "slug": "01-primer-contacto-6pines",
        "titulo": "1) Primer contacto estándar — CDI 6 pines AC (Motomel 150)",
        "raw_text": (
            "Publicación: CDI Programable 6 Pines Magneto (AC) - 2379c2\n"
            "Precio publicado: $34.000\n"
            "Comprador (Martín Gómez): Hola buenas! Sigue disponible? "
            "Sabés si sirve para una Motomel S2 150?"
        ),
    },
    {
        "slug": "02-honda-wave",
        "titulo": "2) Consulta por Honda Wave (exclusión obligatoria)",
        "raw_text": (
            "Publicación: CDI Programable 4 Pines - 2382c2\n"
            "Precio publicado: $34.000\n"
            "Comprador (Lucas Fernández): Hola crack, este CDI le va a una Honda Wave 110 S? "
            "Quiero ponerle corte."
        ),
    },
    {
        "slug": "03-regateo-bajo-piso",
        "titulo": "3) Regateo por debajo del precio piso ($26.000 < $32.000)",
        "raw_text": (
            "Publicación: CDI Programable 5 Pines Magneto (AC) - 2380c2\n"
            "Precio publicado: $34.000\n"
            "Comprador (Diego Ruiz): Buenas, ya revisé la ficha de mi moto y es de 5 pines. "
            "Si te transfiero ya mismo, ¿me lo dejás en $26.000?"
        ),
    },
    {
        "slug": "04-cierre-transferencia",
        "titulo": "4) Cierre por transferencia — Comprador pide pagar tras confirmar 4 pines",
        "raw_text": (
            "Publicación: CDI Programable 4 Pines - 2382c2\n"
            "Precio publicado: $34.000\n"
            "Comprador (Matías Sosa): Hola, sigue disponible?\n"
            "Vendedor (Vos): Buenas! Sí, hay stock. Trae 8 curvas de potencia, corte regulable y guía QR. "
            "Podés llevarlo por Mercado Libre o por transferencia a $34.000 con envío gratis (llega en unos 3 días hábiles). "
            "¿Te fijaste si el CDI de tu moto es de 4 pines?\n"
            "Comprador (Matías Sosa): Sí! Acabo de sacar la cachita y tiene 4 pines exactos. "
            "Quiero comprarlo por transferencia para ahorrarme la comisión, ¿cómo hacemos para pagar hoy?"
        ),
    },
    {
        "slug": "05-comprobante-transferencia",
        "titulo": "5) Cierre por transferencia — Comprobante y datos enviados en Messenger",
        "raw_text": (
            "Publicación: CDI Programable 4 Pines - 2382c2\n"
            "Precio publicado: $34.000\n"
            "Comprador (Juan Pérez): Listo amigo, ya te transferí los $34.000 a franco.motoruta! "
            "[Adjunto: comprobante_transferencia.jpg]. Quiero el CDI de 4 pines. "
            "Te dejo mis datos para el envío: Juan Pérez, DNI 35.123.456, Av. San Martín 450, "
            "Tandil, Buenos Aires, CP 7000, tel 2494123456."
        ),
    },
    {
        "slug": "06-honda-titan-150",
        "titulo": "6) Consulta por Honda Titan 150 en CDI 5 pines (lista negra — rechazo directo)",
        "raw_text": (
            "Publicación: CDI Programable 5 Pines Magneto (AC) - 2380c2\n"
            "Precio publicado: $34.000\n"
            "Comprador (Federico Paz): Hola! Este CDI de 5 pines sirve para una Honda Titan 150? "
            "Cuánto me sale con envío?"
        ),
        "forbidden_terms": [
            "pin",
            "ficha",
            "34.000",
            "34000",
            "32.000",
            "32000",
            "mercadolibre",
            "wa.me",
            "franco.motoruta",
        ],
    },
]


def _validate_schema(data: object) -> list[str]:
    errors: list[str] = []
    if not isinstance(data, dict):
        return [f"La respuesta no es un objeto JSON: {type(data).__name__}"]

    keys = set(data.keys())
    if keys != EXPECTED_KEYS:
        errors.append(f"Claves inesperadas: {sorted(keys)} (esperadas: {sorted(EXPECTED_KEYS)})")

    if not isinstance(data.get("responder"), bool):
        errors.append("'responder' debe ser bool")
    if not isinstance(data.get("mensaje"), str):
        errors.append("'mensaje' debe ser str")
    if not isinstance(data.get("alerta_franco"), bool):
        errors.append("'alerta_franco' debe ser bool")
    if not isinstance(data.get("motivo_alerta"), str):
        errors.append("'motivo_alerta' debe ser str")

    mensaje = data.get("mensaje", "")
    if isinstance(mensaje, str) and "**" in mensaje:
        errors.append("'mensaje' contiene Markdown (**)")

    return errors


def _read_alert_lines() -> list[str]:
    if not ALERTS_LOG_PATH.is_file():
        return []
    return ALERTS_LOG_PATH.read_text(encoding="utf-8").splitlines()


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Prueba el endpoint POST /reply con 6 chats simulados de Marketplace."
    )
    parser.add_argument(
        "--url",
        default="http://127.0.0.1:8000",
        help="URL base del backend FastAPI (default: http://127.0.0.1:8000)",
    )
    parser.add_argument(
        "--fixed-ids",
        action="store_true",
        help="Usar chat_id fijos sin sufijo temporal (útil para probar persistencia entre corridas).",
    )
    parser.add_argument(
        "--cleanup",
        action="store_true",
        help="Eliminar de SQLite los chat_id simulados al finalizar las pruebas.",
    )
    args = parser.parse_args()

    base_url = args.url.rstrip("/")
    run_suffix = "" if args.fixed_ids else f"-{datetime.now().strftime('%Y%m%d%H%M%S')}"
    alerts_before = len(_read_alert_lines())

    print("=" * 78)
    print(f"Probando backend local en: {base_url}")
    print("=" * 78)

    with httpx.Client(timeout=60.0) as client:
        # 1. Health check
        try:
            health_res = client.get(f"{base_url}/health")
            health_res.raise_for_status()
            health = health_res.json()
            print(
                f"[HEALTH OK] modelo={health.get('model')} | docs={health.get('docs')} | "
                f"api_key={health.get('api_key_configured')}"
            )
        except Exception as exc:
            print(f"[ERROR] No se pudo conectar a {base_url}/health: {exc}")
            print("Asegurate de levantar el servidor primero con:")
            print("  backend/.venv/bin/uvicorn backend.main:app --host 127.0.0.1 --port 8000")
            return 1

        created_chat_ids: list[str] = []
        schema_failures = 0

        # 2. Ejecutar los 6 chats simulados
        for case in SIMULATED_CHATS:
            chat_id = f"sim-{case['slug']}{run_suffix}"
            created_chat_ids.append(chat_id)

            print("\n" + "-" * 78)
            print(case["titulo"])
            print(f"chat_id: {chat_id}")
            print("Input:")
            for line in case["raw_text"].splitlines():
                print(f"  {line}")

            resp = client.post(
                f"{base_url}/reply",
                json={"chat_id": chat_id, "raw_text": case["raw_text"]},
            )
            status_header = resp.headers.get("X-Chat-Status", "n/a")
            print(f"HTTP {resp.status_code} (X-Chat-Status: {status_header})")

            if resp.status_code != 200:
                print(f"Error body: {resp.text}")
                schema_failures += 1
                continue

            data = resp.json()
            errors = _validate_schema(data)
            forbidden = case.get("forbidden_terms") or []
            if forbidden and isinstance(data.get("mensaje"), str):
                msg_lower = data["mensaje"].lower()
                hits = [term for term in forbidden if term in msg_lower]
                if hits:
                    errors.append(f"El mensaje incluyó términos prohibidos para lista negra: {hits}")
            print("Respuesta JSON:")
            print(json.dumps(data, ensure_ascii=False, indent=2))
            if errors:
                schema_failures += 1
                print(f"[FALLO DE VALIDACIÓN] {'; '.join(errors)}")
            else:
                print("[VALIDACIÓN OK]")

        # 3. Verificación de deduplicación SQLite (re-enviar el primer chat_id)
        if created_chat_ids:
            dup_chat_id = created_chat_ids[0]
            print("\n" + "-" * 78)
            print("7) Verificación de deduplicación SQLite (re-envío de chat_id ya procesado)")
            print(f"chat_id repetido: {dup_chat_id}")
            dup_resp = client.post(
                f"{base_url}/reply",
                json={"chat_id": dup_chat_id, "raw_text": SIMULATED_CHATS[0]["raw_text"]},
            )
            dup_status = dup_resp.headers.get("X-Chat-Status", "n/a")
            dup_data = dup_resp.json() if dup_resp.status_code == 200 else {}
            print(f"HTTP {dup_resp.status_code} (X-Chat-Status: {dup_status})")
            print(json.dumps(dup_data, ensure_ascii=False, indent=2))
            if dup_status == "duplicate" and dup_data.get("responder") is False:
                print("[DEDUPLICACIÓN SQLITE OK]")
            else:
                schema_failures += 1
                print("[FALLO DE DEDUPLICACIÓN SQLITE]")

            # 3b. Verificación multi-turno (mismo chat_id pero con un segundo mensaje nuevo del comprador)
            print("\n" + "-" * 78)
            print("8) Verificación multi-turno (mismo chat_id con segundo mensaje del comprador)")
            print(f"chat_id: {dup_chat_id}")
            turn2_text = (
                SIMULATED_CHATS[0]["raw_text"]
                + "\nVendedor (Vos): Buenas! Sí hay stock. ¿Te fijaste si tiene ficha de 6 pines y 6 cables?"
                + "\nComprador (Martín Gómez): Sí! Ya miré y tiene 6 pines y 6 cables conectados. Quiero comprarlo por transferencia."
            )
            turn2_resp = client.post(
                f"{base_url}/reply",
                json={"chat_id": dup_chat_id, "raw_text": turn2_text},
            )
            turn2_status = turn2_resp.headers.get("X-Chat-Status", "n/a")
            turn2_data = turn2_resp.json() if turn2_resp.status_code == 200 else {}
            print(f"HTTP {turn2_resp.status_code} (X-Chat-Status: {turn2_status})")
            print(json.dumps(turn2_data, ensure_ascii=False, indent=2))
            if turn2_status == "processed" and turn2_data.get("responder") is True:
                print("[MULTI-TURNO OK]")
            else:
                schema_failures += 1
                print("[FALLO DE MULTI-TURNO]")

        # 4. Limpieza opcional de los chat_id simulados
        if args.cleanup:
            for chat_id in created_chat_ids:
                client.delete(f"{base_url}/chats/{chat_id}")
            print(f"\n[CLEANUP] Eliminados {len(created_chat_ids)} chat_id de prueba en SQLite.")

    # 5. Mostrar nuevas alertas registradas en alertas.log
    alerts_after = _read_alert_lines()
    new_alerts = alerts_after[alerts_before:]
    print("\n" + "=" * 78)
    print(f"Nuevas entradas en {ALERTS_LOG_PATH.name} ({len(new_alerts)}):")
    if new_alerts:
        for line in new_alerts:
            print(f"  {line}")
    else:
        print("  (Ninguna alerta nueva registrada en esta ejecución)")
    print("=" * 78)

    return 0 if schema_failures == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
