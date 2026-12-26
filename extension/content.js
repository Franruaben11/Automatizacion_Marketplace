/**
 * Content Script MV3 — Solo corre en https://www.facebook.com/messages/* (Marketplace)
 *
 * Reglas de seguridad innegociables:
 * - Selectores basados únicamente en accesibilidad y semántica (role, aria-label, href, tag),
 *   NUNCA clases CSS ofuscadas de Meta.
 * - Inserción en el editor Lexical mediante eventos nativos (ClipboardEvent paste /
 *   document.execCommand("insertText")), NUNCA mutando innerText/textContent directo.
 * - Modo DRY_RUN = true por defecto (inserta borrador sin enviar).
 * - Cola de a 1 chat por vez con pausa aleatoria de 45–150s, tope de 15/hora y horario 08:00–23:30.
 * - No interviene si el último mensaje es del vendedor o si el usuario está tipeando.
 * - Kill Switch inmediato ante CAPTCHA, checkpoint, login, bloqueo temporal o error de envío.
 */

(() => {
  "use strict";

  const LOG_PREFIX = "[Marketplace Copiloto]";
  const SCAN_INTERVAL_MS = 3000;
  const USER_TYPING_GRACE_MS = 15000;
  const MESSAGE_BATCH_WAIT_MS = 60000; // Espera 60s tras el último mensaje del comprador para agrupar ráfagas

  let isProcessingQueue = false;
  let killSwitchHalted = false;
  let lastUserTypingAt = 0;
  let internalMutationInProgress = false;
  let lastReportedStatus = "";

  // Cola estricta FIFO de a 1 chat por vez (deduplicada por chat_id + contenido del turno)
  const pendingQueue = [];
  const handledSignatures = new Set();
  // Debounce por chat: chatId -> { signature, lastChangeAt }
  const chatDebounceState = new Map();

  function buildTurnSignature(chatId, rawText) {
    return `${chatId}::${normalizeSpace(rawText).toLowerCase()}`;
  }

  function isBuyerTypingIndicatorVisible(mainEl) {
    if (!mainEl) return false;
    if (
      mainEl.querySelector(
        '[aria-label*="está escribiendo" i], [aria-label*="esta escribiendo" i], [aria-label*="is typing" i]'
      )
    ) {
      return true;
    }
    const nodes = mainEl.querySelectorAll('[dir="auto"]');
    for (const el of nodes) {
      if (el.closest('[role="textbox"]')) continue;
      const t = normalizeSpace(el.textContent);
      if (t.length > 0 && t.length < 60 && /est[aá]\s+escribiendo|is\s+typing/i.test(t)) {
        return true;
      }
    }
    return false;
  }

  function evaluateBatchDebounce(chatId, turnSignature, mainEl) {
    const now = Date.now();
    if (isBuyerTypingIndicatorVisible(mainEl)) {
      chatDebounceState.set(chatId, { signature: turnSignature, lastChangeAt: now });
      return { ready: false, remainingSec: Math.ceil(MESSAGE_BATCH_WAIT_MS / 1000), buyerTyping: true };
    }

    const entry = chatDebounceState.get(chatId);
    if (!entry || entry.signature !== turnSignature) {
      chatDebounceState.set(chatId, { signature: turnSignature, lastChangeAt: now });
      return { ready: false, remainingSec: Math.ceil(MESSAGE_BATCH_WAIT_MS / 1000), buyerTyping: false };
    }

    const elapsed = now - entry.lastChangeAt;
    if (elapsed < MESSAGE_BATCH_WAIT_MS) {
      return {
        ready: false,
        remainingSec: Math.max(1, Math.ceil((MESSAGE_BATCH_WAIT_MS - elapsed) / 1000)),
        buyerTyping: false,
      };
    }

    return { ready: true, remainingSec: 0, buyerTyping: false };
  }

  async function reportStatus(message) {
    const clean = String(message || "").trim();
    if (!clean || clean === lastReportedStatus) return;
    lastReportedStatus = clean;
    await sendBgMessage({ type: "SET_STATUS", message: clean });
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function normalizeSpace(text) {
    return String(text || "").replace(/\s+/g, " ").trim();
  }

  function sendBgMessage(payload) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(payload, (response) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
            return;
          }
          resolve(response || { ok: false, error: "Sin respuesta del background" });
        });
      } catch (err) {
        resolve({ ok: false, error: err?.message || String(err) });
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 1. Detección de actividad humana (si el usuario está tipeando, no intervenir)
  // ---------------------------------------------------------------------------

  function markUserTyping(event) {
    if (internalMutationInProgress) return;
    if (event && event.isTrusted === false) return;
    lastUserTypingAt = Date.now();
  }

  document.addEventListener("keydown", markUserTyping, true);
  document.addEventListener("compositionstart", markUserTyping, true);
  document.addEventListener(
    "input",
    (event) => {
      if (internalMutationInProgress) return;
      if (event && event.isTrusted === false) return;
      const target = event.target;
      if (target && target.closest && target.closest('[role="textbox"][contenteditable="true"]')) {
        lastUserTypingAt = Date.now();
      }
    },
    true
  );

  function isElementVisible(el) {
    if (!el || el.getAttribute("aria-hidden") === "true") return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  /**
   * En la SPA de Facebook pueden coexistir varios [role="main"] (algunos ocultos).
   * Selecciona el [role="main"] visible que contiene el editor [role="textbox"] o el más grande visible.
   */
  function findActiveMain() {
    const mains = Array.from(document.querySelectorAll('[role="main"]')).filter((el) => {
      if (el.getAttribute("aria-hidden") === "true") return false;
      const r = el.getBoundingClientRect();
      return r.width > 200 && r.height > 200;
    });

    if (mains.length === 0) {
      return document.querySelector('[role="main"]');
    }

    const withTextbox = mains.find((m) =>
      Boolean(m.querySelector('[role="textbox"][contenteditable="true"]'))
    );
    if (withTextbox) return withTextbox;

    mains.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      return rb.width * rb.height - ra.width * ra.height;
    });
    return mains[0];
  }

  function findLexicalEditor(mainEl) {
    const scope = mainEl || findActiveMain();
    if (!scope) return null;
    const candidates = Array.from(
      scope.querySelectorAll('[role="textbox"][contenteditable="true"], [contenteditable="true"][aria-label]')
    ).filter(isElementVisible);
    return candidates[0] || scope.querySelector('[role="textbox"][contenteditable="true"]');
  }

  function isUserTyping(mainEl) {
    const now = Date.now();
    if (now - lastUserTypingAt < USER_TYPING_GRACE_MS) {
      return true;
    }

    const editor = findLexicalEditor(mainEl);
    if (!editor) return false;

    const existingText = normalizeSpace(editor.textContent);
    if (existingText.length > 0) {
      // Ya hay texto en el editor (el usuario está escribiendo o ya hay un borrador)
      return true;
    }

    const active = document.activeElement;
    if (active && (active === editor || editor.contains(active))) {
      // Si el cursor está puesto en el editor y hubo interacción reciente, no molestar
      if (now - lastUserTypingAt < USER_TYPING_GRACE_MS * 2) {
        return true;
      }
    }

    return false;
  }

  // ---------------------------------------------------------------------------
  // 2. Kill Switch inmediato (CAPTCHA, checkpoint, login, bloqueo o error de envío)
  // ---------------------------------------------------------------------------

  function detectKillSwitchCondition({ includeSendErrors = false } = {}) {
    const href = location.href.toLowerCase();
    if (
      href.includes("/checkpoint") ||
      href.includes("/login") ||
      href.includes("/two_step_verification") ||
      href.includes("/recover") ||
      href.includes("captcha")
    ) {
      return `Redirección de seguridad/sesión detectada en URL (${location.pathname})`;
    }

    // Iframes de CAPTCHA / Arkose / reCAPTCHA / hCaptcha
    const captchaIframe = document.querySelector(
      'iframe[src*="captcha" i], iframe[src*="recaptcha" i], iframe[src*="arkose" i], iframe[src*="hcaptcha" i]'
    );
    if (captchaIframe) {
      return "Se detectó un iframe de CAPTCHA en la página.";
    }

    // Formulario de login (sesión cerrada o expirada)
    const loginForm =
      document.querySelector('form[action*="login" i]') ||
      (document.querySelector('input[name="email"]') && document.querySelector('input[name="pass"]'));
    if (loginForm) {
      return "Se detectó pantalla de inicio de sesión / sesión expirada.";
    }

    // Diálogos o alertas visibles de seguridad / bloqueo / límite de velocidad
    const alertContainers = document.querySelectorAll('[role="dialog"], [role="alertdialog"], [role="alert"]');
    const securityRegex =
      /captcha|confirm[aá]\s+que\s+sos\s+humano|confirm\s+you(?:'re|\s+are)\s+human|verificaci[oó]n\s+de\s+seguridad|security\s+check|checkpoint|est[aá]s\s+usando\s+esta\s+funci[oó]n\s+demasiado\s+r[aá]pido|using\s+this\s+feature\s+too\s+fast|vas\s+demasiado\s+r[aá]pido|temporalmente\s+bloquead|temporarily\s+blocked|cuenta\s+(?:restringida|bloqueada|suspendida)|account\s+(?:restricted|locked|suspended)|sesi[oó]n\s+(?:caducada|expirada)|session\s+expired|no\s+pod[eé]s\s+enviar\s+mensajes|you\s+can'?t\s+send\s+messages/i;

    for (const el of alertContainers) {
      const text = normalizeSpace(el.textContent);
      if (text && securityRegex.test(text)) {
        return `Alerta de seguridad/restricción de Meta: "${text.slice(0, 120)}"`;
      }
    }

    if (includeSendErrors) {
      const mainEl = findActiveMain();
      if (mainEl) {
        const sendErrorRegex =
          /no\s+se\s+pudo\s+enviar|couldn'?t\s+send|failed\s+to\s+send|error\s+al\s+enviar|no\s+se\s+envi[oó]|no\s+pod[eé]s\s+enviar\s+mensajes|you\s+can'?t\s+send\s+messages/i;

        const alertsInMain = mainEl.querySelectorAll('[role="alert"], [aria-label*="error" i], [aria-label*="reintentar" i], [aria-label*="retry" i]');
        for (const el of alertsInMain) {
          const combined = `${el.getAttribute("aria-label") || ""} ${el.textContent || ""}`;
          if (sendErrorRegex.test(combined) || /reintentar|retry/i.test(combined)) {
            return `Error de envío detectado en Messenger: "${normalizeSpace(combined).slice(0, 120)}"`;
          }
        }

        const rows = Array.from(mainEl.querySelectorAll('[role="row"]'));
        const tailRows = rows.slice(-3);
        for (const row of tailRows) {
          const txt = normalizeSpace(row.textContent);
          if (txt && sendErrorRegex.test(txt)) {
            return `Error de envío detectado en el hilo: "${txt.slice(0, 120)}"`;
          }
        }
      }
    }

    return null;
  }

  async function fireKillSwitch(reason) {
    if (killSwitchHalted) return;
    killSwitchHalted = true;
    pendingQueue.length = 0;
    console.error(LOG_PREFIX, "KILL SWITCH:", reason);
    await sendBgMessage({ type: "TRIGGER_KILL_SWITCH", reason });
  }

  // ---------------------------------------------------------------------------
  // 3. Identificación de chat Marketplace y extracción por accesibilidad
  // ---------------------------------------------------------------------------

  function extractChatId() {
    const path = location.pathname;
    const match = path.match(/\/messages\/(?:(e2ee|marketplace)\/)?t\/([^/?#]+)/i);
    if (match) {
      const prefix = match[1] ? `fb_${match[1].toLowerCase()}` : "fb_t";
      return `${prefix}_${match[2]}`;
    }
    const mpMatch = path.match(/\/messages\/marketplace\/([^/?#]+)/i);
    if (mpMatch) {
      return `fb_mp_${mpMatch[1]}`;
    }
    return null;
  }

  function isMarketplaceChat(mainEl) {
    if (!mainEl) return false;

    if (location.pathname.toLowerCase().includes("/marketplace")) {
      return true;
    }

    // Enlace directo a la publicación de Marketplace dentro del hilo abierto
    if (mainEl.querySelector('a[href*="/marketplace/"]')) {
      return true;
    }

    // Etiquetas de accesibilidad que refieran a Marketplace o publicación
    if (
      mainEl.querySelector(
        '[aria-label*="Marketplace" i], [aria-label*="publicación" i], [aria-label*="listing" i], [aria-label*="View buyer" i], [aria-label*="Ver comprador" i]'
      )
    ) {
      return true;
    }

    // Encabezados o banner superior del chat abierto
    const headings = Array.from(mainEl.querySelectorAll('h1, h2, h3, [role="heading"], [role="button"], a'))
      .slice(0, 20)
      .map((el) => normalizeSpace(el.textContent))
      .join(" ");

    if (/marketplace|ver\s+publicaci[oó]n|view\s+listing|view\s+buyer|ver\s+comprador|ver\s+perfil\s+del\s+comprador|\bcdi\b/i.test(headings)) {
      return true;
    }

    // En la barra lateral, verificar si el chat seleccionado pertenece a Marketplace
    const nav = document.querySelector('[role="navigation"]');
    if (nav) {
      const selected = nav.querySelector('a[aria-current="page"], [role="row"][aria-selected="true"]');
      if (selected && /marketplace|\bcdi\b/i.test(normalizeSpace(selected.textContent))) {
        return true;
      }
    }

    return false;
  }

  const SYSTEM_ROW_PATTERNS = [
    /si\s+te\s+vas\s+a\s+reunir\s+con\s+alguien/i,
    /ver\s+m[aá]s\s+consejos\s+de\s+seguridad/i,
    /if\s+you'?re\s+meeting\s+someone/i,
    /see\s+more\s+safety\s+tips/i,
    /inici[oó]\s+este\s+chat/i,
    /ver\s+perfil\s+del\s+comprador/i,
    /started\s+this\s+chat/i,
    /view\s+buyer\s+profile/i,
  ];

  const QUICK_REPLY_PATTERNS = [
    /^env[ií]a\s+una\s+respuesta\s+r[aá]pida$/i,
    /^toca\s+una\s+respuesta\s+para\s+envi[aá]rsela/i,
    /^send\s+a\s+quick\s+reply$/i,
    /^tap\s+a\s+reply\s+to\s+send/i,
    /^s[ií]\.?\s*¿?te\s+interesa\??$/i,
    /^lo\s+estoy\s+mirando\.?\s*te\s+avisar[eé]\.?$/i,
    /^lo\s+siento,?\s*no\s+est[aá]\s+disponible\.?$/i,
    /^yes,?\s*are\s+you\s+interested\??$/i,
    /^no,?\s*sorry,?\s*it'?s\s+not\s+available\.?$/i,
  ];

  const UI_CHROME_TEXT_PATTERNS = [
    /^view\s+buyer$/i,
    /^more\s+options$/i,
    /^ver\s+comprador$/i,
    /^m[aá]s\s+opciones$/i,
    /^ver\s+perfil\s+del\s+comprador$/i,
    /^view\s+buyer\s+profile$/i,
    /^ver\s+m[aá]s\s+consejos\s+de\s+seguridad$/i,
    /^see\s+more\s+safety\s+tips$/i,
    /^responder$/i,
    /^reenviar$/i,
    /^reaccionar$/i,
    /^m[aá]s$/i,
    /^reply$/i,
    /^react$/i,
    /^more$/i,
    /^marketplace$/i,
    /^enviado$/i,
    /^entregado$/i,
    /^visto(?:\s+por.*)?$/i,
    /^sent$/i,
    /^delivered$/i,
    /^seen(?:\s+by.*)?$/i,
    /^personalizar\s+chat$/i,
    /^miembros\s+del\s+chat$/i,
    /^multimedia,\s+archivos\s+y\s+enlaces$/i,
    /^privacidad\s+y\s+ayuda$/i,
    /^chat\s+info$/i,
    /^customize\s+chat$/i,
    /^chat\s+members$/i,
    /^media,\s+files\s+and\s+links$/i,
    /^privacy\s+&\s+support$/i,
  ];

  function isQuickReplyBoilerplate(text) {
    return QUICK_REPLY_PATTERNS.some((re) => re.test(text));
  }

  function isSystemNotice(text) {
    return SYSTEM_ROW_PATTERNS.some((re) => re.test(text));
  }

  function isUiChromeText(text) {
    return (
      isQuickReplyBoilerplate(text) ||
      isSystemNotice(text) ||
      UI_CHROME_TEXT_PATTERNS.some((re) => re.test(text))
    );
  }

  function getLeafDirAutoNodes(containerEl) {
    const all = Array.from(containerEl.querySelectorAll('[dir="auto"]'));
    return all.filter((el) => !el.querySelector('[dir="auto"]'));
  }

  function extractCleanTextsFromRow(rowEl) {
    const leafNodes = getLeafDirAutoNodes(rowEl);
    const out = [];

    for (const el of leafNodes) {
      // Ignorar texto dentro del editor Lexical si llegara a caer dentro del mismo contenedor
      if (el.closest('[role="textbox"]')) continue;
      const text = normalizeSpace(el.textContent);
      if (!text || isUiChromeText(text)) continue;

      // Si está dentro de un [role="button"], solo descartar si es un chip de respuesta rápida o acción UI
      const btn = el.closest('[role="button"]');
      if (btn) {
        const btnText = normalizeSpace(btn.textContent);
        const btnAria = normalizeSpace(btn.getAttribute("aria-label"));
        if (
          isUiChromeText(btnText) ||
          isUiChromeText(btnAria) ||
          /respuesta\s+r[aá]pida|quick\s+reply|reaccionar|react|responder|reply|opciones|options/i.test(btnAria)
        ) {
          continue;
        }
      }

      if (!out.includes(text)) {
        out.push(text);
      }
    }

    if (out.length === 0) {
      // Fallback si Messenger no usó [dir="auto"] en la burbuja
      const raw = normalizeSpace(rowEl.textContent);
      if (
        raw &&
        !isUiChromeText(raw) &&
        !/env[ií]a\s+una\s+respuesta\s+r[aá]pida|send\s+a\s+quick\s+reply/i.test(raw)
      ) {
        out.push(raw);
      }
    }

    return out;
  }

  /**
   * Determina quién envió una fila [role="row"] usando únicamente accesibilidad y geometría
   * (sin clases CSS ofuscadas). Devuelve "seller" | "buyer" | "system" | "unknown".
   */
  function classifyRow(rowEl, gridRect, cleanTexts) {
    const rawText = normalizeSpace(rowEl.textContent);
    const ariaLabels = [
      rowEl.getAttribute("aria-label") || "",
      ...Array.from(rowEl.querySelectorAll("[aria-label]")).map((n) => n.getAttribute("aria-label") || ""),
    ]
      .join(" ")
      .trim();

    // 1. Encabezados ocultos de lector de pantalla ("Enviaste", "Tú enviaste", "You sent")
    const srHeadings = Array.from(rowEl.querySelectorAll('h4, h5, h6, [role="heading"]'))
      .map((el) => normalizeSpace(el.textContent))
      .join(" ");

    if (/^(?:enviaste|t[uú]\s+enviaste|vos\s+enviaste|you\s+sent|respondiste|you\s+replied)/i.test(srHeadings)) {
      return "seller";
    }
    if (/\b(?:enviaste|t[uú]\s+enviaste|you\s+sent)\b/i.test(ariaLabels)) {
      return "seller";
    }

    // 2. Detectar si la fila tiene contenido real (texto limpio, imagen o audio)
    const hasAudio = Boolean(
      rowEl.querySelector(
        'audio, [aria-label*="audio" i], [aria-label*="mensaje de voz" i], [aria-label*="voice message" i]'
      )
    );
    const contentImages = Array.from(rowEl.querySelectorAll("img")).filter((img) => {
      const r = img.getBoundingClientRect();
      return r.width >= 56 && r.height >= 56;
    });
    const hasMedia = hasAudio || contentImages.length > 0;
    const joinedClean = cleanTexts.join(" ").trim();

    if (!joinedClean && !hasMedia) {
      return "system";
    }

    // Ignorar separadores puros de fecha/hora (ej. "Hoy 14:20", "25 dic 2026, 21:15")
    if (
      !hasMedia &&
      joinedClean.length < 32 &&
      /^(?:hoy|ayer|lun|mar|mi[eé]|jue|vie|s[aá]b|dom|\d{1,2}[:.]\d{2}|\d{1,2}\s+de\s+)/i.test(joinedClean)
    ) {
      return "system";
    }

    // Si toda la fila es solo un recibo de estado/aviso de sistema
    if (!hasMedia && rawText && isUiChromeText(rawText)) {
      return "system";
    }

    // 3. Comprobar avatar del comprador a la izquierda del mensaje (dentro del grid de mensajes)
    const leftAvatar = Array.from(rowEl.querySelectorAll("img")).some((img) => {
      const r = img.getBoundingClientRect();
      return (
        r.width > 14 &&
        r.width <= 48 &&
        r.height > 14 &&
        r.height <= 48 &&
        r.left < gridRect.left + 110
      );
    });

    if (leftAvatar) {
      return "buyer";
    }

    // 4. Alineación geométrica de la burbuja principal dentro del contenedor de mensajes
    const bubbleCandidates = getLeafDirAutoNodes(rowEl).filter((el) => {
      const t = normalizeSpace(el.textContent);
      if (!t || isUiChromeText(t)) return false;
      const r = el.getBoundingClientRect();
      return r.width > 8 && r.height > 8;
    });

    if (bubbleCandidates.length > 0) {
      const rect = bubbleCandidates[0].getBoundingClientRect();
      const elCenter = (rect.left + rect.right) / 2;
      const gridCenter = gridRect.left + gridRect.width / 2;

      if (elCenter > gridCenter + gridRect.width * 0.1 && rect.right > gridRect.right - 140) {
        return "seller";
      }
      if (elCenter < gridCenter - gridRect.width * 0.05) {
        return "buyer";
      }
    }

    return "unknown";
  }

  function describeRowContent(rowEl, cleanTexts) {
    const parts = [];
    if (cleanTexts.length > 0) {
      parts.push(cleanTexts.join(" "));
    }

    const hasAudio = Boolean(
      rowEl.querySelector(
        'audio, [aria-label*="audio" i], [aria-label*="mensaje de voz" i], [aria-label*="voice message" i]'
      )
    );
    if (hasAudio) {
      parts.push("[Adjunto: audio]");
    }

    const bigImages = Array.from(rowEl.querySelectorAll("img")).filter((img) => {
      const r = img.getBoundingClientRect();
      return r.width >= 56 && r.height >= 56;
    });
    if (bigImages.length > 0) {
      parts.push("[Adjunto: foto]");
    }

    return parts.join(" ").trim();
  }

  function findMessageContainer(mainEl) {
    const visibleGrids = Array.from(mainEl.querySelectorAll('[role="grid"], [role="log"]')).filter((g) => {
      if (g.closest('[role="navigation"]')) return false;
      const r = g.getBoundingClientRect();
      return r.width > 200 && r.height > 120;
    });

    // Preferir explícitamente el grid de mensajes por aria-label (ES / EN)
    const labeledGrid = visibleGrids.find((g) =>
      /mensaje|message|conversaci|conversation/i.test(g.getAttribute("aria-label") || "")
    );
    if (labeledGrid) return { container: labeledGrid, gridCount: visibleGrids.length };

    // Si no tiene ese aria-label, elegir el grid visible con más filas [role="row"]
    if (visibleGrids.length > 0) {
      visibleGrids.sort(
        (a, b) => b.querySelectorAll('[role="row"]').length - a.querySelectorAll('[role="row"]').length
      );
      if (visibleGrids[0].querySelectorAll('[role="row"]').length > 0) {
        return { container: visibleGrids[0], gridCount: visibleGrids.length };
      }
    }

    return { container: mainEl, gridCount: visibleGrids.length };
  }

  function extractConversation(mainEl) {
    const { container: messageGrid, gridCount } = findMessageContainer(mainEl);
    const gridRect = messageGrid.getBoundingClientRect();

    // Tomar únicamente filas hoja [role="row"] (evita filas contenedoras que engloban todo el hilo)
    const allRows = Array.from(messageGrid.querySelectorAll('[role="row"]'));
    let rows = allRows.filter((r) => !r.querySelector('[role="row"]') && isElementVisible(r));
    if (rows.length === 0) {
      rows = allRows.filter(isElementVisible);
    }

    // Fallback accesibilidad: si Messenger renderizó mensajes con [role="gridcell"] sin [role="row"]
    if (rows.length === 0) {
      rows = Array.from(messageGrid.querySelectorAll('[role="gridcell"]')).filter(
        (c) => !c.querySelector('[role="gridcell"]') && isElementVisible(c)
      );
    }

    // Título de publicación desde enlace Marketplace o encabezados de [role="main"]
    const listingLink = mainEl.querySelector('a[href*="/marketplace/item/"], a[href*="/marketplace/"]');
    const headingTexts = Array.from(mainEl.querySelectorAll('h1, h2, h3, [role="heading"]'))
      .slice(0, 8)
      .map((el) => normalizeSpace(el.textContent))
      .filter((t) => t.length > 2 && !/^(?:enviaste|t[uú]\s+enviaste|you\s+sent)/i.test(t));

    const headerLines = [];
    if (listingLink && normalizeSpace(listingLink.textContent)) {
      headerLines.push(`Publicación: ${normalizeSpace(listingLink.textContent)}`);
    }
    if (headingTexts.length > 0) {
      headerLines.push(`Encabezado del chat: ${Array.from(new Set(headingTexts)).join(" | ")}`);
    }

    const messages = [];
    let lastSpeaker = null;

    const recentRows = rows.slice(-30);
    for (const row of recentRows) {
      const cleanTexts = extractCleanTextsFromRow(row);
      const kind = classifyRow(row, gridRect, cleanTexts);
      if (kind === "system") continue;

      const text = describeRowContent(row, cleanTexts);
      if (!text) continue;

      if (kind === "seller") {
        lastSpeaker = "seller";
        messages.push(`Vendedor (Vos): ${text}`);
      } else if (kind === "buyer") {
        lastSpeaker = "buyer";
        messages.push(`Comprador: ${text}`);
      } else {
        lastSpeaker = "unknown";
        messages.push(`Mensaje: ${text}`);
      }
    }

    // Último recurso si rows estuvo vacío pero existen bloques [dir="auto"] visibles en el área de mensajes
    if (messages.length === 0) {
      const fallbackTexts = extractCleanTextsFromRow(messageGrid).filter(
        (t) => !headingTexts.includes(t) && !/^ARS[\d.,]+/i.test(t)
      );
      for (const t of fallbackTexts.slice(-10)) {
        lastSpeaker = "buyer";
        messages.push(`Comprador: ${t}`);
      }
    }

    const isLastFromSeller = lastSpeaker === "seller";
    const rawText = [...headerLines, ...messages].join("\n").trim();

    if (messages.length === 0) {
      console.info(LOG_PREFIX, "Diagnóstico DOM (0 mensajes):", {
        mains: document.querySelectorAll('[role="main"]').length,
        gridCount,
        totalRows: allRows.length,
        visibleRows: rows.length,
        gridAria: messageGrid.getAttribute("aria-label"),
      });
    }

    return {
      hasMessages: messages.length > 0,
      isLastFromSeller,
      lastSpeaker,
      rawText,
      debug: { gridCount, visibleRows: rows.length },
    };
  }

  // ---------------------------------------------------------------------------
  // 4. Inserción compatible con editor Lexical (NUNCA mutar innerText directo)
  // ---------------------------------------------------------------------------

  function placeCaretAtEnd(editorEl) {
    editorEl.focus();
    const selection = window.getSelection();
    if (!selection) return;
    const range = document.createRange();
    range.selectNodeContents(editorEl);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
  }

  function editorContainsText(editorEl, expectedText) {
    const current = normalizeSpace(editorEl.textContent);
    const snippet = normalizeSpace(expectedText).slice(0, 20);
    return current.length > 0 && snippet.length > 0 && current.includes(snippet);
  }

  async function insertIntoLexicalEditor(editorEl, text) {
    internalMutationInProgress = true;
    try {
      placeCaretAtEnd(editorEl);

      // Método 1: ClipboardEvent("paste") nativo (ideal para Lexical)
      try {
        const dt = new DataTransfer();
        dt.setData("text/plain", text);
        const pasteEvent = new ClipboardEvent("paste", {
          clipboardData: dt,
          bubbles: true,
          cancelable: true,
        });
        editorEl.dispatchEvent(pasteEvent);
      } catch (err) {
        console.warn(LOG_PREFIX, "ClipboardEvent paste no disponible:", err);
      }

      await sleep(120);
      if (editorContainsText(editorEl, text)) {
        return true;
      }

      // Método 2: document.execCommand("insertText") nativo
      placeCaretAtEnd(editorEl);
      try {
        document.execCommand("insertText", false, text);
      } catch (err) {
        console.warn(LOG_PREFIX, "execCommand insertText falló:", err);
      }

      await sleep(120);
      if (editorContainsText(editorEl, text)) {
        return true;
      }

      // Método 3: InputEvent("beforeinput") estándar
      placeCaretAtEnd(editorEl);
      try {
        const beforeInput = new InputEvent("beforeinput", {
          inputType: "insertText",
          data: text,
          bubbles: true,
          cancelable: true,
        });
        editorEl.dispatchEvent(beforeInput);
      } catch (err) {
        console.warn(LOG_PREFIX, "InputEvent beforeinput falló:", err);
      }

      await sleep(120);
      return editorContainsText(editorEl, text);
    } finally {
      internalMutationInProgress = false;
    }
  }

  async function triggerSendMessage(mainEl, editorEl) {
    // Preferir botón accesible "Enviar" / "Send"
    const sendBtn =
      mainEl.querySelector('[role="button"][aria-label*="Enviar" i]') ||
      mainEl.querySelector('[role="button"][aria-label*="Send" i]') ||
      mainEl.querySelector('button[aria-label*="Enviar" i], button[aria-label*="Send" i]');

    internalMutationInProgress = true;
    try {
      if (sendBtn && !sendBtn.getAttribute("aria-disabled")) {
        sendBtn.click();
        return;
      }

      // Fallback: evento Enter nativo en el editor Lexical
      editorEl.focus();
      const enterEvent = new KeyboardEvent("keydown", {
        key: "Enter",
        code: "Enter",
        keyCode: 13,
        which: 13,
        bubbles: true,
        cancelable: true,
      });
      editorEl.dispatchEvent(enterEvent);
    } finally {
      internalMutationInProgress = false;
    }
  }

  // ---------------------------------------------------------------------------
  // 5. Cola serializada de a 1 chat por vez
  // ---------------------------------------------------------------------------

  async function processQueue() {
    if (isProcessingQueue || killSwitchHalted) return;
    if (pendingQueue.length === 0) return;

    isProcessingQueue = true;
    try {
      while (pendingQueue.length > 0 && !killSwitchHalted) {
        const targetChatId = pendingQueue.shift();

        // 1. Verificar Kill Switch inmediato antes de cualquier acción
        const ksBefore = detectKillSwitchCondition({ includeSendErrors: false });
        if (ksBefore) {
          await fireKillSwitch(ksBefore);
          break;
        }

        // 2. Consultar estado, horario (08:00-23:30), tope horario (15/h) y cooldown (45-150s)
        const stateEnv = await sendBgMessage({ type: "GET_STATE" });
        if (!stateEnv.ok || !stateEnv.state) break;

        const { state, withinActiveHours, recentCount, maxPerHour, cooldownRemainingSec } = stateEnv;
        if (state.killSwitchTriggered || !state.enabled) {
          break;
        }
        if (!withinActiveHours) {
          await sendBgMessage({ type: "SET_STATUS", message: "Fuera de horario activo (08:00–23:30)." });
          break;
        }
        if (recentCount >= maxPerHour) {
          await sendBgMessage({
            type: "SET_STATUS",
            message: `Tope horario alcanzado (${recentCount}/${maxPerHour}).`,
          });
          break;
        }
        if (cooldownRemainingSec > 0) {
          await sendBgMessage({
            type: "SET_STATUS",
            message: `Pausa antibloqueo activa (${cooldownRemainingSec}s restantes)...`,
          });
          // Volver a encolar al frente y esperar hasta la próxima revisión sin bloquear
          pendingQueue.unshift(targetChatId);
          break;
        }

        // 3. Verificar que el chat siga abierto y sea de Marketplace
        const currentChatId = extractChatId();
        if (currentChatId !== targetChatId) {
          continue;
        }

        const mainEl = findActiveMain();
        if (!mainEl || !isMarketplaceChat(mainEl)) {
          await sendBgMessage({ type: "SET_STATUS", message: "Chat actual no es de Marketplace (ignorado)." });
          continue;
        }

        // 4. Respeto al humano: si el usuario está tipeando, no intervenir
        if (isUserTyping(mainEl)) {
          await sendBgMessage({ type: "SET_STATUS", message: "Usuario tipeando o borrador existente — sin intervenir." });
          continue;
        }

        // 5. Extraer conversación y verificar que el último mensaje NO sea del vendedor
        const convo = extractConversation(mainEl);
        if (!convo.hasMessages || !convo.rawText) {
          continue;
        }
        if (convo.isLastFromSeller) {
          await sendBgMessage({ type: "SET_STATUS", message: "Último mensaje es del vendedor — sin intervenir." });
          continue;
        }

        const turnSignature = buildTurnSignature(targetChatId, convo.rawText);
        if (handledSignatures.has(turnSignature)) {
          chatDebounceState.delete(targetChatId);
          continue;
        }

        // Re-verificar ventana de espera de 60s por si entró otro mensaje justo ahora
        const debounce = evaluateBatchDebounce(targetChatId, turnSignature, mainEl);
        if (!debounce.ready) {
          await reportStatus(
            debounce.buyerTyping
              ? "Comprador escribiendo... reiniciando espera de 60s."
              : `Esperando ${debounce.remainingSec}s por si el comprador manda más mensajes...`
          );
          continue;
        }

        // 6. Consultar backend local (POST /reply vía background.js)
        await sendBgMessage({ type: "SET_STATUS", message: `Consultando backend para ${targetChatId}...` });
        const replyRes = await sendBgMessage({
          type: "REQUEST_REPLY",
          chat_id: targetChatId,
          raw_text: convo.rawText,
        });

        if (!replyRes.ok) {
          if (replyRes.blocked === "cooldown") {
            pendingQueue.unshift(targetChatId);
          }
          continue;
        }

        // Marcar SOLO este estado de conversación (chat_id + rawText) para permitir futuros turnos nuevos
        handledSignatures.add(turnSignature);
        chatDebounceState.delete(targetChatId);

        const { data, chatStatus, dryRun } = replyRes;
        if (chatStatus === "duplicate") {
          await sendBgMessage({ type: "SET_STATUS", message: `Chat ${targetChatId} ya procesado en SQLite.` });
          continue;
        }

        if (!data || !data.responder || !data.mensaje) {
          const reason = data?.alerta_franco
            ? `Sin respuesta automática (alerta a Franco: ${data.motivo_alerta})`
            : `Backend decidió no responder (${targetChatId}).`;
          await sendBgMessage({ type: "SET_STATUS", message: reason });
          continue;
        }

        // 7. Re-verificar Kill Switch, chat activo y actividad humana antes de tocar Lexical
        const ksMid = detectKillSwitchCondition({ includeSendErrors: false });
        if (ksMid) {
          await fireKillSwitch(ksMid);
          break;
        }
        if (extractChatId() !== targetChatId) {
          continue;
        }
        const liveMain = findActiveMain();
        if (!liveMain || isUserTyping(liveMain)) {
          await sendBgMessage({ type: "SET_STATUS", message: "Abortado: el usuario comenzó a tipear." });
          continue;
        }

        const editorEl = findLexicalEditor(liveMain);
        if (!editorEl) {
          await sendBgMessage({ type: "SET_STATUS", message: "No se encontró el editor Lexical (role=textbox)." });
          continue;
        }

        const inserted = await insertIntoLexicalEditor(editorEl, data.mensaje);
        if (!inserted) {
          await sendBgMessage({
            type: "SET_STATUS",
            message: "No se pudo insertar texto nativamente en Lexical (abortado por seguridad).",
          });
          continue;
        }

        // 8. Modo DRY_RUN (por defecto): deja el borrador listo sin enviar
        if (dryRun) {
          console.info(LOG_PREFIX, "[DRY_RUN] Borrador insertado sin enviar:", {
            chat_id: targetChatId,
            mensaje: data.mensaje,
            alerta_franco: data.alerta_franco,
          });
          await sendBgMessage({
            type: "RECORD_CHAT_ACTION",
            chat_id: targetChatId,
            mode: "dry_run",
            counted: false, // En Dry-Run no se envía nada, pero sí aplica pausa aleatoria 45-150s
            statusText: `Dry-Run: borrador insertado en ${targetChatId} (sin enviar).`,
          });
          continue;
        }

        // 9. Modo Envío Real (DRY_RUN = false): pausa humana proporcional al largo antes de enviar
        const typingPauseMs = Math.min(6000, Math.max(1800, data.mensaje.length * 35)) + Math.floor(Math.random() * 800);
        await sleep(typingPauseMs);

        // Última verificación antes de presionar Enviar
        const ksPreSend = detectKillSwitchCondition({ includeSendErrors: false });
        if (ksPreSend) {
          await fireKillSwitch(ksPreSend);
          break;
        }
        if (killSwitchHalted || extractChatId() !== targetChatId) {
          break;
        }
        if (Date.now() - lastUserTypingAt < USER_TYPING_GRACE_MS) {
          await sendBgMessage({ type: "SET_STATUS", message: "Envío cancelado: usuario tipeando." });
          continue;
        }

        await triggerSendMessage(liveMain, editorEl);

        // Esperar confirmación visual y verificar errores de envío
        await sleep(2500);

        const ksPostSend = detectKillSwitchCondition({ includeSendErrors: true });
        if (ksPostSend) {
          await fireKillSwitch(ksPostSend);
          break;
        }

        // Si el mensaje quedó atascado en el editor sin enviarse -> posible bloqueo/error de envío
        if (editorContainsText(editorEl, data.mensaje)) {
          await fireKillSwitch("El mensaje permaneció sin enviarse en el editor (posible error o restricción de envío).");
          break;
        }

        await sendBgMessage({
          type: "RECORD_CHAT_ACTION",
          chat_id: targetChatId,
          mode: "live",
          counted: true,
          statusText: `Mensaje enviado en ${targetChatId}.`,
        });
      }
    } finally {
      isProcessingQueue = false;
    }
  }

  // ---------------------------------------------------------------------------
  // 6. Observación liviana del chat abierto y mensajes desde background.js
  // ---------------------------------------------------------------------------

  async function scanOpenChat() {
    if (killSwitchHalted) return;

    const ks = detectKillSwitchCondition({ includeSendErrors: false });
    if (ks) {
      await fireKillSwitch(ks);
      return;
    }

    const stateEnv = await sendBgMessage({ type: "GET_STATE" });
    if (!stateEnv.ok || !stateEnv.state) return;

    const { state } = stateEnv;
    if (state.killSwitchTriggered) {
      killSwitchHalted = true;
      return;
    }
    if (!state.enabled) return;

    const chatId = extractChatId();
    if (!chatId) {
      await reportStatus("Abrí un chat de Marketplace para procesar.");
      return;
    }

    const mainEl = findActiveMain();
    if (!mainEl) {
      await reportStatus("Esperando que cargue la conversación (role=main)...");
      return;
    }
    if (!isMarketplaceChat(mainEl)) {
      await reportStatus("Chat actual no parece de Marketplace (ignorado).");
      return;
    }

    const convo = extractConversation(mainEl);
    if (!convo.hasMessages || !convo.rawText) {
      await reportStatus(
        `Sin mensajes en ${chatId} (grids=${convo.debug.gridCount}, rows=${convo.debug.visibleRows}).`
      );
      return;
    }
    if (convo.isLastFromSeller) {
      chatDebounceState.delete(chatId);
      await reportStatus("Último mensaje es del vendedor — sin intervenir.");
      return;
    }
    if (isUserTyping(mainEl)) {
      await reportStatus("Usuario tipeando o borrador existente — pausado.");
      return;
    }

    const turnSignature = buildTurnSignature(chatId, convo.rawText);
    if (handledSignatures.has(turnSignature)) {
      chatDebounceState.delete(chatId);
      return;
    }

    // Ventana de espera de 60s tras el último mensaje del comprador para agrupar múltiples mensajes
    const debounce = evaluateBatchDebounce(chatId, turnSignature, mainEl);
    if (!debounce.ready) {
      await reportStatus(
        debounce.buyerTyping
          ? "Comprador escribiendo... esperando 60s."
          : `Esperando ${debounce.remainingSec}s por si el comprador manda más mensajes...`
      );
      return;
    }

    if (!pendingQueue.includes(chatId)) {
      pendingQueue.push(chatId);
    }

    if (pendingQueue.length > 0) {
      processQueue();
    }
  }

  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === "KILL_SWITCH_ACTIVE") {
      killSwitchHalted = true;
      pendingQueue.length = 0;
    } else if (message?.type === "STATE_UPDATED") {
      if (message.state && !message.state.killSwitchTriggered) {
        killSwitchHalted = false;
      }
      if (message.state?.enabled) {
        scanOpenChat();
      }
    }
  });

  // Escaneo periódico conservador (sin polling agresivo ni scraping de pestañas)
  setInterval(scanOpenChat, SCAN_INTERVAL_MS);
  setTimeout(scanOpenChat, 1500);
})();
