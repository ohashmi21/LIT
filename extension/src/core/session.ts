// Pure state-transformation helpers for the focus session. These functions do
// not touch chrome APIs so they can be unit-tested directly. The service
// worker composes them with the storage wrappers.

import { normalizeUrl } from "./url";
import {
  DEFAULT_SESSION_STATE,
  MAX_ADJACENT_PAGES,
  MAX_VERDICT_CACHE,
  type FocusVerdict,
  type GoalExpansion,
  type LastFocusedTab,
  type SessionMode,
  type SessionState,
  type VerdictRecord,
} from "./types";

export function startSession(
  intent: string,
  durationMinutes: number,
  now: number,
  expansion?: GoalExpansion,
  mode: SessionMode = "hard"
): SessionState {
  const durationMs = Math.max(1, durationMinutes) * 60_000;
  return {
    ...DEFAULT_SESSION_STATE,
    session: {
      intent: intent.trim(),
      startedAt: now,
      endsAt: now + durationMs,
      active: true,
      mode,
      primaryTerms: expansion?.primaryTerms ?? [],
      adjacentTerms: expansion?.adjacentTerms ?? [],
      allowedDomains: expansion?.allowedDomains ?? [],
      riskyDomains: expansion?.riskyDomains ?? [],
      negativeTerms: expansion?.negativeTerms ?? [],
    },
  };
}

/**
 * Promotes a user-confirmed concept to the active session's primary terms (from
 * an accepted appeal). Primary strength means pages about that concept are
 * allowed for the rest of the session. Idempotent and case-insensitive.
 */
export function addPrimaryTerm(state: SessionState, term: string): SessionState {
  const session = state.session;
  const clean = term.trim();
  if (!session || !clean) return state;

  const lower = clean.toLowerCase();
  const known =
    session.primaryTerms.some((t) => t.toLowerCase() === lower) ||
    session.adjacentTerms.some((t) => t.toLowerCase() === lower);
  if (known) return state;

  return {
    ...state,
    session: { ...session, primaryTerms: [...session.primaryTerms, clean] },
  };
}

/**
 * Replaces the active session's goal (and its expanded vocabulary) mid-session
 * while preserving the running timer. Clears the verdict cache and adjacent-page
 * streak because prior decisions were made against the old goal. No-op when
 * there is no active session.
 */
export function updateSessionGoal(
  state: SessionState,
  intent: string,
  expansion?: GoalExpansion
): SessionState {
  const session = state.session;
  const clean = intent.trim();
  if (!session || !clean) return state;

  return {
    ...state,
    session: {
      ...session,
      intent: clean,
      primaryTerms: expansion?.primaryTerms ?? [],
      adjacentTerms: expansion?.adjacentTerms ?? [],
      allowedDomains: expansion?.allowedDomains ?? [],
      riskyDomains: expansion?.riskyDomains ?? [],
      negativeTerms: expansion?.negativeTerms ?? [],
    },
    verdictCache: {},
    adjacentPages: [],
  };
}

export function stopSession(): SessionState {
  return { ...DEFAULT_SESSION_STATE, session: null };
}

/** True when a session exists, is active, and has not yet elapsed. */
export function isSessionActive(state: SessionState, now: number): boolean {
  const s = state.session;
  return Boolean(s && s.active && s.endsAt > now);
}

export function timeRemainingMs(state: SessionState, now: number): number | null {
  const s = state.session;
  if (!s || !s.active) return null;
  return Math.max(0, s.endsAt - now);
}

/**
 * Records a verdict in the bounded cache. Only allow/tangential/block verdicts
 * are cached; "uncertain" is intentionally not cached so it can be re-resolved.
 * Evicts the oldest entries when exceeding MAX_VERDICT_CACHE.
 */
export function recordVerdict(
  state: SessionState,
  url: string,
  verdict: FocusVerdict,
  now: number
): SessionState {
  if (verdict.verdict === "uncertain") return state;

  const key = normalizeUrl(url);
  const record: VerdictRecord = {
    url: key,
    verdict: verdict.verdict,
    source: verdict.source,
    reason: verdict.reason,
    at: now,
  };

  const nextCache: Record<string, VerdictRecord> = {
    ...state.verdictCache,
    [key]: record,
  };

  const keys = Object.keys(nextCache);
  if (keys.length > MAX_VERDICT_CACHE) {
    const sorted = keys
      .map((k) => [k, nextCache[k].at] as const)
      .sort((a, b) => a[1] - b[1]);
    const toRemove = sorted.slice(0, keys.length - MAX_VERDICT_CACHE);
    for (const [k] of toRemove) delete nextCache[k];
  }

  return { ...state, verdictCache: nextCache };
}

export function getCachedVerdict(
  state: SessionState,
  url: string
): VerdictRecord | undefined {
  return state.verdictCache[normalizeUrl(url)];
}

/** Updates the last productive tab. Call only for on-task (allow) verdicts. */
export function setLastFocusedTab(
  state: SessionState,
  tab: LastFocusedTab
): SessionState {
  return { ...state, lastFocusedTab: tab };
}

/**
 * Records a distinct goal-adjacent page in the drift streak. Repeated visits to
 * the same normalized URL count once, so the streak reflects how many *different*
 * neighboring-but-off-goal pages the user has drifted onto. Bounded so ephemeral
 * state stays small.
 */
export function recordAdjacentPage(state: SessionState, url: string): SessionState {
  if (!state.session) return state;
  const key = normalizeUrl(url);
  const current = state.adjacentPages ?? [];
  if (current.includes(key)) return state;

  const next = [...current, key];
  while (next.length > MAX_ADJACENT_PAGES) next.shift();
  return { ...state, adjacentPages: next };
}

/** How many distinct goal-adjacent pages have been visited since the last reset. */
export function adjacentPageCount(state: SessionState): number {
  return (state.adjacentPages ?? []).length;
}

/** Clears the goal-adjacent drift streak (an on-task page or acknowledgement). */
export function resetAdjacentPages(state: SessionState): SessionState {
  if ((state.adjacentPages ?? []).length === 0) return state;
  return { ...state, adjacentPages: [] };
}
