// Hybrid, term-based relevance scorer for the semantic whitelist. Given the
// active session's controlled vocabulary and a page's bounded context, it
// produces a numeric score, a four-band label, and (via toVerdict) the internal
// FocusVerdict the rest of the pipeline already understands.
//
// Design notes:
// - Adjacent terms *raise* relevance but never guarantee an allow: an adjacent
//   match alone (+1.5) lands in "risky_tangent"/"useful_tangent", not "aligned".
// - Negative terms can pull a page with a topic keyword back down to a
//   distraction (e.g. "Kafka meme compilation").
// - Sensitive domains are never deeply inspected: only domain/title/search are
//   considered, and the caller must not send their body to any model.
//
// This module is pure and chrome-free so it is fully unit-testable.

import { getHostname } from "../core/url";
import type {
  FocusSession,
  FocusVerdict,
  PageContext,
  RelevanceClass,
  SessionMode,
} from "../core/types";

export interface RelevanceScore {
  score: number;
  matchedPrimaryTerms: string[];
  matchedAdjacentTerms: string[];
  matchedNegativeTerms: string[];
  matchedDomains: string[];
}

/** Per-signal weights, mirroring the feature spec. */
const PRIMARY_WEIGHT = 3;
const ADJACENT_WEIGHT = 1.5;
const ALLOWED_DOMAIN_WEIGHT = 2;
const RISKY_DOMAIN_WEIGHT = -1;
const NEGATIVE_WEIGHT = -3;

/**
 * Domains/categories that must not be deeply inspected. We only ever look at
 * their domain + title, never their body, and never send them to a model.
 */
const SENSITIVE_DOMAINS = new Set([
  "mail.google.com",
  "gmail.com",
  "drive.google.com",
  "docs.google.com",
  "sheets.google.com",
  "slides.google.com",
  "calendar.google.com",
  "outlook.com",
  "outlook.live.com",
  "outlook.office.com",
  "office.com",
  "onedrive.live.com",
  "icloud.com",
  "proton.me",
  "protonmail.com",
  "tutanota.com",
]);

/** Substring patterns for sensitive categories (banking, health, secrets). */
const SENSITIVE_PATTERNS: RegExp[] = [
  /(^|\.)mail\./,
  /webmail/,
  /\bbank\b/,
  /banking/,
  /paypal/,
  /venmo/,
  /stripe\.com/,
  /wellsfargo/,
  /chase\.com/,
  /medical/,
  /health/,
  /patient/,
  /mychart/,
  /1password/,
  /lastpass/,
  /bitwarden/,
  /dashlane/,
  /keeper/,
];

/** Class band thresholds (from the feature spec). */
export function classifyPageFromScore(score: number): RelevanceClass {
  if (score >= 4) return "aligned";
  if (score >= 2) return "useful_tangent";
  if (score >= 0.5) return "risky_tangent";
  return "distraction";
}

/**
 * True for private/sensitive pages that should not be deeply inspected. Callers
 * must skip body extraction and remote calls for these domains.
 */
export function isSensitiveDomain(domain: string): boolean {
  const d = domain.toLowerCase().replace(/^www\./, "");
  if (!d) return false;
  if (SENSITIVE_DOMAINS.has(d)) return true;
  if ([...SENSITIVE_DOMAINS].some((s) => d.endsWith(`.${s}`))) return true;
  return SENSITIVE_PATTERNS.some((re) => re.test(d));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Whole-token (case-insensitive) match for a possibly multi-word term. Word
 * boundaries stop "queue" from matching "unique" while still allowing "queues".
 */
function termMatches(haystack: string, term: string): boolean {
  const t = term.trim().toLowerCase();
  if (!t) return false;
  const pattern = new RegExp(`(?<![a-z0-9])${escapeRegExp(t)}(?![a-z0-9])`, "i");
  return pattern.test(haystack);
}

function matchTerms(haystack: string, terms: string[]): string[] {
  const matched: string[] = [];
  const seen = new Set<string>();
  for (const term of terms) {
    const key = term.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    if (termMatches(haystack, term)) {
      seen.add(key);
      matched.push(term);
    }
  }
  return matched;
}

function hostMatches(hostname: string, domain: string): boolean {
  const d = domain.toLowerCase().replace(/^www\./, "");
  return hostname === d || hostname.endsWith(`.${d}`);
}

/**
 * Builds the searchable text used for term matching. For non-sensitive pages it
 * combines url/domain/title/search plus already-extracted visible text
 * (headings, summary, video metadata). Sensitive pages are limited to
 * url/domain/title/search — their body is never read.
 */
function buildSearchable(page: PageContext, hostname: string, sensitive: boolean): string {
  const parts = [page.url, hostname, page.title, page.searchQuery ?? ""];
  if (!sensitive) {
    parts.push(page.headings.join(" "), page.summary);
    if (page.video) {
      parts.push(page.video.title ?? "", page.video.channel ?? "", page.video.description ?? "");
    }
  }
  return parts.filter(Boolean).join(" ").toLowerCase();
}

/**
 * Scores how well a page aligns with the session's controlled vocabulary. Only
 * distinct term matches are counted (each term contributes at most once).
 */
export function scorePageRelevance(
  session: FocusSession,
  page: PageContext
): RelevanceScore {
  const hostname = getHostname(page.url);
  const sensitive = isSensitiveDomain(hostname);
  const haystack = buildSearchable(page, hostname, sensitive);

  const matchedPrimaryTerms = matchTerms(haystack, session.primaryTerms ?? []);
  const matchedAdjacentTerms = matchTerms(haystack, session.adjacentTerms ?? []);
  const matchedNegativeTerms = matchTerms(haystack, session.negativeTerms ?? []);

  const matchedDomains: string[] = [];
  let domainScore = 0;
  for (const domain of session.allowedDomains ?? []) {
    if (hostname && hostMatches(hostname, domain)) {
      matchedDomains.push(domain);
      domainScore += ALLOWED_DOMAIN_WEIGHT;
    }
  }
  for (const domain of session.riskyDomains ?? []) {
    if (hostname && hostMatches(hostname, domain)) {
      matchedDomains.push(domain);
      domainScore += RISKY_DOMAIN_WEIGHT;
    }
  }

  const score =
    matchedPrimaryTerms.length * PRIMARY_WEIGHT +
    matchedAdjacentTerms.length * ADJACENT_WEIGHT +
    matchedNegativeTerms.length * NEGATIVE_WEIGHT +
    domainScore;

  return {
    score,
    matchedPrimaryTerms,
    matchedAdjacentTerms,
    matchedNegativeTerms,
    matchedDomains,
  };
}

function clampConfidence(value: number): number {
  return Math.max(0.05, Math.min(0.98, Number(value.toFixed(3))));
}

/**
 * Maps a relevance class to the internal FocusVerdict. risky_tangent becomes a
 * low-confidence "uncertain" so the evaluator can optionally escalate to AI or
 * fall back to a soft warning. Distractions hard-block, unless the session is in
 * "soft" mode where they become a dismissible interstitial.
 */
function toVerdict(
  cls: RelevanceClass,
  mode: SessionMode,
  score: number,
  isVideo = false
): FocusVerdict {
  switch (cls) {
    case "aligned":
      return {
        verdict: "allow",
        confidence: clampConfidence(0.8 + (score - 4) * 0.02),
        reason: "This page aligns with your focus goal.",
        suggestedAction: "continue",
        source: "local_classifier",
      };
    case "useful_tangent":
      return {
        verdict: "tangential",
        confidence: clampConfidence(0.68),
        reason: "This looks like a useful tangent for your goal.",
        suggestedAction: "continue",
        source: "local_classifier",
      };
    case "risky_tangent":
      return {
        verdict: "uncertain",
        confidence: clampConfidence(0.4),
        reason: "This is only loosely related to your goal.",
        suggestedAction: "ask_user",
        source: "local_classifier",
      };
    case "distraction":
    default:
      // Videos are hard to judge from extracted text alone: titles are creative,
      // the real content is in the audio/video, and metadata loads late. Never
      // hard-block a video on low keyword overlap — mark it uncertain so it can
      // escalate to the AI (if enabled) or become a soft, dismissible nudge.
      if (isVideo) {
        return {
          verdict: "uncertain",
          confidence: clampConfidence(0.45),
          reason: "Can't tell if this video fits your goal from the page alone.",
          suggestedAction: "ask_user",
          source: "local_classifier",
        };
      }
      if (mode === "soft") {
        return {
          verdict: "uncertain",
          confidence: clampConfidence(0.5),
          reason: "This looks like a distraction from your goal.",
          suggestedAction: "ask_user",
          source: "local_classifier",
        };
      }
      return {
        verdict: "block",
        confidence: clampConfidence(0.85),
        reason: "This page does not seem related to your focus goal.",
        suggestedAction: "return_to_last_focused_tab",
        source: "local_classifier",
      };
  }
}

/**
 * Convenience wrapper: score the page against the session's vocabulary and
 * return a ready-to-apply FocusVerdict.
 */
export function classifyWithTerms(
  session: FocusSession,
  page: PageContext
): FocusVerdict {
  const { score } = scorePageRelevance(session, page);
  return toVerdict(
    classifyPageFromScore(score),
    session.mode ?? "hard",
    score,
    Boolean(page.video)
  );
}
