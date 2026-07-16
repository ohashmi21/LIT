// Lightweight text utilities for the on-device classifier. No dependencies so
// the classifier stays small and unit-testable.

const STOP_WORDS = new Set([
  "the", "a", "an", "and", "or", "but", "of", "to", "in", "on", "for", "with",
  "at", "by", "from", "up", "about", "into", "over", "after", "is", "are",
  "was", "were", "be", "been", "being", "am", "do", "does", "did", "have",
  "has", "had", "i", "you", "he", "she", "it", "we", "they", "this", "that",
  "these", "those", "my", "your", "how", "what", "why", "when", "where",
  "which", "who", "vs", "via", "as", "so", "if", "then", "than", "too", "very",
  "can", "will", "just", "not", "no", "yes", "study", "studying", "learn",
  "learning", "practice", "prepare", "preparing", "prep", "interview",
  "interviews",
]);

/** Lowercases, splits on non-word chars, and drops stop words and short tokens. */
export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9+#]+/)
    .filter((t) => t.length > 1 && !STOP_WORDS.has(t));
}

/** Unique, order-preserving keyword set for a piece of text. */
export function keywords(text: string): Set<string> {
  return new Set(tokenize(text));
}

/**
 * Jaccard-style overlap between two token sets, in the range [0, 1]. Measures
 * how much of the intent's vocabulary appears in the candidate text.
 */
export function overlapScore(intentTokens: Set<string>, textTokens: Set<string>): number {
  if (intentTokens.size === 0 || textTokens.size === 0) return 0;
  let shared = 0;
  for (const token of intentTokens) {
    if (textTokens.has(token)) shared += 1;
  }
  return shared / intentTokens.size;
}

/** Collapses whitespace and trims a string to a maximum length. */
export function clampText(text: string, maxLength: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length > maxLength ? collapsed.slice(0, maxLength) : collapsed;
}
