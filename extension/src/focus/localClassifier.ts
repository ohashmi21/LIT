// A small on-device classifier. It scores how well a page's context aligns with
// the user's declared intent using weighted keyword overlap across the title,
// search query, headings, summary, and video metadata. This is intentionally
// lightweight so it can run inside the extension with no network and no model
// download. Borderline results are reported as "uncertain" with low confidence
// so the evaluator can optionally escalate to a remote model.

import { keywords, overlapScore } from "../core/text";
import { extractSearchQuery } from "../core/url";
import type { FocusVerdict, PageContext } from "../core/types";

interface Signal {
  score: number;
  weight: number;
}

/** Alignment band thresholds. */
const ALLOW_MIN = 0.5;
const TANGENTIAL_MIN = 0.3;
const UNCERTAIN_MIN = 0.15;

/**
 * Tiny topic expansion table that gives the local classifier a bit of semantic
 * recall without shipping a large model. It is intentionally conservative:
 * terms are added only when the original text already mentions one term in the
 * group.
 */
const SEMANTIC_GROUPS = [
  [
    "sql",
    "database",
    "databases",
    "relational",
    "nonrelational",
    "nosql",
    "query",
    "queries",
    "schema",
    "tables",
    "joins",
    "postgres",
    "mysql",
  ],
  [
    "javascript",
    "typescript",
    "react",
    "node",
    "frontend",
    "backend",
    "programming",
    "code",
    "coding",
    "software",
  ],
  [
    "kafka",
    "apache",
    "broker",
    "brokers",
    "topic",
    "topics",
    "partition",
    "partitions",
    "producer",
    "producers",
    "consumer",
    "consumers",
    "stream",
    "streams",
    "streaming",
    "event",
    "events",
    "queue",
    "queues",
    "messaging",
    "distributed",
    "backend",
    "system",
    "systems",
  ],
  [
    "ai",
    "ml",
    "machine",
    "learning",
    "model",
    "models",
    "llm",
    "neural",
    "classification",
  ],
  [
    "math",
    "algebra",
    "calculus",
    "statistics",
    "probability",
    "linear",
    "equations",
  ],
  [
    "research",
    "paper",
    "papers",
    "study",
    "studies",
    "article",
    "journal",
    "literature",
  ],
];

function semanticKeywords(text: string): Set<string> {
  const tokens = keywords(text);
  for (const group of SEMANTIC_GROUPS) {
    if (group.some((token) => tokens.has(token))) {
      for (const token of group) tokens.add(token);
    }
  }
  return tokens;
}

function alignmentScore(intent: string, ctx: PageContext): number {
  const intentTokens = semanticKeywords(intent);
  if (intentTokens.size === 0) return 0;

  const searchQuery = ctx.searchQuery ?? extractSearchQuery(ctx.url);
  const headingsText = ctx.headings.join(" ");
  const videoText = ctx.video
    ? [ctx.video.title, ctx.video.channel, ctx.video.description]
        .filter(Boolean)
        .join(" ")
    : "";

  const signals: Signal[] = [
    { score: overlapScore(intentTokens, semanticKeywords(ctx.title)), weight: 1.0 },
    { score: searchQuery ? overlapScore(intentTokens, semanticKeywords(searchQuery)) : 0, weight: 1.0 },
    { score: overlapScore(intentTokens, semanticKeywords(headingsText)), weight: 0.8 },
    { score: overlapScore(intentTokens, semanticKeywords(ctx.summary)), weight: 0.7 },
    { score: videoText ? overlapScore(intentTokens, semanticKeywords(videoText)) : 0, weight: 0.8 },
  ];

  // The strongest single signal drives alignment (any strong match means the
  // page relates to the intent), softened slightly toward the weighted mean so
  // a single incidental keyword match does not over-score.
  const present = signals.filter((s) => s.score > 0);
  const best = signals.reduce((m, s) => Math.max(m, s.score), 0);
  if (present.length === 0) return 0;
  const weightedMean =
    present.reduce((sum, s) => sum + s.score * s.weight, 0) /
    present.reduce((sum, s) => sum + s.weight, 0);

  return 0.7 * best + 0.3 * weightedMean;
}

function clampConfidence(value: number): number {
  return Math.max(0.05, Math.min(0.98, Number(value.toFixed(3))));
}

export function classifyLocally(intent: string, ctx: PageContext): FocusVerdict {
  const alignment = alignmentScore(intent, ctx);

  if (alignment >= ALLOW_MIN) {
    return {
      verdict: "allow",
      confidence: clampConfidence(0.6 + (alignment - ALLOW_MIN)),
      reason: "This page aligns with your focus.",
      suggestedAction: "continue",
      source: "local_classifier",
    };
  }

  if (alignment >= TANGENTIAL_MIN) {
    // Related but not central: allowed as tangential learning. Confidence dips
    // near the lower boundary so genuinely borderline cases can escalate.
    return {
      verdict: "tangential",
      confidence: clampConfidence(0.5 + (alignment - TANGENTIAL_MIN)),
      reason: "This looks tangentially related to your focus.",
      suggestedAction: "continue",
      source: "local_classifier",
    };
  }

  if (alignment >= UNCERTAIN_MIN) {
    return {
      verdict: "uncertain",
      confidence: clampConfidence(0.35 + (alignment - UNCERTAIN_MIN)),
      reason: "Not sure whether this fits your focus.",
      suggestedAction: "ask_user",
      source: "local_classifier",
    };
  }

  // Videos are unreliable to judge from extracted text alone, so never hard-block
  // one on low overlap — report uncertain so it can escalate or soft-nudge.
  if (ctx.video) {
    return {
      verdict: "uncertain",
      confidence: clampConfidence(0.4),
      reason: "Can't tell if this video fits your focus from the page alone.",
      suggestedAction: "ask_user",
      source: "local_classifier",
    };
  }

  // Low alignment: likely off-task. Confidence grows as alignment approaches 0.
  return {
    verdict: "block",
    confidence: clampConfidence(0.55 + (UNCERTAIN_MIN - alignment)),
    reason: "This page does not seem related to your focus.",
    suggestedAction: "return_to_last_focused_tab",
    source: "local_classifier",
  };
}

export { alignmentScore };
