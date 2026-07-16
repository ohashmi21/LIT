// The focus engine. Combines local rules, the on-device classifier, confidence
// thresholds, and optional remote escalation into a single verdict. The remote
// caller is injectable so the pipeline can be unit-tested without network.

import { callModel, isEscalationConfigured, shouldEscalate } from "../ai/modelAdapter";
import { keywords } from "../core/text";
import { getHostname } from "../core/url";
import type {
  AiSettings,
  FocusSession,
  FocusVerdict,
  PageContext,
  Verdict,
} from "../core/types";
import { classifyLocally } from "./localClassifier";
import { evaluateRules } from "./localRules";
import {
  classifyWithTerms,
  isSensitiveDomain,
  scorePageRelevance,
} from "./semanticRelevance";

export type ModelCaller = (
  settings: AiSettings,
  intent: string,
  ctx: PageContext,
  timeRemainingMs: number | null,
  appealReason?: string,
  session?: FocusSession
) => Promise<FocusVerdict | null>;

export interface EvaluateParams {
  intent: string;
  ctx: PageContext;
  settings: AiSettings;
  timeRemainingMs: number | null;
  /**
   * The active session, including its semantic whitelist. When present with
   * expansion terms, the term-based scorer is used instead of the generic
   * keyword classifier.
   */
  session?: FocusSession | null;
  /** When present, this is an appeal and rules are bypassed. */
  appealReason?: string;
  /** Injectable for tests; defaults to the real network caller. */
  modelCaller?: ModelCaller;
}

function hasExpansion(session: FocusSession | null | undefined): session is FocusSession {
  return Boolean(
    session &&
      ((session.primaryTerms && session.primaryTerms.length > 0) ||
        (session.adjacentTerms && session.adjacentTerms.length > 0))
  );
}

/** Verdicts that permit the user to stay on the page. */
export function isAllowed(verdict: Verdict): boolean {
  return verdict === "allow" || verdict === "tangential";
}

export async function evaluateFocus(params: EvaluateParams): Promise<FocusVerdict> {
  const { intent, ctx, settings, timeRemainingMs, appealReason, session } = params;
  const caller = params.modelCaller ?? callModel;
  const isAppeal = Boolean(appealReason && appealReason.trim());

  // 1. Deterministic rules resolve obvious cases instantly. Skipped on appeal
  //    so the user's stated reason gets genuine reconsideration.
  if (!isAppeal) {
    const ruleVerdict = evaluateRules({
      intent,
      url: ctx.url,
      title: ctx.title,
      searchQuery: ctx.searchQuery,
    });
    if (ruleVerdict && !shouldEscalate(ruleVerdict)) return ruleVerdict;
  }

  // 2. Local classification. Prefer the semantic-whitelist scorer when the
  //    session carries expansion terms; otherwise fall back to the generic
  //    keyword classifier. The page is scored on its own merits — the appeal
  //    reason is NOT folded into the score (that would be an unguarded bypass);
  //    appeals are handled explicitly in step 4 via the shared-token guard.
  let localVerdict: FocusVerdict;
  let scoringSession: FocusSession | null = null;
  if (hasExpansion(session)) {
    scoringSession = session;
    localVerdict = classifyWithTerms(session, ctx);
  } else {
    const effectiveIntent = isAppeal ? `${intent} ${appealReason}` : intent;
    localVerdict = classifyLocally(effectiveIntent, ctx);
  }

  // 3. Escalate only for ambiguous/low-confidence cases or appeals, and only
  //    when the user configured a provider and key. Sensitive/private pages are
  //    never sent to a model.
  const sensitive = isSensitiveDomain(getHostname(ctx.url));
  const wantEscalation = (isAppeal || shouldEscalate(localVerdict)) && !sensitive;
  if (wantEscalation && isEscalationConfigured(settings)) {
    const remote = await caller(
      settings,
      intent,
      ctx,
      timeRemainingMs,
      appealReason,
      session ?? undefined
    );
    if (remote) return remote;
  }

  // 4. Appeal fallback. An appeal is a deliberate human override, so when AI is
  //    unavailable we honor it locally instead of silently denying it — but only
  //    when the reason shares a token with the goal (or an already-learned
  //    primary concept). That single guard keeps appeals meaningful without
  //    becoming a blanket bypass: the user must connect the page to the goal.
  //    Pages with explicit distraction signals (negative terms) or sensitive
  //    pages are still refused.
  if (isAppeal && !isAllowed(localVerdict.verdict) && !sensitive) {
    const anchor = new Set<string>(keywords(intent));
    if (session) {
      for (const term of session.primaryTerms ?? []) {
        for (const token of keywords(term)) anchor.add(token);
      }
    }
    const sharesGoalToken = [...keywords(appealReason ?? "")].some((t) =>
      anchor.has(t)
    );
    const negativeMatches = scoringSession
      ? scorePageRelevance(scoringSession, ctx).matchedNegativeTerms
      : [];
    if (sharesGoalToken && negativeMatches.length === 0) {
      return {
        verdict: "tangential",
        confidence: 0.55,
        reason: "Appeal accepted: it connects to your goal.",
        suggestedAction: "continue",
        source: "local_classifier",
      };
    }
  }

  // 5. No remote answer available. Never hard-block on pure uncertainty: fall
  //    back to a soft "ask the user" interstitial.
  if (localVerdict.verdict === "uncertain") {
    return { ...localVerdict, suggestedAction: "ask_user" };
  }

  return localVerdict;
}
