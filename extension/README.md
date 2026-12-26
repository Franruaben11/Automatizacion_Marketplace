# Extensión Chrome MV3 — Marketplace Copiloto Local

## Instalación en Chrome
1. Levantá el backend local desde la raíz del proyecto:
   ```bash
   backend/.venv/bin/uvicorn backend.main:app --host 127.0.0.1 --port 8000
   ```
2. Abrí `chrome://extensions` en Google Chrome.
3. Activá el **Modo de desarrollador** (esquina superior derecha).
4. Hacé clic en **Cargar descomprimida** y elegí esta carpeta (`extension/`).
5. Abrí `https://www.facebook.com/messages/` y entrá a un chat de Marketplace.

## Primer uso seguro (recomendado)
- Por defecto la extensión arranca **APAGADA** y con **Modo Dry-Run ACTIVADO**.
- Hacé clic en el ícono de la extensión, verificá que **Backend local** diga `Online` y activá **Extensión activa** dejando **Modo Dry-Run** encendido.
- Al abrir un chat de Marketplace con un mensaje pendiente del comprador, la extensión insertará el borrador en el editor de Messenger usando eventos nativos de Lexical **sin presionar Enviar**, para que revises todo antes de pasar a envío real.
