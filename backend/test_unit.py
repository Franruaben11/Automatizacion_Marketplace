"""Pruebas unitarias y de integración local del backend (sin consumir cuota de Gemini)."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from backend import alerts, db, main, prompts
from backend.schemas import ReplyResponse


class BackendIntegrationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp_dir = tempfile.TemporaryDirectory()
        self.tmp_path = Path(self.tmp_dir.name)
        self.test_db = self.tmp_path / "test_chats.db"
        self.test_alerts = self.tmp_path / "alertas.log"

        self.db_patch = patch.object(db, "DB_PATH", self.test_db)
        self.alerts_patch = patch.object(alerts, "ALERTS_LOG_PATH", self.test_alerts)
        self.main_db_patch = patch.object(main, "DB_PATH", self.test_db)
        self.main_alerts_patch = patch.object(main, "ALERTS_LOG_PATH", self.test_alerts)

        self.db_patch.start()
        self.alerts_patch.start()
        self.main_db_patch.start()
        self.main_alerts_patch.start()

        # Patch default arg bindings in db and alerts functions via wrapper
        self.orig_init_db = main.init_db
        self.orig_is_processed = main.is_chat_processed
        self.orig_save_chat = main.save_processed_chat
        self.orig_list_chats = main.list_processed_chats
        self.orig_delete_chat = main.delete_processed_chat
        self.orig_log_alert = main.log_alert

        main.init_db = lambda: db.init_db(self.test_db)
        main.is_chat_processed = lambda cid, raw_text=None: db.is_chat_processed(cid, raw_text, self.test_db)
        main.save_processed_chat = lambda cid, txt, res: db.save_processed_chat(cid, txt, res, self.test_db)
        main.list_processed_chats = lambda limit=50: db.list_processed_chats(limit, self.test_db)
        main.delete_processed_chat = lambda cid: db.delete_processed_chat(cid, self.test_db)
        main.log_alert = lambda cid, motivo: alerts.log_alert(cid, motivo, self.test_alerts)

    def tearDown(self) -> None:
        main.init_db = self.orig_init_db
        main.is_chat_processed = self.orig_is_processed
        main.save_processed_chat = self.orig_save_chat
        main.list_processed_chats = self.orig_list_chats
        main.delete_processed_chat = self.orig_delete_chat
        main.log_alert = self.orig_log_alert

        self.db_patch.stop()
        self.alerts_patch.stop()
        self.main_db_patch.stop()
        self.main_alerts_patch.stop()
        self.tmp_dir.cleanup()

    def test_system_instruction_loads_agents_and_memory(self) -> None:
        instruction = prompts.load_system_instruction()
        self.assertIn("PROTEGER LA CUENTA DE BLOQUEOS", instruction)
        self.assertIn("franco.motoruta", instruction)
        self.assertIn("Honda Wave", instruction)
        self.assertIn("$32.000", instruction)

    def test_reply_deduplication_and_alerts_log(self) -> None:
        fake_responses = {
            "chat_wave": ReplyResponse(
                responder=True,
                mensaje="Buenas! Para Honda Wave no trabajamos, ninguno de nuestros CDI sirve para esa moto.",
                alerta_franco=False,
                motivo_alerta="",
            ),
            "chat_regateo": ReplyResponse(
                responder=True,
                mensaje="A ese número no llego porque ya está súper ajustado. Lo mínimo que te puedo hacer por transferencia hoy es $32.000.",
                alerta_franco=True,
                motivo_alerta="Regateo debajo del precio piso ($32.000): ofreció $26.000",
            ),
            "chat_comprobante": ReplyResponse(
                responder=True,
                mensaje="Genial! Ya le pasé tu comprobante y datos a Franco para que verifique la transferencia y te arme el envío.",
                alerta_franco=True,
                motivo_alerta="VENTA CERRADA / REVISAR YA - Comprobante y datos de envío en Messenger",
            ),
        }

        def fake_generate(chat_id: str, raw_text: str) -> ReplyResponse:
            return fake_responses[chat_id]

        with patch.object(main, "generate_reply", side_effect=fake_generate) as mock_gen:
            with TestClient(main.app) as client:
                # 1. Health endpoint
                health = client.get("/health")
                self.assertEqual(health.status_code, 200)
                self.assertEqual(health.json()["status"], "ok")

                # 2. Honda Wave (sin alerta)
                r1 = client.post("/reply", json={"chat_id": "chat_wave", "raw_text": "Sirve para Honda Wave?"})
                self.assertEqual(r1.status_code, 200)
                self.assertEqual(r1.headers.get("X-Chat-Status"), "processed")
                self.assertEqual(set(r1.json().keys()), {"responder", "mensaje", "alerta_franco", "motivo_alerta"})
                self.assertTrue(r1.json()["responder"])
                self.assertFalse(r1.json()["alerta_franco"])
                self.assertFalse(self.test_alerts.exists())

                # 3. Duplicado inmediato (mismo chat_id + mismo raw_text -> NO debe volver a invocar Gemini)
                r1_dup = client.post("/reply", json={"chat_id": "chat_wave", "raw_text": "Sirve para Honda Wave?"})
                self.assertEqual(r1_dup.status_code, 200)
                self.assertEqual(r1_dup.headers.get("X-Chat-Status"), "duplicate")
                self.assertEqual(
                    r1_dup.json(),
                    {"responder": False, "mensaje": "", "alerta_franco": False, "motivo_alerta": ""},
                )
                self.assertEqual(mock_gen.call_count, 1)

                # 3b. Segundo mensaje distinto en el MISMO chat_id -> SÍ debe responder
                r1_turn2 = client.post(
                    "/reply",
                    json={"chat_id": "chat_wave", "raw_text": "Sirve para Honda Wave?\nComprador: Y para una Motomel 150?"},
                )
                self.assertEqual(r1_turn2.status_code, 200)
                self.assertEqual(r1_turn2.headers.get("X-Chat-Status"), "processed")
                self.assertTrue(r1_turn2.json()["responder"])
                self.assertEqual(mock_gen.call_count, 2)

                # 4. Regateo debajo del piso (escribe en alertas.log)
                r2 = client.post("/reply", json={"chat_id": "chat_regateo", "raw_text": "Te doy $26.000"})
                self.assertEqual(r2.status_code, 200)
                self.assertTrue(r2.json()["alerta_franco"])

                # 5. Comprobante por transferencia (escribe segunda entrada en alertas.log)
                r3 = client.post("/reply", json={"chat_id": "chat_comprobante", "raw_text": "Ya transferí"})
                self.assertEqual(r3.status_code, 200)
                self.assertTrue(r3.json()["alerta_franco"])

                # Verificar alertas.log
                log_lines = self.test_alerts.read_text(encoding="utf-8").splitlines()
                self.assertEqual(len(log_lines), 2)
                self.assertIn("chat_id=chat_regateo", log_lines[0])
                self.assertIn("$32.000", log_lines[0])
                self.assertIn("chat_id=chat_comprobante", log_lines[1])
                self.assertIn("VENTA CERRADA / REVISAR YA", log_lines[1])

                # Verificar GET /chats y DELETE /chats/{chat_id}
                chats = client.get("/chats").json()["chats"]
                self.assertEqual(len(chats), 4)
                del_res = client.delete("/chats/chat_wave")
                self.assertEqual(del_res.status_code, 200)
                self.assertFalse(db.is_chat_processed("chat_wave", db_path=self.test_db))

                # 6. dry_run=True NO debe guardar en SQLite, permitiendo luego enviar con dry_run=False
                r_dry = client.post(
                    "/reply",
                    json={"chat_id": "chat_wave", "raw_text": "Prueba dry run", "dry_run": True},
                )
                self.assertEqual(r_dry.status_code, 200)
                self.assertEqual(r_dry.headers.get("X-Chat-Status"), "dry_run")
                self.assertFalse(db.is_chat_processed("chat_wave", "Prueba dry run", self.test_db))

                r_live = client.post(
                    "/reply",
                    json={"chat_id": "chat_wave", "raw_text": "Prueba dry run", "dry_run": False},
                )
                self.assertEqual(r_live.status_code, 200)
                self.assertEqual(r_live.headers.get("X-Chat-Status"), "processed")
                self.assertTrue(db.is_chat_processed("chat_wave", "Prueba dry run", self.test_db))

    def test_validation_rejects_blank_inputs(self) -> None:
        with TestClient(main.app) as client:
            res = client.post("/reply", json={"chat_id": "   ", "raw_text": "hola"})
            self.assertEqual(res.status_code, 422)

    def test_sanitize_strips_leading_greetings_and_preserves_urls(self) -> None:
        from backend.gemini_client import _sanitize_plain_text

        self.assertEqual(_sanitize_plain_text("Hola! Sí, tengo stock."), "Sí, tengo stock.")
        self.assertEqual(_sanitize_plain_text("Hola, sí, tengo stock."), "Sí, tengo stock.")
        self.assertEqual(
            _sanitize_plain_text("Hola Federico! Actualmente no trabajamos CDI para esa moto."),
            "Actualmente no trabajamos CDI para esa moto.",
        )
        self.assertEqual(_sanitize_plain_text("Buenas, sí hay stock."), "Sí hay stock.")
        self.assertEqual(
            _sanitize_plain_text("¡Hola amigo! Buenas tardes, ¿te fijaste los pines?"),
            "¿Te fijaste los pines?",
        )
        self.assertEqual(
            _sanitize_plain_text("Hola! ¿Cómo andás? Sí, tenemos stock."),
            "Sí, tenemos stock.",
        )
        url_msg = "Escribime acá: https://wa.me/5492262247149?text=Hola%20Franco!"
        self.assertEqual(_sanitize_plain_text(url_msg), url_msg)


if __name__ == "__main__":
    unittest.main()
