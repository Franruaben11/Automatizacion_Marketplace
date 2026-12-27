/**
 * Service Worker MV3 — Marketplace Copiloto Local
 * Centraliza llamadas al backend local (http://127.0.0.1:8000), estado persistente,
 * límite horario (35/h), horario activo (08:00-23:30), pausa aleatoria (45-150s),
 * Kill Switch inmediato y notificaciones de escritorio (chrome.notifications).
 */

const BACKEND_URL = "http://127.0.0.1:8000";
const MAX_MESSAGES_PER_HOUR = 35;
const ONE_HOUR_MS = 60 * 60 * 1000;
const MIN_DELAY_SEC = 45;
const MAX_DELAY_SEC = 150;
const ACTIVE_START_MINUTES = 8 * 60;       // 08:00
const ACTIVE_END_MINUTES = 23 * 60 + 30;   // 23:30
const NOTIFICATION_ICON = "icons/icon128.png";

const DEFAULT_STATE = {
  enabled: false,                // Apagada por seguridad hasta activación manual
  dryRun: true,                  // Modo DRY_RUN = true por defecto (obligatorio)
  autoQueueCdi: false,           // Recorre automáticamente 1 por 1 chats pendientes de CDI
  killSwitchTriggered: false,
  killSwitchReason: "",
  killSwitchAt: "",
  actionTimestamps: [],          // Timestamps (ms) de mensajes/borradores en la última hora
  nextAllowedAt: 0,              // Timestamp (ms) mínimo para procesar el próximo chat
  lastStatus: "Extensión lista (Dry-Run activado).",
  queueSummary: "Apagada (solo chat abierto)",
  lastChatId: "",
  lastUpdatedAt: "",
};

async function getState() {
  const stored = await chrome.storage.local.get(DEFAULT_STATE);
  const now = Date.now();
  const pruned = (Array.isArray(stored.actionTimestamps) ? stored.actionTimestamps : [])
    .filter((ts) => typeof ts === "number" && now - ts < ONE_HOUR_MS);

  if (pruned.length !== (stored.actionTimestamps || []).length) {
    await chrome.storage.local.set({ actionTimestamps: pruned });
  }

  return {
    ...DEFAULT_STATE,
    ...stored,
    actionTimestamps: pruned,
  };
}

async function setState(patch) {
  const next = {
    ...patch,
    lastUpdatedAt: new Date().toISOString(),
  };
  await chrome.storage.local.set(next);
  const full = await getState();
  await updateBadge(full);
  return full;
}

function isWithinActiveHours(date = new Date()) {
  const totalMinutes = date.getHours() * 60 + date.getMinutes();
  return totalMinutes >= ACTIVE_START_MINUTES && totalMinutes <= ACTIVE_END_MINUTES;
}

function randomCooldownMs() {
  const seconds = MIN_DELAY_SEC + Math.floor(Math.random() * (MAX_DELAY_SEC - MIN_DELAY_SEC + 1));
  return seconds * 1000;
}

async function updateBadge(state) {
  try {
    if (state.killSwitchTriggered) {
      await chrome.action.setBadgeText({ text: "KILL" });
      await chrome.action.setBadgeBackgroundColor({ color: "#dc2626" });
      return;
    }
    if (!state.enabled) {
      await chrome.action.setBadgeText({ text: "OFF" });
      await chrome.action.setBadgeBackgroundColor({ color: "#64748b" });
      return;
    }
    if (state.dryRun) {
      await chrome.action.setBadgeText({ text: "DRY" });
      await chrome.action.setBadgeBackgroundColor({ color: "#d97706" });
      return;
    }
    await chrome.action.setBadgeText({ text: "ON" });
    await chrome.action.setBadgeBackgroundColor({ color: "#16a34a" });
  } catch (err) {
    console.warn("[Marketplace BG] No se pudo actualizar el badge:", err);
  }
}

function notifyDesktop(title, message, { requireInteraction = false, priority = 1 } = {}) {
  const notifId = `mp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  chrome.notifications.create(notifId, {
    type: "basic",
    iconUrl: chrome.runtime.getURL(NOTIFICATION_ICON),
    title,
    message: String(message || "").slice(0, 280),
    priority,
    requireInteraction,
  });
}

async function broadcastToMessagesTabs(payload) {
  let delivered = 0;
  try {
    const tabs = await chrome.tabs.query({ url: "https://www.facebook.com/messages/*" });
    for (const tab of tabs) {
      if (tab.id != null) {
        try {
          await chrome.tabs.sendMessage(tab.id, payload);
          delivered += 1;
        } catch {
          // La pestaña existía antes de instalar/recargar la extensión y requiere F5
        }
      }
    }
  } catch (err) {
    console.warn("[Marketplace BG] Error notificando pestañas:", err);
  }
  return delivered;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 30000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function triggerKillSwitch(reason) {
  const cleanReason = String(reason || "Evento de seguridad detectado").trim();
  const state = await setState({
    enabled: false,
    killSwitchTriggered: true,
    killSwitchReason: cleanReason,
    killSwitchAt: new Date().toISOString(),
    lastStatus: `KILL SWITCH: ${cleanReason}`,
  });

  notifyDesktop(
    "KILL SWITCH ACTIVADO — Extensión apagada",
    `Se detuvo todo inmediatamente: ${cleanReason}`,
    { requireInteraction: true, priority: 2 }
  );

  await broadcastToMessagesTabs({ type: "KILL_SWITCH_ACTIVE", reason: cleanReason });
  return state;
}

function buildStateEnvelope(state) {
  const now = Date.now();
  const cooldownRemainingSec = Math.max(0, Math.ceil((state.nextAllowedAt - now) / 1000));
  return {
    ok: true,
    state,
    withinActiveHours: isWithinActiveHours(),
    recentCount: state.actionTimestamps.length,
    maxPerHour: MAX_MESSAGES_PER_HOUR,
    cooldownRemainingSec,
  };
}

chrome.runtime.onInstalled.addListener(async () => {
  const current = await chrome.storage.local.get(null);
  const initial = {
    ...DEFAULT_STATE,
    ...current,
    // Garantizar que si no existía dryRun, arranque en true
    dryRun: typeof current.dryRun === "boolean" ? current.dryRun : true,
  };
  await chrome.storage.local.set(initial);
  await updateBadge(initial);
});

chrome.runtime.onStartup.addListener(async () => {
  const state = await getState();
  await updateBadge(state);
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    try {
      switch (message?.type) {
        case "GET_STATE": {
          const state = await getState();
          sendResponse(buildStateEnvelope(state));
          return;
        }

        case "UPDATE_SETTINGS": {
          const current = await getState();
          const patch = {};

          if (typeof message.dryRun === "boolean") {
            patch.dryRun = message.dryRun;
          }

          if (typeof message.autoQueueCdi === "boolean") {
            patch.autoQueueCdi = message.autoQueueCdi;
            patch.queueSummary = message.autoQueueCdi
              ? "Escaneando columna de Marketplace..."
              : "Apagada (solo chat abierto)";
            if (!("enabled" in message)) {
              patch.lastStatus = message.autoQueueCdi
                ? "Cola automática de pendientes CDI activada."
                : "Cola automática de pendientes CDI desactivada (solo chat abierto).";
            }
          }

          if (typeof message.enabled === "boolean") {
            if (message.enabled && current.killSwitchTriggered) {
              sendResponse({
                ok: false,
                error: "Kill Switch activo. Revisá tu cuenta y limpiá el Kill Switch antes de reactivar.",
                ...buildStateEnvelope(current),
              });
              return;
            }
            patch.enabled = message.enabled;
            patch.lastStatus = message.enabled
              ? (patch.dryRun ?? current.dryRun)
                ? "Activada en Modo Dry-Run (solo borrador)."
                : "Activada en Modo Envío Real."
              : "Extensión apagada manualmente.";
          }

          let updated = await setState(patch);
          const delivered = await broadcastToMessagesTabs({ type: "STATE_UPDATED", state: updated });
          if (updated.enabled && delivered === 0) {
            updated = await setState({
              lastStatus: "Activada — Recargá la pestaña de Messenger (F5) para conectar la extensión.",
            });
          }
          sendResponse(buildStateEnvelope(updated));
          return;
        }

        case "RESET_KILL_SWITCH": {
          const updated = await setState({
            enabled: false,
            killSwitchTriggered: false,
            killSwitchReason: "",
            killSwitchAt: "",
            lastStatus: "Kill Switch limpiado. Activá la extensión cuando estés listo.",
          });
          await broadcastToMessagesTabs({ type: "STATE_UPDATED", state: updated });
          sendResponse(buildStateEnvelope(updated));
          return;
        }

        case "CHECK_BACKEND_HEALTH": {
          try {
            const resp = await fetchWithTimeout(`${BACKEND_URL}/health`, { method: "GET" }, 3500);
            if (!resp.ok) {
              sendResponse({ ok: false, error: `HTTP ${resp.status}` });
              return;
            }
            const data = await resp.json();
            sendResponse({ ok: true, data });
          } catch (err) {
            sendResponse({ ok: false, error: err?.message || "Backend inaccesible" });
          }
          return;
        }

        case "SET_STATUS": {
          const patch = {};
          if (typeof message.message === "string" && message.message.trim()) {
            patch.lastStatus = message.message.trim().slice(0, 180);
          }
          if (typeof message.queueSummary === "string" && message.queueSummary.trim()) {
            patch.queueSummary = message.queueSummary.trim().slice(0, 140);
          }
          if (Object.keys(patch).length > 0) {
            await setState(patch);
          }
          sendResponse({ ok: true });
          return;
        }

        case "TRIGGER_KILL_SWITCH": {
          const state = await triggerKillSwitch(message.reason);
          sendResponse(buildStateEnvelope(state));
          return;
        }

        case "REQUEST_REPLY": {
          const state = await getState();
          const now = Date.now();

          if (state.killSwitchTriggered) {
            sendResponse({ ok: false, blocked: "kill_switch", error: state.killSwitchReason });
            return;
          }
          if (!state.enabled) {
            sendResponse({ ok: false, blocked: "disabled", error: "Extensión apagada." });
            return;
          }
          if (!isWithinActiveHours()) {
            await setState({ lastStatus: "Fuera de horario activo (08:00–23:30)." });
            sendResponse({ ok: false, blocked: "outside_hours", error: "Fuera de horario activo (08:00–23:30)." });
            return;
          }
          if (state.actionTimestamps.length >= MAX_MESSAGES_PER_HOUR) {
            await setState({ lastStatus: `Tope horario alcanzado (${MAX_MESSAGES_PER_HOUR}/h).` });
            sendResponse({
              ok: false,
              blocked: "rate_limit",
              error: `Tope de ${MAX_MESSAGES_PER_HOUR} mensajes/hora alcanzado.`,
            });
            return;
          }
          if (now < state.nextAllowedAt) {
            const waitSec = Math.ceil((state.nextAllowedAt - now) / 1000);
            sendResponse({ ok: false, blocked: "cooldown", waitSec });
            return;
          }

          const chatId = String(message.chat_id || "").trim();
          const rawText = String(message.raw_text || "").trim();
          if (!chatId || !rawText) {
            sendResponse({ ok: false, error: "chat_id o raw_text vacío." });
            return;
          }

          let resp;
          try {
            resp = await fetchWithTimeout(
              `${BACKEND_URL}/reply`,
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  chat_id: chatId,
                  raw_text: rawText,
                  dry_run: Boolean(state.dryRun),
                }),
              },
              35000
            );
          } catch (err) {
            const errMsg = `No se pudo conectar con ${BACKEND_URL}: ${err?.message || err}`;
            await setState({ lastStatus: errMsg });
            sendResponse({ ok: false, error: errMsg });
            return;
          }

          const chatStatus = resp.headers.get("X-Chat-Status") || "processed";
          if (!resp.ok) {
            const bodyText = await resp.text().catch(() => "");
            const errMsg = `Backend HTTP ${resp.status}: ${bodyText.slice(0, 120)}`;
            await setState({ lastStatus: errMsg });
            sendResponse({ ok: false, error: errMsg });
            return;
          }

          const data = await resp.json();

          if (data?.alerta_franco === true) {
            const motivo = data.motivo_alerta || "Requiere revisión humana";
            notifyDesktop(
              "Alerta Marketplace — Revisar chat",
              `${motivo} (Chat: ${chatId})`,
              { requireInteraction: true, priority: 2 }
            );
          }

          sendResponse({
            ok: true,
            data,
            chatStatus,
            dryRun: state.dryRun,
          });
          return;
        }

        case "RECORD_CHAT_ACTION": {
          const state = await getState();
          const now = Date.now();
          const cooldownMs = randomCooldownMs();
          const cooldownSec = Math.round(cooldownMs / 1000);
          const nextAllowedAt = now + cooldownMs;

          const updatedTimestamps = message.counted
            ? [...state.actionTimestamps, now]
            : state.actionTimestamps;

          const statusText =
            message.statusText ||
            (message.mode === "dry_run"
              ? `Dry-Run: borrador listo (${message.chat_id}). Pausa ${cooldownSec}s.`
              : `Respuesta enviada (${message.chat_id}). Pausa ${cooldownSec}s.`);

          const updated = await setState({
            actionTimestamps: updatedTimestamps,
            nextAllowedAt,
            lastChatId: message.chat_id || state.lastChatId,
            lastStatus: statusText,
          });

          sendResponse({
            ...buildStateEnvelope(updated),
            cooldownSec,
          });
          return;
        }

        default:
          sendResponse({ ok: false, error: `Mensaje desconocido: ${message?.type}` });
      }
    } catch (err) {
      console.error("[Marketplace BG] Error inesperado:", err);
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
  })();

  return true; // Mantener canal abierto para respuesta async
});
