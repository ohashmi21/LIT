import { describe, expect, it } from "vitest";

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
} from "../../src/core/session";
import { DEFAULT_SESSION_STATE, type FocusVerdict } from "../../src/core/types";

const allowVerdict: FocusVerdict = {
  verdict: "allow",
  confidence: 1,
  reason: "Allowed.",
  suggestedAction: "continue",
  source: "rule",
};

describe("session state helpers", () => {
  it("starts and stops ephemeral focus sessions", () => {
    const started = startSession("learn SQL joins", 25, 1_000);

    expect(started.session?.intent).toBe("learn SQL joins");
    expect(isSessionActive(started, 2_000)).toBe(true);
    expect(timeRemainingMs(started, 2_000)).toBe(25 * 60_000 - 1_000);

    const stopped = stopSession();
    expect(stopped).toEqual(DEFAULT_SESSION_STATE);
  });

  it("records verdicts by normalized URL without caching uncertain decisions", () => {
    const state = recordVerdict(
      DEFAULT_SESSION_STATE,
      "https://example.com/page?utm_source=newsletter#heading",
      allowVerdict,
      1_000
    );

    expect(getCachedVerdict(state, "https://example.com/page")).toMatchObject({
      verdict: "allow",
    });

    const next = recordVerdict(
      state,
      "https://example.com/uncertain",
      { ...allowVerdict, verdict: "uncertain" },
      2_000
    );

    expect(getCachedVerdict(next, "https://example.com/uncertain")).toBeUndefined();
  });

  it("learns a primary term into the active session (idempotent)", () => {
    const started = startSession("learn pytorch", 25, 1_000);

    const learned = addPrimaryTerm(started, "python");
    expect(learned.session?.primaryTerms).toContain("python");

    // Case-insensitive no-op when the term is already known.
    const again = addPrimaryTerm(learned, "Python");
    expect(again.session?.primaryTerms.filter((t) => t.toLowerCase() === "python")).toHaveLength(1);
  });

  it("tracks distinct goal-adjacent pages and resets the drift streak", () => {
    const started = startSession("study kafka", 25, 1_000);

    let state = recordAdjacentPage(started, "https://aws.amazon.com/sqs/");
    state = recordAdjacentPage(state, "https://aws.amazon.com/sns/");
    // Revisiting the same normalized URL does not double-count.
    state = recordAdjacentPage(state, "https://aws.amazon.com/sqs/#pricing");
    expect(adjacentPageCount(state)).toBe(2);

    const reset = resetAdjacentPages(state);
    expect(adjacentPageCount(reset)).toBe(0);
  });

  it("does not track adjacent pages without an active session", () => {
    const state = recordAdjacentPage(DEFAULT_SESSION_STATE, "https://example.com");
    expect(adjacentPageCount(state)).toBe(0);
  });

  it("edits the goal while preserving the timer and clearing prior state", () => {
    const started = startSession("study kafka", 25, 1_000);
    const withVerdict = recordVerdict(started, "https://example.com/x", allowVerdict, 1_500);
    const drifting = recordAdjacentPage(withVerdict, "https://aws.amazon.com/sqs/");

    const edited = updateSessionGoal(drifting, "study amazon sqs", {
      primaryTerms: ["sqs"],
      adjacentTerms: [],
      allowedDomains: [],
      riskyDomains: [],
      negativeTerms: [],
    });

    expect(edited.session?.intent).toBe("study amazon sqs");
    expect(edited.session?.primaryTerms).toContain("sqs");
    // Timer (endsAt/startedAt) is untouched.
    expect(edited.session?.endsAt).toBe(started.session?.endsAt);
    // Prior verdicts and drift streak are cleared for the new goal.
    expect(Object.keys(edited.verdictCache)).toHaveLength(0);
    expect(adjacentPageCount(edited)).toBe(0);
  });

  it("tracks the last productive tab separately from verdict cache", () => {
    const state = setLastFocusedTab(DEFAULT_SESSION_STATE, {
      tabId: 123,
      url: "https://docs.example.com/sql",
      title: "SQL docs",
      at: 1_000,
    });

    expect(state.lastFocusedTab?.tabId).toBe(123);
    expect(state.lastFocusedTab?.url).toBe("https://docs.example.com/sql");
  });
});
