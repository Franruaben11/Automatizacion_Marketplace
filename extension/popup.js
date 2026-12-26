/**
 * Popup UI controller — Prender/apagar extensión, alternar Dry-Run y monitorear estado.
 */

const toggleEnabled = document.getElementById("toggleEnabled");
const toggleDryRun = document.getElementById("toggleDryRun");
const toggleAutoQueue = document.getElementById("toggleAutoQueue");
const modeBadge = document.getElementById("modeBadge");
const killBanner = document.getElementById("killBanner");
const killReason = document.getElementById("killReason");
const resetKillBtn = document.getElementById("resetKillBtn");
const backendStatus = document.getElementById("backendStatus");
const hoursStatus = document.getElementById("hoursStatus");
const rateStatus = document.getElementById("rateStatus");
const cooldownStatus = document.getElementById("cooldownStatus");
const queueSummary = document.getElementById("queueSummary");
const lastStatus = document.getElementById("lastStatus");

function sendBg(payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(payload, (response) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(response || { ok: false });
    });
  });
}

function renderState(env) {
  if (!env || !env.state) return;
  const { state, withinActiveHours, recentCount, maxPerHour, cooldownRemainingSec } = env;

  toggleEnabled.checked = Boolean(state.enabled);
  toggleEnabled.disabled = Boolean(state.killSwitchTriggered);
  toggleDryRun.checked = Boolean(state.dryRun);
  toggleAutoQueue.checked = Boolean(state.autoQueueCdi);

  if (state.killSwitchTriggered) {
    modeBadge.textContent = "KILL";
    modeBadge.className = "badge badge-kill";
    killBanner.classList.remove("hidden");
    killReason.textContent = state.killSwitchReason || "Detenido por seguridad.";
  } else {
    killBanner.classList.add("hidden");
    if (!state.enabled) {
      modeBadge.textContent = "OFF";
      modeBadge.className = "badge badge-off";
    } else if (state.dryRun) {
      modeBadge.textContent = "DRY-RUN";
      modeBadge.className = "badge badge-dry";
    } else {
      modeBadge.textContent = "ACTIVO";
      modeBadge.className = "badge badge-on";
    }
  }

  hoursStatus.textContent = withinActiveHours ? "Dentro de horario" : "Fuera de horario";
  hoursStatus.className = `metric-value ${withinActiveHours ? "ok" : "warn"}`;

  rateStatus.textContent = `${recentCount} / ${maxPerHour}`;
  rateStatus.className = `metric-value ${recentCount >= maxPerHour ? "err" : "ok"}`;

  if (cooldownRemainingSec > 0) {
    cooldownStatus.textContent = `Esperando ${cooldownRemainingSec}s`;
    cooldownStatus.className = "metric-value warn";
  } else {
    cooldownStatus.textContent = "Lista";
    cooldownStatus.className = "metric-value ok";
  }

  if (queueSummary) {
    queueSummary.textContent = state.autoQueueCdi
      ? state.queueSummary || "Escaneando..."
      : "Apagada";
    queueSummary.className = `metric-value ${state.autoQueueCdi ? "ok" : ""}`;
  }

  lastStatus.textContent = state.lastStatus || "Sin actividad reciente.";
}

async function refreshState() {
  const env = await sendBg({ type: "GET_STATE" });
  if (env.ok) {
    renderState(env);
  }
}

async function checkBackend() {
  const res = await sendBg({ type: "CHECK_BACKEND_HEALTH" });
  if (res.ok) {
    const model = res.data?.model ? ` (${res.data.model})` : "";
    backendStatus.textContent = `Online${model}`;
    backendStatus.className = "metric-value ok";
  } else {
    backendStatus.textContent = "Offline";
    backendStatus.className = "metric-value err";
  }
}

toggleEnabled.addEventListener("change", async () => {
  const res = await sendBg({
    type: "UPDATE_SETTINGS",
    enabled: toggleEnabled.checked,
  });
  if (res.state) {
    renderState(res);
  }
});

toggleDryRun.addEventListener("change", async () => {
  const res = await sendBg({
    type: "UPDATE_SETTINGS",
    dryRun: toggleDryRun.checked,
  });
  if (res.state) {
    renderState(res);
  }
});

toggleAutoQueue.addEventListener("change", async () => {
  const res = await sendBg({
    type: "UPDATE_SETTINGS",
    autoQueueCdi: toggleAutoQueue.checked,
  });
  if (res.state) {
    renderState(res);
  }
});

resetKillBtn.addEventListener("click", async () => {
  const res = await sendBg({ type: "RESET_KILL_SWITCH" });
  if (res.state) {
    renderState(res);
  }
});

// Inicializar y refrescar cada 1s mientras el popup está abierto (actualiza cuenta regresiva)
refreshState();
checkBackend();
setInterval(refreshState, 1000);
