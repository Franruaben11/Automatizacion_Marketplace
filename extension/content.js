/**
 * Content Script MV3 — Solo corre en https://www.facebook.com/messages/* (Marketplace)
 *
 * Reglas de seguridad innegociables:
 * - Selectores basados únicamente en accesibilidad y semántica (role, aria-label, href, tag),
 *   NUNCA clases CSS ofuscadas de Meta.
 * - Inserción en el editor Lexical mediante eventos nativos (ClipboardEvent paste /
 *   document.execCommand("insertText")), NUNCA mutando innerText/textContent directo.
 * - Modo DRY_RUN = true por defecto (inserta borrador sin enviar).
 * - Cola de a 1 chat por vez con pausa aleatoria de 45–150s, tope de 35/hora y horario 08:00–23:30.
 * - No interviene si el último mensaje es del vendedor o si el usuario está tipeando.
 * - Kill Switch inmediato ante CAPTCHA, checkpoint, login, bloqueo temporal o error de envío.
 */

(() => {
  "use strict";

  const LOG_PREFIX = "[Marketplace Copiloto]";
  const SCAN_INTERVAL_MS = 3000;
  const USER_TYPING_GRACE_MS = 15000;
  const MESSAGE_BATCH_WAIT_MS = 60000; // Espera 60s tras mensajes recientes del comprador para agrupar ráfagas
  const OLD_CHAT_SETTLE_MS = 6000;     // Pausa breve de lectura si el chat ya llevaba >=2 min esperando
  const AUTO_NAV_SETTLE_MS = 4000;     // Tiempo de carga del DOM tras abrir un chat de la lista lateral
  const CDI_LISTING_REGEX = /\bcdi(?=\b|\d)|2382c2|2379c2|2380c2/i;

  let isProcessingQueue = false;
  let killSwitchHalted = false;
  let lastUserTypingAt = 0;
  let internalMutationInProgress = false;
  let lastReportedStatus = "";
  let lastReportedQueueSummary = "";
  let lastAutoNavAt = 0;

  // Cola estricta FIFO de a 1 chat por vez (deduplicada por chat_id + contenido del turno)
  const pendingQueue = [];
  const handledSignatures = new Set();
  // Debounce por chat: chatId -> { signature, lastChangeAt }
  const chatDebounceState = new Map();
  // Chats abiertos desde la lista lateral cuyo último mensaje ya tenía >= 2 min de antigüedad
  const preAgedChatIds = new Set();
  try {
    const savedPreAged = sessionStorage.getItem("mp_preaged_chat");
    if (savedPreAged) {
      preAgedChatIds.add(savedPreAged);
      sessionStorage.removeItem("mp_preaged_chat");
    }
  } catch {
    // Ignorar si sessionStorage no está disponible
  }
  // Firmas de ítems laterales ya visitados/revisados (chatId::textoLateral) para no re-abrir en bucle
  const visitedSidebarSignatures = new Set();
  // Chats ya confirmados como respondidos en esta sesión (chatId -> texto lateral al responder)
  const answeredSidebarByChatId = new Map();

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
      preAgedChatIds.delete(chatId);
      chatDebounceState.set(chatId, { signature: turnSignature, lastChangeAt: now });
      return { ready: false, remainingSec: Math.ceil(MESSAGE_BATCH_WAIT_MS / 1000), buyerTyping: true };
    }

    const entry = chatDebounceState.get(chatId);
    if (!entry) {
      chatDebounceState.set(chatId, { signature: turnSignature, lastChangeAt: now });
      const waitMs = preAgedChatIds.has(chatId) ? OLD_CHAT_SETTLE_MS : MESSAGE_BATCH_WAIT_MS;
      return { ready: false, remainingSec: Math.ceil(waitMs / 1000), buyerTyping: false };
    }

    if (entry.signature !== turnSignature) {
      // Llegó un mensaje nuevo en vivo mientras el chat estaba abierto -> siempre esperar 60s completos
      preAgedChatIds.delete(chatId);
      chatDebounceState.set(chatId, { signature: turnSignature, lastChangeAt: now });
      return { ready: false, remainingSec: Math.ceil(MESSAGE_BATCH_WAIT_MS / 1000), buyerTyping: false };
    }

    const requiredWaitMs = preAgedChatIds.has(chatId) ? OLD_CHAT_SETTLE_MS : MESSAGE_BATCH_WAIT_MS;
    const elapsed = now - entry.lastChangeAt;
    if (elapsed < requiredWaitMs) {
      return {
        ready: false,
        remainingSec: Math.max(1, Math.ceil((requiredWaitMs - elapsed) / 1000)),
        buyerTyping: false,
      };
    }

    return { ready: true, remainingSec: 0, buyerTyping: false };
  }

  async function reportStatus(message, queueSummary = null) {
    const cleanMsg = typeof message === "string" ? message.trim() : "";
    const cleanSummary = typeof queueSummary === "string" ? queueSummary.trim() : "";
    const payload = { type: "SET_STATUS" };
    let changed = false;

    if (cleanMsg && cleanMsg !== lastReportedStatus) {
      lastReportedStatus = cleanMsg;
      payload.message = cleanMsg;
      changed = true;
    }
    if (cleanSummary && cleanSummary !== lastReportedQueueSummary) {
      lastReportedQueueSummary = cleanSummary;
      payload.queueSummary = cleanSummary;
      changed = true;
    }
    if (changed) {
      await sendBgMessage(payload);
    }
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

  function extractChatIdFromHref(href) {
    if (!href) return null;
    try {
      const url = new URL(href, location.origin);
      const path = url.pathname;
      const match = path.match(/\/messages\/(?:(e2ee|marketplace)\/)?t\/([^/?#]+)/i);
      if (match) {
        const prefix = match[1] ? `fb_${match[1].toLowerCase()}` : "fb_t";
        return `${prefix}_${match[2]}`;
      }
      const mpMatch = path.match(/\/messages\/marketplace\/([^/?#]+)/i);
      if (mpMatch) {
        return `fb_mp_${mpMatch[1]}`;
      }
    } catch {
      return null;
    }
    return null;
  }

  function extractChatId() {
    return extractChatIdFromHref(location.href);
  }

  function isCdiText(text) {
    return CDI_LISTING_REGEX.test(String(text || ""));
  }

  /**
   * Verifica que el chat abierto sea de Marketplace Y corresponda específicamente a un CDI.
   * Ignora cualquier otra publicación (ej. veleros, impresoras) y chats personales.
   */
  function isCdiMarketplaceChat(mainEl) {
    if (!mainEl) return false;

    const listingLink = mainEl.querySelector('a[href*="/marketplace/item/"], a[href*="/marketplace/"]');
    const headerScope = Array.from(
      mainEl.querySelectorAll('h1, h2, h3, [role="heading"], a[href*="/marketplace/"], [role="button"]')
    )
      .slice(0, 24)
      .map((el) => normalizeSpace(el.textContent))
      .join(" ");

    const hasCdiTitle =
      isCdiText(headerScope) || (listingLink && isCdiText(normalizeSpace(listingLink.textContent)));

    if (!hasCdiTitle) {
      return false;
    }

    // Confirmar además que es un hilo de Marketplace
    if (location.pathname.toLowerCase().includes("/marketplace")) return true;
    if (listingLink) return true;
    if (
      mainEl.querySelector(
        '[aria-label*="Marketplace" i], [aria-label*="publicación" i], [aria-label*="listing" i], [aria-label*="View buyer" i], [aria-label*="Ver comprador" i]'
      )
    ) {
      return true;
    }
    if (/marketplace|ver\s+publicaci[oó]n|view\s+listing|view\s+buyer|ver\s+comprador|ver\s+perfil\s+del\s+comprador/i.test(headerScope)) {
      return true;
    }

    return true;
  }

  function extractSidebarAgeMinutes(text) {
    const s = normalizeSpace(text).toLowerCase();
    // Ejemplos: "· 25 min", "· 1 h", "· 14 h", "· 2 d", "· 1 sem"
    const minMatch = s.match(/(?:·|\s)(\d+)\s*min\b/);
    if (minMatch) return parseInt(minMatch[1], 10);
    if (/(?:·|\s)\d+\s*(?:h|hr|hrs|hora|horas)\b/.test(s)) return 60;
    if (/(?:·|\s)\d+\s*(?:d|día|dias|días|sem|w)\b/.test(s)) return 1440;
    return 0;
  }

  function isColorUnreadBlueOrIndigo(colorStr) {
    if (!colorStr) return false;
    const m = colorStr.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
    if (!m) return false;
    const red = parseInt(m[1], 10);
    const green = parseInt(m[2], 10);
    const blue = parseInt(m[3], 10);
    // Cubre azul Messenger (#0084ff / #0866ff) e índigo/violeta (#5b51d8 / #6254e8 / #4f46e5)
    return blue >= 140 && blue > red + 15 && blue > green + 15;
  }

  /**
   * Detecta ÚNICAMENTE el puntito sólido circular de mensaje no leído a la derecha del ítem.
   * Excluye tildes de Enviado/Entregado (<svg> con <path>) y avatares de Visto (<img>).
   */
  function hasUnreadBlueDot(itemEl) {
    const itemRect = itemEl.getBoundingClientRect();
    const nodes = itemEl.querySelectorAll("span, div, svg");
    for (const el of nodes) {
      const r = el.getBoundingClientRect();
      const isSmallSquare =
        r.width >= 6 &&
        r.width <= 15 &&
        r.height >= 6 &&
        r.height <= 15 &&
        Math.abs(r.width - r.height) <= 2;

      if (!isSmallSquare || r.left <= itemRect.left + itemRect.width * 0.65) {
        continue;
      }

      const aria = normalizeSpace(el.getAttribute("aria-label"));
      if (/\b(?:enviado|entregado|visto|sent|delivered|seen)\b/i.test(aria)) {
        continue;
      }

      const tag = el.tagName.toLowerCase();
      if (tag === "svg") {
        // Un tilde de enviado usa <path>; el punto sólido de no leído usa solo <circle>
        if (el.querySelector("path")) continue;
        const circle = el.querySelector("circle");
        if (!circle) continue;
        const cStyle = getComputedStyle(circle);
        if (isColorUnreadBlueOrIndigo(cStyle.fill) || isColorUnreadBlueOrIndigo(getComputedStyle(el).color)) {
          return true;
        }
        continue;
      }

      // Para div/span: debe ser un nodo vacío (sin texto ni hijos svg/img) y circular
      if (el.querySelector("svg, img") || normalizeSpace(el.textContent).length > 0) {
        continue;
      }
      const style = getComputedStyle(el);
      const radiusPx = parseFloat(style.borderTopLeftRadius) || 0;
      const isCircular = style.borderRadius.includes("%") || radiusPx >= Math.min(r.width, r.height) * 0.4;
      if (isCircular && isColorUnreadBlueOrIndigo(style.backgroundColor)) {
        return true;
      }
    }
    return false;
  }

  function isSidebarItemPending(linkEl, itemChatId = null) {
    const rowContainer = linkEl.closest('[role="row"]') || linkEl;
    const text = normalizeSpace(rowContainer.textContent);
    if (!text) return false;

    // 0. Descartar inmediatamente chats que ya confirmamos respondidos con esta misma vista previa
    if (itemChatId && answeredSidebarByChatId.get(itemChatId) === text.toLowerCase()) {
      return false;
    }

    // 1. Descartar si la vista previa indica que el último mensaje fue nuestro
    if (/(?:^|\s)(?:t[uú]:|vos:|you:|enviaste\b|you\s+sent\b)/i.test(text)) {
      return false;
    }

    const ariaCombined = [
      rowContainer.getAttribute("aria-label") || "",
      linkEl.getAttribute("aria-label") || "",
      ...Array.from(rowContainer.querySelectorAll("[aria-label]")).map((el) => el.getAttribute("aria-label") || ""),
    ].join(" ");

    // 2. Descartar si la fila tiene ícono de recibo de envío/lectura nuestro (Enviado / Entregado / Visto por)
    if (/\b(?:enviado|entregado|visto\s+por|sent|delivered|seen\s+by)\b/i.test(ariaCombined)) {
      return false;
    }

    // 3. Señal positiva A: etiqueta de accesibilidad explícita de no leído
    if (/no\s+le[ií]do|unread|marcar\s+como\s+le[ií]do|mark\s+as\s+read/i.test(ariaCombined)) {
      return true;
    }

    // 4. Señal positiva B: frase explícita de Facebook Marketplace ("está esperando tu respuesta")
    if (/est[aá]\s+esperando\s+tu\s+resp|waiting\s+for\s+your\s+reply/i.test(text)) {
      return true;
    }

    // 5. Señal positiva C: puntito circular sólido azul/índigo de no leído a la derecha
    if (hasUnreadBlueDot(rowContainer)) {
      return true;
    }

    return false;
  }

  function isCurrentSidebarItemFromSeller(chatId) {
    if (!chatId) return false;
    const links = Array.from(
      document.querySelectorAll('a[href*="/messages/t/"], a[href*="/messages/e2ee/t/"], a[href*="/messages/marketplace/t/"]')
    );
    for (const link of links) {
      if (extractChatIdFromHref(link.href) !== chatId) continue;
      if (!isInLeftSidebarGeometry(link)) continue;
      const rowContainer = link.closest('[role="row"]') || link;
      const text = normalizeSpace(rowContainer.textContent);
      if (/(?:^|\s)(?:t[uú]:|vos:|you:|enviaste\b|you\s+sent\b)/i.test(text)) {
        return true;
      }
    }
    return false;
  }

  function hasSellerBubbleStyle(el, stopAtEl) {
    let cur = el;
    for (let depth = 0; depth < 6 && cur && cur !== stopAtEl; depth += 1) {
      const style = getComputedStyle(cur);
      const bg = style.backgroundColor || "";
      const bgImg = style.backgroundImage || "";

      // Las burbujas propias en Messenger usan fondo de color saturado (azul/violeta/gradiente),
      // mientras que las del comprador son gris claro neutro (r≈g≈b) o transparentes.
      if (bgImg && bgImg.includes("gradient")) {
        return true;
      }
      const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
      if (m) {
        const r = parseInt(m[1], 10);
        const g = parseInt(m[2], 10);
        const b = parseInt(m[3], 10);
        const a = m[4] !== undefined ? parseFloat(m[4]) : 1;
        if (a > 0.5) {
          const maxC = Math.max(r, g, b);
          const minC = Math.min(r, g, b);
          // Color claramente saturado (azul/violeta/índigo propio de Messenger, no gris neutro)
          if (maxC - minC >= 45 && b >= 120) {
            return true;
          }
        }
      }
      cur = cur.parentElement;
    }
    return false;
  }

  function rememberAnsweredChatInSidebar(chatId) {
    if (!chatId) return;
    const links = Array.from(
      document.querySelectorAll('a[href*="/messages/t/"], a[href*="/messages/e2ee/t/"], a[href*="/messages/marketplace/t/"]')
    );
    for (const link of links) {
      if (extractChatIdFromHref(link.href) === chatId) {
        const rowContainer = link.closest('[role="row"]') || link;
        const itemText = normalizeSpace(rowContainer.textContent).toLowerCase();
        if (itemText) {
          answeredSidebarByChatId.set(chatId, itemText);
          visitedSidebarSignatures.add(`${chatId}::${itemText}`);
        }
        return;
      }
    }
  }

  function isInLeftSidebarGeometry(el) {
    if (!isElementVisible(el)) return false;
    const r = el.getBoundingClientRect();
    // La columna izquierda de Marketplace ocupa aprox. x=0..460px y cada fila mide >=44px de alto
    return r.left < 420 && r.right < 560 && r.width >= 140 && r.height >= 44 && r.top >= 50;
  }

  function clickSidebarElement(targetEl) {
    targetEl.scrollIntoView({ block: "nearest" });
    if (typeof targetEl.focus === "function") {
      targetEl.focus({ preventScroll: true });
    }
    const r = targetEl.getBoundingClientRect();
    const clientX = Math.round(r.left + Math.min(r.width * 0.4, 80));
    const clientY = Math.round(r.top + r.height / 2);
    const common = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      button: 0,
      buttons: 1,
      clientX,
      clientY,
    };

    try {
      targetEl.dispatchEvent(new PointerEvent("pointerdown", { ...common, pointerId: 1, pointerType: "mouse", isPrimary: true }));
    } catch {
      // Ignorar si PointerEvent no está disponible
    }
    targetEl.dispatchEvent(new MouseEvent("mousedown", common));
    try {
      targetEl.dispatchEvent(new PointerEvent("pointerup", { ...common, buttons: 0, pointerId: 1, pointerType: "mouse", isPrimary: true }));
    } catch {
      // Ignorar
    }
    targetEl.dispatchEvent(new MouseEvent("mouseup", { ...common, buttons: 0 }));
    if (typeof targetEl.click === "function") {
      targetEl.click();
    } else {
      targetEl.dispatchEvent(new MouseEvent("click", { ...common, buttons: 0 }));
    }
  }

  /**
   * Busca en la lista lateral de Marketplace todos los chats pendientes de CDI (de arriba hacia abajo).
   * Ignora por completo chats personales y publicaciones que no sean CDI.
   */
  function scanPendingCdiSidebar(currentChatId) {
    const mainEl = findActiveMain();
    const rawGrid = mainEl ? findMessageContainer(mainEl).container : null;
    // Solo excluir el grid de mensajes si realmente está en la columna central (no si cayó al fallback mainEl)
    const centerMessageGrid =
      rawGrid && rawGrid !== mainEl && rawGrid.getBoundingClientRect().left > 240 ? rawGrid : null;

    const stats = { total: 0, cdi: 0, pending: 0 };
    const candidates = [];
    const seenKeys = new Set();

    // Pasada 1: enlaces directos <a href="/messages/.../t/...">
    const links = Array.from(
      document.querySelectorAll('a[href*="/messages/t/"], a[href*="/messages/e2ee/t/"], a[href*="/messages/marketplace/t/"]')
    ).filter((a) => {
      if (!isInLeftSidebarGeometry(a)) return false;
      if (centerMessageGrid && centerMessageGrid.contains(a)) return false;
      return true;
    });

    for (const link of links) {
      const itemChatId = extractChatIdFromHref(link.href);
      if (!itemChatId || seenKeys.has(itemChatId)) continue;
      seenKeys.add(itemChatId);
      stats.total += 1;

      const rowContainer = link.closest('[role="row"]') || link;
      const itemText = normalizeSpace(rowContainer.textContent);
      if (!isCdiText(itemText)) continue;
      stats.cdi += 1;

      const isCurrent =
        itemChatId === currentChatId ||
        link.getAttribute("aria-current") === "page" ||
        rowContainer.getAttribute("aria-selected") === "true";
      if (isCurrent) continue;

      if (!isSidebarItemPending(link, itemChatId)) continue;
      stats.pending += 1;

      const sidebarSig = `${itemChatId}::${itemText.toLowerCase()}`;
      if (visitedSidebarSignatures.has(sidebarSig)) continue;

      candidates.push({
        clickTarget: link,
        href: link.href || null,
        itemChatId,
        sidebarSig,
        ageMin: extractSidebarAgeMinutes(itemText),
        label: itemText.slice(0, 48),
      });
    }

    // Pasada 2 (fallback accesibilidad): filas [role="row"] o [role="link"] en la columna izquierda sin <a href>
    if (candidates.length === 0 && stats.total === 0) {
      const leftRows = Array.from(document.querySelectorAll('[role="row"], [role="listitem"]')).filter((row) => {
        if (!isInLeftSidebarGeometry(row)) return false;
        if (row.querySelector('[role="row"]')) return false;
        if (centerMessageGrid && centerMessageGrid.contains(row)) return false;
        return true;
      });

      for (const row of leftRows) {
        const itemText = normalizeSpace(row.textContent);
        if (!itemText || itemText.length < 6) continue;
        const rowKey = `row::${itemText.toLowerCase()}`;
        if (seenKeys.has(rowKey)) continue;
        seenKeys.add(rowKey);
        stats.total += 1;

        if (!isCdiText(itemText)) continue;
        stats.cdi += 1;

        if (row.getAttribute("aria-selected") === "true") continue;
        if (row.querySelector('a[aria-current="page"]')) continue;
        if (!isSidebarItemPending(row)) continue;
        stats.pending += 1;

        if (visitedSidebarSignatures.has(rowKey)) continue;

        // Nunca apuntar a [role="button"] (puede ser el botón "..." de opciones de la fila)
        const innerLink =
          row.querySelector('a[href*="/messages/t/"], a[href*="/messages/e2ee/t/"], a[href*="/messages/marketplace/t/"]') ||
          row.querySelector('[role="link"]') ||
          row.querySelector('[role="gridcell"]');
        const href = innerLink && innerLink.href ? innerLink.href : null;
        const itemChatId = href ? extractChatIdFromHref(href) : null;
        if (itemChatId && itemChatId === currentChatId) continue;

        candidates.push({
          clickTarget: innerLink || row,
          href,
          itemChatId,
          sidebarSig: rowKey,
          ageMin: extractSidebarAgeMinutes(itemText),
          label: itemText.slice(0, 48),
        });
      }
    }

    return { nextItem: candidates[0] || null, pendingReadyCount: candidates.length, stats };
  }

  async function tryOpenNextPendingCdiChat(stateEnv) {
    const { state, withinActiveHours, recentCount, maxPerHour, cooldownRemainingSec } = stateEnv;
    if (!state.enabled || !state.autoQueueCdi || state.killSwitchTriggered) return false;

    const currentChatId = extractChatId();
    const { nextItem, pendingReadyCount, stats } = scanPendingCdiSidebar(currentChatId);
    const summaryText = nextItem
      ? `${pendingReadyCount} CDI sin leer · Próx: ${nextItem.label.split("·")[0].trim()}`
      : `0 pendientes (izq=${stats.total}, CDI=${stats.cdi}, noLeidos=${stats.pending})`;

    if (!withinActiveHours) {
      await reportStatus("Fuera de horario activo (08:00–23:30).", summaryText);
      return true;
    }
    if (recentCount >= maxPerHour) {
      await reportStatus(`Tope horario alcanzado (${recentCount}/${maxPerHour}).`, summaryText);
      return true;
    }

    const now = Date.now();
    if (now - lastAutoNavAt < AUTO_NAV_SETTLE_MS) return true;

    if (cooldownRemainingSec > 0) {
      await reportStatus(
        `Cola CDI: pausa antibloqueo (${cooldownRemainingSec}s) antes del próximo chat...`,
        summaryText
      );
      return true;
    }

    // Si el usuario estuvo tipeando o hay un borrador sin enviar en el editor, NO cambiar de chat
    const mainEl = findActiveMain();
    if (mainEl) {
      const editor = findLexicalEditor(mainEl);
      if (editor && normalizeSpace(editor.textContent).length > 0) {
        await reportStatus(
          state.dryRun
            ? "Dry-Run: borrador en editor. Apretá Enter o borralo para pasar al próximo CDI."
            : "Borrador en editor — pausado antes de cambiar de chat.",
          summaryText
        );
        return true;
      }
      if (Date.now() - lastUserTypingAt < USER_TYPING_GRACE_MS) {
        await reportStatus("Usuario tipeando — pausado antes de cambiar de chat.", summaryText);
        return true;
      }
    }

    if (!nextItem) {
      await reportStatus(
        `Cola CDI: 0 pendientes visibles (izq=${stats.total}, CDI=${stats.cdi}, noLeidos=${stats.pending}).`,
        summaryText
      );
      return true;
    }

    if (nextItem.itemChatId) {
      if (nextItem.ageMin >= 2) {
        preAgedChatIds.add(nextItem.itemChatId);
      } else {
        preAgedChatIds.delete(nextItem.itemChatId);
      }
    }

    lastAutoNavAt = Date.now();
    await reportStatus(`Cola CDI: abriendo ${nextItem.label}...`, summaryText);
    console.info(LOG_PREFIX, "Abriendo siguiente chat pendiente CDI:", {
      chatId: nextItem.itemChatId,
      href: nextItem.href,
      ageMin: nextItem.ageMin,
      label: nextItem.label,
      stats,
    });

    internalMutationInProgress = true;
    try {
      clickSidebarElement(nextItem.clickTarget);
    } finally {
      internalMutationInProgress = false;
    }

    // Verificar si React cambió efectivamente de chat; si no cambió, probar clic en el texto interno antes de usar href
    await sleep(1400);
    let afterClickChatId = extractChatId();
    if (afterClickChatId && afterClickChatId !== currentChatId) {
      visitedSidebarSignatures.add(nextItem.sidebarSig);
      return true;
    }

    const innerSpan = nextItem.clickTarget.querySelector("span");
    if (innerSpan) {
      internalMutationInProgress = true;
      try {
        clickSidebarElement(innerSpan);
      } finally {
        internalMutationInProgress = false;
      }
      await sleep(1400);
      afterClickChatId = extractChatId();
      if (afterClickChatId && afterClickChatId !== currentChatId) {
        visitedSidebarSignatures.add(nextItem.sidebarSig);
        return true;
      }
    }

    // Último fallback si el router SPA ignoró el clic sintético
    if (nextItem.href && nextItem.href.startsWith("https://www.facebook.com/messages/")) {
      try {
        if (nextItem.itemChatId && nextItem.ageMin >= 2) {
          sessionStorage.setItem("mp_preaged_chat", nextItem.itemChatId);
        }
      } catch {
        // Ignorar
      }
      await reportStatus(`Cola CDI: navegando a ${nextItem.label}...`, summaryText);
      window.location.assign(nextItem.href);
      return true;
    }

    await reportStatus(
      `Cola CDI: el clic en ${nextItem.label.split("·")[0].trim()} no cambió de chat (sin href).`,
      summaryText
    );
    return true;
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
    /est[aá]\s+esperando\s+tu\s+respuesta/i,
    /waiting\s+for\s+your\s+reply/i,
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
    /^mark\s+as\s+sold$/i,
    /^marcar\s+como\s+vendido$/i,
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
    /^message\s+sent$/i,
    /^mensaje\s+enviado$/i,
    /^enviado(?:\s+.*)?$/i,
    /^entregado(?:\s+.*)?$/i,
    /^visto(?:\s+.*)?$/i,
    /^sent(?:\s+.*)?$/i,
    /^delivered(?:\s+.*)?$/i,
    /^seen(?:\s+.*)?$/i,
    /^hace\s+\d+\s*(?:seg|s|min|m|h|hs|hora|horas|d|d[ií]a|d[ií]as|sem)\b/i,
    /^\d+\s*(?:s|m|min|h|d|w)\s+ago$/i,
    /^\d{1,2}[:.]\d{2}\s*(?:am|pm|a\.?\s*m\.?|p\.?\s*m\.?)?$/i,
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

    // 4. Estilo de burbuja propia (azul/violeta/gradiente) y alineación relativa a rowEl (no al panel derecho)
    const bubbleCandidates = getLeafDirAutoNodes(rowEl).filter((el) => {
      if (el.closest('[role="textbox"]')) return false;
      const t = normalizeSpace(el.textContent);
      if (!t || isUiChromeText(t)) return false;
      const r = el.getBoundingClientRect();
      return r.width > 8 && r.height > 8;
    });

    if (bubbleCandidates.length > 0) {
      // 4a. Si alguna burbuja de esta fila tiene fondo saturado azul/violeta/gradiente -> es del vendedor
      if (bubbleCandidates.some((el) => hasSellerBubbleStyle(el, rowEl))) {
        return "seller";
      }

      // 4b. Comparar márgenes dentro de la propia fila (inmune al panel derecho "Personalizar chat")
      const rowRect = rowEl.getBoundingClientRect();
      const refRect = rowRect.width > 200 ? rowRect : gridRect;
      const rect = bubbleCandidates[0].getBoundingClientRect();
      const leftGap = rect.left - refRect.left;
      const rightGap = refRect.right - rect.right;

      if (leftGap > rightGap + 40 && rightGap < 160) {
        return "seller";
      }
      if (rightGap > leftGap + 40) {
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
        // Nunca dejar que una línea corta de metadatos/estado pise un lastSpeaker="seller" confirmado
        if (lastSpeaker !== "seller" || text.length >= 40) {
          lastSpeaker = "unknown";
        }
        messages.push(`Mensaje: ${text}`);
      }
    }

    // Último recurso si rows estuvo vacío pero existen bloques [dir="auto"] visibles en el área de mensajes
    if (messages.length === 0) {
      const leafNodes = getLeafDirAutoNodes(messageGrid).filter((el) => {
        if (el.closest('[role="textbox"]')) return false;
        const t = normalizeSpace(el.textContent);
        if (!t || isUiChromeText(t)) return false;
        if (headingTexts.includes(t) || /^ARS[\d.,]+/i.test(t)) return false;
        return isElementVisible(el);
      });

      const seenFallback = new Set();
      for (const el of leafNodes.slice(-15)) {
        const t = normalizeSpace(el.textContent);
        if (seenFallback.has(t)) continue;
        seenFallback.add(t);
        if (hasSellerBubbleStyle(el, messageGrid)) {
          lastSpeaker = "seller";
          messages.push(`Vendedor (Vos): ${t}`);
        } else {
          lastSpeaker = "buyer";
          messages.push(`Comprador: ${t}`);
        }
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

        // 2. Consultar estado, horario (08:00-23:30), tope horario (35/h) y cooldown (45-150s)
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
        if (!mainEl || !isCdiMarketplaceChat(mainEl)) {
          await sendBgMessage({ type: "SET_STATUS", message: "Chat actual no es de CDI (ignorado)." });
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
        preAgedChatIds.delete(targetChatId);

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
        rememberAnsweredChatInSidebar(targetChatId);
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

    // Esperar a que termine de cargar el DOM tras un clic automático de la cola lateral
    if (Date.now() - lastAutoNavAt < AUTO_NAV_SETTLE_MS) {
      return;
    }

    const chatId = extractChatId();
    if (state.autoQueueCdi) {
      const preview = scanPendingCdiSidebar(chatId);
      const summaryText = preview.nextItem
        ? `${preview.pendingReadyCount} CDI · Próx: ${preview.nextItem.label.split("·")[0].trim()}`
        : `0 pend. (izq=${preview.stats.total}, CDI=${preview.stats.cdi})`;
      await reportStatus(null, summaryText);
    }

    if (!chatId) {
      if (state.autoQueueCdi) {
        await tryOpenNextPendingCdiChat(stateEnv);
      } else {
        await reportStatus("Abrí un chat de CDI en Marketplace para procesar.");
      }
      return;
    }

    const mainEl = findActiveMain();
    if (!mainEl) {
      await reportStatus("Esperando que cargue la conversación (role=main)...");
      return;
    }
    if (!isCdiMarketplaceChat(mainEl)) {
      if (state.autoQueueCdi) {
        const opened = await tryOpenNextPendingCdiChat(stateEnv);
        if (!opened) {
          await reportStatus("Publicación actual no es de CDI (ignorada).");
        }
      } else {
        await reportStatus("Publicación actual no es de CDI (ignorada).");
      }
      return;
    }

    const convo = extractConversation(mainEl);
    if (!convo.hasMessages || !convo.rawText) {
      if (state.autoQueueCdi) {
        const opened = await tryOpenNextPendingCdiChat(stateEnv);
        if (opened) return;
      }
      await reportStatus(
        `Sin mensajes en ${chatId} (grids=${convo.debug.gridCount}, rows=${convo.debug.visibleRows}).`
      );
      return;
    }
    if (convo.isLastFromSeller || isCurrentSidebarItemFromSeller(chatId)) {
      chatDebounceState.delete(chatId);
      preAgedChatIds.delete(chatId);
      rememberAnsweredChatInSidebar(chatId);
      if (state.autoQueueCdi) {
        const opened = await tryOpenNextPendingCdiChat(stateEnv);
        if (opened) return;
      }
      await reportStatus("Último mensaje es del vendedor — sin intervenir.");
      return;
    }
    const turnSignature = buildTurnSignature(chatId, convo.rawText);
    if (handledSignatures.has(turnSignature)) {
      chatDebounceState.delete(chatId);
      preAgedChatIds.delete(chatId);
      if (state.autoQueueCdi) {
        await tryOpenNextPendingCdiChat(stateEnv);
      }
      return;
    }

    if (isUserTyping(mainEl)) {
      const editor = findLexicalEditor(mainEl);
      const hasDraft = editor && normalizeSpace(editor.textContent).length > 0;
      await reportStatus(
        hasDraft && state.dryRun
          ? "Dry-Run: borrador en editor. Apretá Enter o borralo para continuar."
          : "Usuario tipeando o borrador pendiente en editor — pausado."
      );
      return;
    }

    // Ventana de espera (60s en mensajes nuevos / 6s en chats que ya llevaban >=2 min esperando)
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
      if (message.state?.autoQueueCdi) {
        // Al activar el recorrido, limpiar memoria de ítems visitados para iniciar un barrido fresco
        visitedSidebarSignatures.clear();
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
