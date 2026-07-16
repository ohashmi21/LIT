// Service worker: the orchestration hub. Tracks tabs and navigation, runs the
// focus engine, blocks distractions by redirecting to the block page, tracks
// the last productive tab, and handles appeals and session lifecycle.
//
// State is kept in chrome.storage.session so it survives worker restarts but is
// ephemeral. No browsing history is persisted beyond the active session.

import { callModel } from "../ai/modelAdapter";
import type {
  AckResponse,
  AppealResponse,
  PageContextResponse,
  RuntimeMessage,
  SettingsResponse,
  StateResponse,
} from "../core/messages";
import {
  addPrimaryTerm,
  adjacentPageCount,
  getCachedVerdict,
  isSessionActive,
  recordAdjacentPage,
  recordVerdict,
  resetAdjacentPages,
  setLastFocusedTab,
  startSession,
  stopSession,
  timeRemainingMs,
  updateSessionGoal,
} from "../core/session";
import {
  addToWhitelist,
  clearAll,
  loadBlockedContext,
  loadSettings,
  loadState,
  loadWhitelist,
  saveBlockedContext,
  saveSettings,
  saveState,
} from "../core/storage";
import {
  ADJACENT_STREAK_LIMIT,
  type FocusVerdict,
  type LastFocusedTab,
  type PageContext,
  type SessionState,
  type SuggestedAction,
  type Verdict,
} from "../core/types";
import { isSystemUrl } from "../core/url";
import { evaluateFocus, isAllowed } from "../focus/focusEvaluator";
import { expandGoal, extractLearnedTerms } from "../focus/goalExpansion";
import { evaluateRules } from "../focus/localRules";

const BLOCK_PAGE = chrome.runtime.getURL("ui/blockPage/block.html");

function isOwnBlockPage(url: string): boolean {
  return url.startsWith(BLOCK_PAGE);
}

function suggestedActionFor(verdict: Verdict): SuggestedAction {
  if (verdict === "block") return "return_to_last_focused_tab";
  if (verdict === "uncertain") return "ask_user";
  return "continue";
}

function buildBlockUrl(ctx: PageContext, verdict: FocusVerdict, intent: string): string {
  const params = new URLSearchParams({
    url: ctx.url,
    title: ctx.title,
    reason: verdict.reason,
    verdict: verdict.verdict,
    source: verdict.source,
    intent,
    mode: "block",
    soft: verdict.verdict === "uncertain" ? "1" : "0",
  });
  return `${BLOCK_PAGE}?${params.toString()}`;
}

/** Interstitial shown after the user drifts across several goal-adjacent pages. */
function buildRabbitHoleUrl(
  ctx: PageContext,
  verdict: FocusVerdict,
  intent: string,
  count: number
): string {
  const params = new URLSearchParams({
    url: ctx.url,
    title: ctx.title,
    intent,
    mode: "rabbithole",
    count: String(count),
    reason: `You've opened ${count} pages that are related to "${intent}" but not quite it.`,
    verdict: "tangential",
    source: verdict.source,
    soft: "1",
  });
  return `${BLOCK_PAGE}?${params.toString()}`;
}

async function redirectToBlock(
  tabId: number,
  ctx: PageContext,
  verdict: FocusVerdict,
  intent: string
): Promise<void> {
  await saveBlockedContext(ctx);
  try {
    await chrome.tabs.update(tabId, { url: buildBlockUrl(ctx, verdict, intent) });
  } catch {
    // Tab may have closed; ignore.
  }
}

async function redirectToRabbitHole(
  tabId: number,
  ctx: PageContext,
  verdict: FocusVerdict,
  intent: string,
  count: number
): Promise<void> {
  await saveBlockedContext(ctx);
  try {
    await chrome.tabs.update(tabId, {
      url: buildRabbitHoleUrl(ctx, verdict, intent, count),
    });
  } catch {
    // Tab may have closed; ignore.
  }
}

async function markProductive(
  state: SessionState,
  tabId: number,
  ctx: PageContext,
  verdict: FocusVerdict,
  now: number
): Promise<SessionState> {
  const tab: LastFocusedTab = {
    tabId,
    url: ctx.url,
    title: ctx.title,
    at: now,
  };
  let next = setLastFocusedTab(state, tab);
  next = recordVerdict(next, ctx.url, verdict, now);
  await saveState(next);
  return next;
}

/**
 * Applies a verdict:
 * - allow (ON TASK): keep the user here, mark it the last productive tab, and
 *   reset the goal-adjacent drift streak.
 * - tangential (GOAL ADJACENT): let the user stay, but track the drift. It does
 *   NOT become the "last on-task tab". Once enough distinct adjacent pages pile
 *   up, surface the "rabbit hole?" nudge instead of silently allowing.
 * - block / uncertain (NOT ON TASK / unsure): redirect to the block page.
 */
async function applyVerdict(
  state: SessionState,
  tabId: number,
  ctx: PageContext,
  verdict: FocusVerdict,
  now: number
): Promise<void> {
  const intent = state.session?.intent ?? "";

  if (verdict.verdict === "allow") {
    await markProductive(resetAdjacentPages(state), tabId, ctx, verdict, now);
    return;
  }

  if (verdict.verdict === "tangential") {
    let next = recordVerdict(state, ctx.url, verdict, now);
    next = recordAdjacentPage(next, ctx.url);
    await saveState(next);
    if (adjacentPageCount(next) >= ADJACENT_STREAK_LIMIT) {
      await redirectToRabbitHole(tabId, ctx, verdict, intent, adjacentPageCount(next));
    }
    return;
  }

  const recorded = recordVerdict(state, ctx.url, verdict, now);
  await saveState(recorded);
  await redirectToBlock(tabId, ctx, verdict, intent);
}

/** Full evaluation using extracted page context (from the content script). */
async function handlePageContext(ctx: PageContext, tabId: number): Promise<void> {
  if (isSystemUrl(ctx.url) || isOwnBlockPage(ctx.url)) return;
  const state = await loadState();
  const now = Date.now();
  if (!isSessionActive(state, now) || !state.session) return;

  const cached = getCachedVerdict(state, ctx.url);
  if (cached) {
    const verdict: FocusVerdict = {
      verdict: cached.verdict,
      confidence: 0.99,
      reason: cached.reason,
      suggestedAction: suggestedActionFor(cached.verdict),
      source: cached.source,
    };
    await applyVerdict(state, tabId, ctx, verdict, now);
    return;
  }

  const settings = await loadSettings();
  const verdict = await evaluateFocus({
    intent: state.session.intent,
    session: state.session,
    ctx,
    settings,
    timeRemainingMs: timeRemainingMs(state, now),
    modelCaller: callModel,
  });
  await applyVerdict(state, tabId, ctx, verdict, now);
}

/**
 * Fast URL-level pre-check on navigation/activation. Uses cache and rules only
 * (no page content) so obvious distractions are blocked before they render.
 */
async function precheckTab(tabId: number, url: string, title: string): Promise<void> {
  if (!url || isSystemUrl(url) || isOwnBlockPage(url)) return;
  const state = await loadState();
  const now = Date.now();
  if (!isSessionActive(state, now) || !state.session) return;

  const ctx: PageContext = { url, title, headings: [], summary: "" };

  const cached = getCachedVerdict(state, url);
  if (cached) {
    const verdict: FocusVerdict = {
      verdict: cached.verdict,
      confidence: 0.99,
      reason: cached.reason,
      suggestedAction: suggestedActionFor(cached.verdict),
      source: cached.source,
    };
    await applyVerdict(state, tabId, ctx, verdict, now);
    return;
  }

  const rule = evaluateRules({ intent: state.session.intent, url, title });
  if (!rule) return; // Inconclusive: wait for content-based evaluation.

  // Rules only ever produce allow or block, so applyVerdict handles both without
  // touching the drift streak's tangential path.
  await applyVerdict(state, tabId, ctx, rule, now);
}

async function handleAppeal(
  tabId: number | undefined,
  url: string,
  reason: string
): Promise<AppealResponse> {
  let state = await loadState();
  const now = Date.now();
  const settings = await loadSettings();

  const ctx: PageContext =
    (await loadBlockedContext(url)) ?? { url, title: "", headings: [], summary: "" };

  const verdict = await evaluateFocus({
    intent: state.session?.intent ?? "",
    session: state.session,
    ctx,
    settings,
    timeRemainingMs: timeRemainingMs(state, now),
    appealReason: reason,
    modelCaller: callModel,
  });

  const granted = isAllowed(verdict.verdict);
  if (granted) {
    // Feedback loop: only when the appeal is accepted, learn the *new* concept(s)
    // the user connected to their goal (e.g. "python" for a pytorch goal) as
    // primary terms, so related pages are allowed for the rest of the session.
    // Persist them to the user-level whitelist for future sessions too.
    if (state.session) {
      const known = [
        state.session.intent,
        ...state.session.primaryTerms,
        ...state.session.adjacentTerms,
      ];
      for (const term of extractLearnedTerms(reason, known)) {
        state = addPrimaryTerm(state, term);
        await addToWhitelist(term);
      }
    }
    const recorded = recordVerdict(state, url, verdict, now);
    await saveState(recorded);
    if (tabId != null) {
      try {
        await chrome.tabs.update(tabId, { url });
      } catch {
        // ignore
      }
    }
  }
  return { verdict, granted };
}

/**
 * User override for a soft (uncertain) interstitial. Records an allow verdict
 * for the session so re-navigation is not blocked in a loop, then navigates the
 * tab back to the page.
 */
async function handleForceAllow(
  senderTabId: number | undefined,
  url: string
): Promise<AckResponse> {
  const state = await loadState();
  const now = Date.now();
  const verdict: FocusVerdict = {
    verdict: "allow",
    confidence: 1,
    reason: "You chose to continue.",
    suggestedAction: "continue",
    source: "rule",
  };
  // Acknowledging a soft/rabbit-hole interstitial clears the drift streak so the
  // user gets a fresh budget of adjacent pages before being nudged again.
  const recorded = recordVerdict(resetAdjacentPages(state), url, verdict, now);
  await saveState(recorded);
  if (senderTabId != null && !isSystemUrl(url)) {
    try {
      await chrome.tabs.update(senderTabId, { url });
      return { ok: true };
    } catch {
      return { ok: false, error: "Could not navigate." };
    }
  }
  return { ok: false, error: "No tab to navigate." };
}

/**
 * Redefines the active session's goal from the rabbit-hole interstitial (the
 * user decided the tangent is actually what they want to work on). Re-expands
 * the goal, keeps the running timer, clears stale verdicts and the drift streak,
 * then navigates back so the page is re-evaluated against the new goal.
 */
async function handleEditGoal(
  senderTabId: number | undefined,
  intent: string,
  url: string
): Promise<AckResponse> {
  const clean = intent.trim();
  if (!clean) return { ok: false, error: "Please enter a goal." };

  let state = await loadState();
  if (!state.session) return { ok: false, error: "No active session." };

  const expansion = await expandGoal(clean);
  const whitelist = await loadWhitelist();
  const merged = {
    ...expansion,
    adjacentTerms: [...expansion.adjacentTerms, ...whitelist],
  };
  state = updateSessionGoal(state, clean, merged);
  await saveState(state);

  if (senderTabId != null && url && !isSystemUrl(url)) {
    try {
      await chrome.tabs.update(senderTabId, { url });
      return { ok: true };
    } catch {
      return { ok: false, error: "Could not navigate." };
    }
  }
  return { ok: true };
}

async function handleReturnToLastTab(senderTabId: number | undefined): Promise<AckResponse> {
  const state = await loadState();
  const last = state.lastFocusedTab;
  if (last) {
    try {
      const tab = await chrome.tabs.get(last.tabId);
      const update: chrome.tabs.UpdateProperties = { active: true };
      if (senderTabId === last.tabId && tab.url !== last.url) {
        update.url = last.url;
      }
      await chrome.tabs.update(last.tabId, update);
      if (tab.windowId != null) {
        await chrome.windows.update(tab.windowId, { focused: true });
      }
      if (senderTabId != null && senderTabId !== last.tabId) {
        await chrome.tabs.remove(senderTabId);
      }
      return { ok: true };
    } catch {
      // Last tab no longer exists; fall through to navigate current tab.
      if (last.url && senderTabId != null && !isSystemUrl(last.url)) {
        try {
          await chrome.tabs.update(senderTabId, { url: last.url });
          return { ok: true };
        } catch {
          /* ignore */
        }
      }
    }
  }
  return { ok: false, error: "No productive tab to return to." };
}

async function evaluateActiveTab(): Promise<void> {
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (tab?.id != null && tab.url) {
      await precheckTab(tab.id, tab.url, tab.title ?? "");
      const response = (await chrome.tabs.sendMessage(
        tab.id,
        { type: "EXTRACT_PAGE_CONTEXT" } satisfies RuntimeMessage
      )) as PageContextResponse | undefined;
      if (response?.context) {
        await handlePageContext(response.context, tab.id);
      }
    }
  } catch {
    // The active page may not have a content script, or Chrome may still be
    // injecting it. URL-level precheck above is the best available fallback.
  }
}

// ---------------------------------------------------------------------------
// Event wiring
// ---------------------------------------------------------------------------

chrome.webNavigation.onCommitted.addListener((details) => {
  if (details.frameId !== 0) return; // main frame only
  void precheckTab(details.tabId, details.url, "");
});

chrome.tabs.onActivated.addListener((info) => {
  void (async () => {
    try {
      const tab = await chrome.tabs.get(info.tabId);
      if (tab.url) await precheckTab(info.tabId, tab.url, tab.title ?? "");
    } catch {
      // ignore
    }
  })();
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === "complete" && tab.url) {
    void precheckTab(tabId, tab.url, tab.title ?? "");
  }
});

chrome.runtime.onMessage.addListener((message: RuntimeMessage, sender, sendResponse) => {
  const senderTabId = sender.tab?.id;

  void (async () => {
    switch (message.type) {
      case "PAGE_CONTEXT": {
        if (senderTabId != null) await handlePageContext(message.context, senderTabId);
        sendResponse({ ok: true } satisfies AckResponse);
        break;
      }
      case "START_SESSION": {
        // Expand the goal into a controlled semantic whitelist and fold in any
        // terms the user has previously taught, then store them on the session.
        const expansion = await expandGoal(message.intent);
        const whitelist = await loadWhitelist();
        const merged = {
          ...expansion,
          adjacentTerms: [...expansion.adjacentTerms, ...whitelist],
        };
        const next = startSession(
          message.intent,
          message.durationMinutes,
          Date.now(),
          merged
        );
        await saveState(next);
        await evaluateActiveTab();
        sendResponse({ ok: true } satisfies AckResponse);
        break;
      }
      case "STOP_SESSION": {
        await saveState(stopSession());
        sendResponse({ ok: true } satisfies AckResponse);
        break;
      }
      case "GET_STATE": {
        const state = await loadState();
        const now = Date.now();
        sendResponse({
          state,
          timeRemainingMs: timeRemainingMs(state, now),
        } satisfies StateResponse);
        break;
      }
      case "GET_SETTINGS": {
        const settings = await loadSettings();
        sendResponse({ settings } satisfies SettingsResponse);
        break;
      }
      case "SAVE_SETTINGS": {
        await saveSettings(message.settings);
        sendResponse({ ok: true } satisfies AckResponse);
        break;
      }
      case "CLEAR_ALL": {
        await clearAll();
        sendResponse({ ok: true } satisfies AckResponse);
        break;
      }
      case "RETURN_TO_LAST_TAB": {
        sendResponse(await handleReturnToLastTab(senderTabId));
        break;
      }
      case "FORCE_ALLOW": {
        sendResponse(await handleForceAllow(senderTabId, message.url));
        break;
      }
      case "EDIT_GOAL": {
        sendResponse(await handleEditGoal(senderTabId, message.intent, message.url));
        break;
      }
      case "APPEAL": {
        sendResponse(await handleAppeal(senderTabId, message.url, message.reason));
        break;
      }
      default: {
        sendResponse({ ok: false, error: "Unknown message" } satisfies AckResponse);
      }
    }
  })();

  return true; // keep the message channel open for async sendResponse
});

// Clean up expired sessions periodically so blocking stops when time is up.
chrome.alarms.create("focus-tick", { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== "focus-tick") return;
  void (async () => {
    const state = await loadState();
    const now = Date.now();
    if (state.session && !isSessionActive(state, now)) {
      await saveState(stopSession());
    }
  })();
});
