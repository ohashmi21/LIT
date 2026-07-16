// Popup UI. Lets the user declare an intent and timeframe, start/stop a focus
// session, and see time remaining. Communicates with the service worker only.

import type {
  AckResponse,
  RuntimeMessage,
  SettingsResponse,
  StateResponse,
} from "../../core/messages";

function $<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element: ${id}`);
  return el as T;
}

async function send<T>(message: RuntimeMessage): Promise<T> {
  return (await chrome.runtime.sendMessage(message)) as T;
}

const idleView = $("idle-view");
const activeView = $("active-view");
const intentInput = $<HTMLInputElement>("intent-input");
const durationSelect = $<HTMLSelectElement>("duration-select");
const startBtn = $<HTMLButtonElement>("start-btn");
const stopBtn = $<HTMLButtonElement>("stop-btn");
const activeIntent = $("active-intent");
const timerEl = $("timer");
const idleError = $("idle-error");
const modeBadge = $("mode-badge");
const settingsLink = $("settings-link");

let countdownHandle: number | undefined;

function formatTime(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function showIdle(): void {
  idleView.hidden = false;
  activeView.hidden = true;
  if (countdownHandle) {
    window.clearInterval(countdownHandle);
    countdownHandle = undefined;
  }
}

function showActive(intent: string, endsAt: number): void {
  idleView.hidden = true;
  activeView.hidden = false;
  activeIntent.textContent = intent;

  const tick = () => {
    const remaining = endsAt - Date.now();
    if (remaining <= 0) {
      timerEl.textContent = "00:00";
      window.setTimeout(refresh, 500);
      return;
    }
    timerEl.textContent = formatTime(remaining);
  };
  tick();
  if (countdownHandle) window.clearInterval(countdownHandle);
  countdownHandle = window.setInterval(tick, 1000);
}

async function refreshModeBadge(): Promise<void> {
  const { settings } = await send<SettingsResponse>({ type: "GET_SETTINGS" });
  const aiOn = settings.escalationEnabled && settings.apiKey.trim().length > 0;
  modeBadge.textContent = aiOn ? "AI escalation on" : "local-only";
  modeBadge.classList.toggle("ai", aiOn);
}

async function refresh(): Promise<void> {
  const { state } = await send<StateResponse>({ type: "GET_STATE" });
  const now = Date.now();
  if (state.session && state.session.active && state.session.endsAt > now) {
    showActive(state.session.intent, state.session.endsAt);
  } else {
    showIdle();
  }
  await refreshModeBadge();
}

startBtn.addEventListener("click", async () => {
  const intent = intentInput.value.trim();
  idleError.hidden = true;
  if (!intent) {
    idleError.textContent = "Please describe what you want to focus on.";
    idleError.hidden = false;
    return;
  }
  const durationMinutes = Number(durationSelect.value) || 25;
  await send<AckResponse>({ type: "START_SESSION", intent, durationMinutes });
  await refresh();
});

stopBtn.addEventListener("click", async () => {
  await send<AckResponse>({ type: "STOP_SESSION" });
  await refresh();
});

intentInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") startBtn.click();
});

settingsLink.addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
});

void refresh();
