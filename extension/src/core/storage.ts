// Thin wrappers around chrome.storage. Session state lives in
// chrome.storage.session so it survives service-worker restarts but is cleared
// when the browser closes (ephemeral by design). AI settings live in
// chrome.storage.local so an optional API key persists across restarts. We
// never use chrome.storage.sync, to avoid syncing keys or browsing signals.

import { normalizeUrl } from "./url";
import {
  DEFAULT_AI_SETTINGS,
  DEFAULT_SESSION_STATE,
  type AiSettings,
  type PageContext,
  type SessionState,
} from "./types";

const STATE_KEY = "focusState";
const SETTINGS_KEY = "aiSettings";
const BLOCKED_CONTEXTS_KEY = "blockedContexts";
const WHITELIST_KEY = "adjacentWhitelist";

/** Max number of blocked-page contexts retained for appeals. */
const MAX_BLOCKED_CONTEXTS = 10;

/** Max number of user-taught adjacent terms kept in the persistent whitelist. */
const MAX_WHITELIST_TERMS = 100;

export async function loadState(): Promise<SessionState> {
  const result = await chrome.storage.session.get(STATE_KEY);
  const stored = result[STATE_KEY] as Partial<SessionState> | undefined;
  return { ...DEFAULT_SESSION_STATE, ...(stored ?? {}) };
}

export async function saveState(state: SessionState): Promise<void> {
  await chrome.storage.session.set({ [STATE_KEY]: state });
}

export async function loadSettings(): Promise<AiSettings> {
  const result = await chrome.storage.local.get(SETTINGS_KEY);
  const stored = result[SETTINGS_KEY] as Partial<AiSettings> | undefined;
  return { ...DEFAULT_AI_SETTINGS, ...(stored ?? {}) };
}

export async function saveSettings(settings: AiSettings): Promise<void> {
  await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
}

/**
 * Persists the extracted context of a blocked page so an appeal can be
 * re-evaluated after the tab has navigated to the block page. Bounded and
 * ephemeral (session storage), keyed by normalized URL.
 */
export async function saveBlockedContext(ctx: PageContext): Promise<void> {
  const result = await chrome.storage.session.get(BLOCKED_CONTEXTS_KEY);
  const map = (result[BLOCKED_CONTEXTS_KEY] as Record<string, PageContext>) ?? {};
  map[normalizeUrl(ctx.url)] = ctx;

  const keys = Object.keys(map);
  if (keys.length > MAX_BLOCKED_CONTEXTS) {
    for (const key of keys.slice(0, keys.length - MAX_BLOCKED_CONTEXTS)) {
      delete map[key];
    }
  }
  await chrome.storage.session.set({ [BLOCKED_CONTEXTS_KEY]: map });
}

export async function loadBlockedContext(
  url: string
): Promise<PageContext | undefined> {
  const result = await chrome.storage.session.get(BLOCKED_CONTEXTS_KEY);
  const map = (result[BLOCKED_CONTEXTS_KEY] as Record<string, PageContext>) ?? {};
  return map[normalizeUrl(url)];
}

/**
 * User-level, persistent whitelist of adjacent terms taught via the "This is
 * related" feedback loop. Stored in chrome.storage.local so preferences survive
 * across sessions. Never contains URLs or browsing history.
 */
export async function loadWhitelist(): Promise<string[]> {
  const result = await chrome.storage.local.get(WHITELIST_KEY);
  const stored = result[WHITELIST_KEY];
  return Array.isArray(stored) ? stored.filter((t): t is string => typeof t === "string") : [];
}

export async function addToWhitelist(term: string): Promise<void> {
  const clean = term.trim();
  if (!clean) return;
  const list = await loadWhitelist();
  if (list.some((t) => t.toLowerCase() === clean.toLowerCase())) return;
  list.push(clean);
  while (list.length > MAX_WHITELIST_TERMS) list.shift();
  await chrome.storage.local.set({ [WHITELIST_KEY]: list });
}

/** Removes all persisted state and settings, including any stored API key. */
export async function clearAll(): Promise<void> {
  await chrome.storage.session.remove(STATE_KEY);
  await chrome.storage.session.remove(BLOCKED_CONTEXTS_KEY);
  await chrome.storage.local.remove(SETTINGS_KEY);
  await chrome.storage.local.remove(WHITELIST_KEY);
}
