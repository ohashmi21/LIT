// Goal expansion: turns a free-text focus goal into a small, controlled set of
// related terms and domains (the "semantic whitelist"). This is deterministic
// and local by design — no network call — so a session can start instantly and
// privately. It is intentionally conservative: it prefers a few distinctive,
// topic-specific terms over broad ones ("software", "career", "productivity")
// that would cause false allows.

import { tokenize } from "../core/text";
import type { GoalExpansion } from "../core/types";

/**
 * Generic tokens that are not distinctive enough to be primary signals. They
 * are dropped from primaryTerms so a single generic word does not allow every
 * page. (See the "false allows" gotcha in project_overview.md §10.)
 */
export const GENERIC_TERMS = new Set([
  "software",
  "technology",
  "tech",
  "career",
  "job",
  "jobs",
  "internet",
  "productivity",
  "computer",
  "online",
  "course",
  "class",
  "notes",
  "guide",
  "tutorial",
  "basics",
  "intro",
  "introduction",
  "backend",
  "frontend",
  "fullstack",
  "developer",
  "development",
  "engineer",
  "engineering",
  "programming",
  "coding",
  "code",
  "dev",
  // Common filler nouns that describe a relationship rather than a topic. They
  // are never distinctive enough to be a primary signal or a learned concept.
  "library",
  "libraries",
  "framework",
  "frameworks",
  "package",
  "packages",
  "module",
  "modules",
  "subset",
  "superset",
  "tool",
  "tools",
  "thing",
  "things",
  "stuff",
  "part",
  "parts",
  "kind",
  "type",
  "types",
  "example",
  "examples",
  "version",
  "feature",
  "features",
  "topic",
  "topics",
  "concept",
  "concepts",
]);

/**
 * Distraction terms that count against relevance regardless of topic overlap.
 * Kept short and unambiguous so we do not penalise legitimate study pages.
 */
const GLOBAL_NEGATIVE_TERMS = [
  "meme",
  "memes",
  "montage",
  "funny",
  "compilation",
  "prank",
  "gossip",
  "celebrity",
  "gameplay",
  "unboxing",
  "reaction video",
];

/** Domains that are related-but-risky for almost any goal (mild penalty). */
const GLOBAL_RISKY_DOMAINS = [
  "reddit.com",
  "x.com",
  "twitter.com",
  "facebook.com",
  "instagram.com",
  "tiktok.com",
  "quora.com",
];

interface Topic {
  /** Goal tokens that activate this topic. */
  triggers: string[];
  adjacent: string[];
  allowedDomains?: string[];
  negative?: string[];
}

/**
 * A small, hand-curated topic table. Each topic contributes adjacent terms only
 * when the goal already mentions one of its triggers, keeping expansion tight.
 */
const TOPICS: Topic[] = [
  {
    triggers: ["kafka"],
    adjacent: [
      "apache kafka",
      "consumer groups",
      "partitions",
      "brokers",
      "topics",
      "message queue",
      "message queues",
      "event streaming",
      "pub/sub",
      "rabbitmq",
      "aws sqs",
      "kinesis",
      "event-driven architecture",
      "distributed systems",
      "schema registry",
      "zookeeper",
      "confluent",
    ],
    allowedDomains: ["kafka.apache.org", "confluent.io", "docs.confluent.io"],
  },
  {
    triggers: ["sql", "database", "databases", "postgres", "mysql", "postgresql"],
    adjacent: [
      "relational database",
      "query",
      "queries",
      "joins",
      "indexes",
      "schema",
      "normalization",
      "nosql",
      "transactions",
      "postgres",
      "mysql",
    ],
    allowedDomains: ["postgresql.org", "dev.mysql.com", "sqlite.org"],
  },
  {
    triggers: ["react", "frontend", "javascript", "typescript"],
    adjacent: [
      "hooks",
      "components",
      "state management",
      "jsx",
      "redux",
      "next.js",
      "typescript",
      "dom",
    ],
    allowedDomains: ["react.dev", "developer.mozilla.org"],
  },
  {
    triggers: ["python"],
    adjacent: [
      "pandas",
      "numpy",
      "asyncio",
      "virtualenv",
      "pip",
      "list comprehension",
      "decorators",
    ],
    allowedDomains: ["docs.python.org", "pypi.org"],
  },
  {
    triggers: [
      "system",
      "systems",
      "distributed",
      "scalability",
      "architecture",
    ],
    adjacent: [
      "load balancing",
      "caching",
      "sharding",
      "replication",
      "consistency",
      "throughput",
      "latency",
      "message queue",
    ],
  },
  {
    triggers: ["ml", "ai", "machine", "learning", "neural"],
    adjacent: [
      "model",
      "training",
      "dataset",
      "neural network",
      "gradient descent",
      "classification",
      "regression",
    ],
    allowedDomains: ["arxiv.org", "kaggle.com"],
  },
];

function dedupe(terms: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const term of terms) {
    const key = term.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(term.trim());
  }
  return out;
}

/**
 * Derives primary and adjacent terms (plus supporting domains/negatives) for a
 * goal. Returns a Promise so callers can later swap in an AI-backed expansion
 * without changing signatures; the MVP resolves synchronously and locally.
 */
export async function expandGoal(goal: string): Promise<GoalExpansion> {
  const tokens = tokenize(goal);

  const primaryTerms = dedupe(tokens.filter((t) => !GENERIC_TERMS.has(t)));
  // If the goal was entirely generic, fall back to whatever tokens exist so we
  // are not left with zero signal.
  const primary = primaryTerms.length > 0 ? primaryTerms : dedupe(tokens);

  const tokenSet = new Set(tokens);
  const adjacent: string[] = [];
  const allowedDomains: string[] = [];
  const negative: string[] = [...GLOBAL_NEGATIVE_TERMS];

  for (const topic of TOPICS) {
    if (topic.triggers.some((trigger) => tokenSet.has(trigger))) {
      adjacent.push(...topic.adjacent);
      if (topic.allowedDomains) allowedDomains.push(...topic.allowedDomains);
      if (topic.negative) negative.push(...topic.negative);
    }
  }

  const primaryLower = new Set(primary.map((t) => t.toLowerCase()));
  return {
    primaryTerms: primary,
    // Never let an adjacent term duplicate a primary term.
    adjacentTerms: dedupe(adjacent).filter((t) => !primaryLower.has(t.toLowerCase())),
    allowedDomains: dedupe(allowedDomains),
    riskyDomains: dedupe(GLOBAL_RISKY_DOMAINS),
    negativeTerms: dedupe(negative),
  };
}

/**
 * Extracts the *new* concepts to learn from an accepted appeal. Drops stop
 * words (via tokenize), generic filler ("library", "framework", …), and any
 * term already known to the session/goal — so "pytorch is a library of python"
 * (goal: pytorch) yields ["python"]. Capped to keep the whitelist tight.
 */
export function extractLearnedTerms(
  reason: string,
  knownTerms: Iterable<string> = [],
  max = 3
): string[] {
  const known = new Set<string>();
  for (const term of knownTerms) {
    for (const token of tokenize(term)) known.add(token);
  }

  const out: string[] = [];
  const seen = new Set<string>();
  for (const token of tokenize(reason)) {
    if (GENERIC_TERMS.has(token) || known.has(token) || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
    if (out.length >= max) break;
  }
  return out;
}
