// Settings page. Manages the optional AI escalation configuration and provides
// privacy controls (save, clear all data and keys).

import type {
  AckResponse,
  RuntimeMessage,
  SettingsResponse,
} from "../../core/messages";
import type { AiSettings, ModelProvider } from "../../core/types";

function $<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element: ${id}`);
  return el as T;
}

async function send<T>(message: RuntimeMessage): Promise<T> {
  return (await chrome.runtime.sendMessage(message)) as T;
}

const escalationToggle = $<HTMLInputElement>("escalation-toggle");
const providerSelect = $<HTMLSelectElement>("provider");
const modelInput = $<HTMLInputElement>("model");
const baseUrlInput = $<HTMLInputElement>("baseurl");
const baseUrlField = $("baseurl-field");
const apiKeyInput = $<HTMLInputElement>("apikey");
const aiConfig = $("ai-config");
const saveBtn = $<HTMLButtonElement>("save-btn");
const clearBtn = $<HTMLButtonElement>("clear-btn");
const status = $("status");

/** Sensible default model per provider; the user can override any of these. */
const DEFAULT_MODEL_BY_PROVIDER: Record<ModelProvider, string> = {
  openai: "gpt-4o-mini",
  anthropic: "claude-sonnet-4-5",
  gemini: "gemini-3.5-flash",
  custom: "",
};

const KNOWN_DEFAULT_MODELS = new Set(
  Object.values(DEFAULT_MODEL_BY_PROVIDER).filter(Boolean)
);

function defaultModelFor(provider: ModelProvider): string {
  return DEFAULT_MODEL_BY_PROVIDER[provider] ?? "";
}

function updateEnabledState(): void {
  const on = escalationToggle.checked;
  aiConfig.classList.toggle("config-hidden", !on);
  const isCustom = providerSelect.value === "custom" || providerSelect.value === "gemini";
  baseUrlField.style.display = isCustom ? "flex" : "none";
}

/**
 * Prefills the default model when the provider changes, but only when the field
 * is empty or still holds another provider's default (so custom entries survive).
 */
function onProviderChange(): void {
  const provider = providerSelect.value as ModelProvider;
  const current = modelInput.value.trim();
  if (!current || KNOWN_DEFAULT_MODELS.has(current)) {
    modelInput.value = defaultModelFor(provider);
  }
  modelInput.placeholder = defaultModelFor(provider) || "model name";
  updateEnabledState();
}

function showStatus(text: string, ok = true): void {
  status.textContent = text;
  status.style.color = ok ? "var(--ok)" : "var(--danger)";
  status.hidden = false;
  window.setTimeout(() => {
    status.hidden = true;
  }, 2500);
}

async function load(): Promise<void> {
  const { settings } = await send<SettingsResponse>({ type: "GET_SETTINGS" });
  escalationToggle.checked = settings.escalationEnabled;
  providerSelect.value = settings.provider;
  modelInput.value = settings.model;
  modelInput.placeholder = defaultModelFor(settings.provider) || "model name";
  baseUrlInput.value = settings.baseUrl ?? "";
  apiKeyInput.value = settings.apiKey;
  updateEnabledState();
}

escalationToggle.addEventListener("change", updateEnabledState);
providerSelect.addEventListener("change", onProviderChange);

saveBtn.addEventListener("click", async () => {
  const provider = providerSelect.value as ModelProvider;
  const settings: AiSettings = {
    escalationEnabled: escalationToggle.checked,
    provider,
    model: modelInput.value.trim() || defaultModelFor(provider),
    apiKey: apiKeyInput.value.trim(),
    baseUrl: baseUrlInput.value.trim(),
  };
  await send<AckResponse>({ type: "SAVE_SETTINGS", settings });
  if (settings.escalationEnabled && !settings.apiKey) {
    showStatus("Saved, but AI escalation needs an API key to work.", false);
  } else {
    showStatus("Settings saved.");
  }
});

clearBtn.addEventListener("click", async () => {
  await send<AckResponse>({ type: "CLEAR_ALL" });
  await load();
  showStatus("All data and keys cleared.");
});

void load();
