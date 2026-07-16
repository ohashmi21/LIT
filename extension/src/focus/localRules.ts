// Fast, deterministic checks that resolve the obvious cases without any model.
// Returns a FocusVerdict when confident, or null when the decision should fall
// through to the on-device classifier. Pure and unit-testable.

import { keywords, overlapScore } from "../core/text";
import { extractSearchQuery, getHostname } from "../core/url";
import type { FocusVerdict } from "../core/types";

/**
 * Domains that are almost always distractions during a focus session.
 *
 * Note: forum/Q&A sites (e.g. reddit.com) are intentionally NOT hard-blocked
 * here. They host real on-topic discussion, so they are left for the semantic
 * scorer, which treats them as "risky" domains (a small penalty) and lets an
 * on-topic thread pass as a useful tangent while off-topic ones still block.
 */
const DISTRACTING_DOMAINS = new Set([
  "facebook.com",
  "instagram.com",
  "twitter.com",
  "x.com",
  "tiktok.com",
  "netflix.com",
  "hulu.com",
  "disneyplus.com",
  "twitch.tv",
  "9gag.com",
  "pinterest.com",
  "snapchat.com",
  "tumblr.com",
  "buzzfeed.com",
]);

/** Domains that are often productive references, but still need intent overlap. */
const PRODUCTIVE_DOMAINS = new Set([
  "stackoverflow.com",
  "github.com",
  "gitlab.com",
  "developer.mozilla.org",
  "docs.python.org",
  "w3schools.com",
  "geeksforgeeks.org",
  "docs.google.com",
  "notion.so",
  "overleaf.com",
  "leetcode.com",
  "kaggle.com",
  "arxiv.org",
]);

/** Home/search pages that help the user find focused content. */
const SEARCH_SURFACE_DOMAINS = new Set([
  "google.com",
  "bing.com",
  "duckduckgo.com",
  "search.brave.com",
  "ecosia.org",
  "startpage.com",
  "youtube.com",
]);

/** Overlap at or above this means the page clearly relates to the intent. */
const STRONG_OVERLAP = 0.5;

interface RuleInput {
  intent: string;
  url: string;
  title: string;
  searchQuery?: string;
}

function domainLabel(hostname: string): string {
  const parts = hostname.split(".");
  return parts.length >= 2 ? parts[parts.length - 2] : hostname;
}

function isKnownDomain(hostname: string, domains: Set<string>): boolean {
  return domains.has(hostname) || [...domains].some((d) => hostname.endsWith(`.${d}`));
}

function isSearchLandingPage(rawUrl: string, hostname: string): boolean {
  if (!isKnownDomain(hostname, SEARCH_SURFACE_DOMAINS)) return false;
  try {
    const url = new URL(rawUrl);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    if (hostname === "youtube.com" || hostname.endsWith(".youtube.com")) {
      return path === "/" || path === "/feed/subscriptions";
    }
    return path === "/" || path === "/webhp";
  } catch {
    return false;
  }
}

export function evaluateRules(input: RuleInput): FocusVerdict | null {
  const { intent, url, title } = input;
  const hostname = getHostname(url);
  if (!hostname) return null;

  const intentTokens = keywords(intent);
  const searchQuery = input.searchQuery ?? extractSearchQuery(url);

  if (!searchQuery && isSearchLandingPage(url, hostname)) {
    return {
      verdict: "allow",
      confidence: 0.8,
      reason: `${domainLabel(hostname)} can help you search for focused content.`,
      suggestedAction: "continue",
      source: "rule",
    };
  }

  // A search query that clearly matches the intent is an instant allow.
  if (searchQuery) {
    const queryOverlap = overlapScore(intentTokens, keywords(searchQuery));
    if (queryOverlap >= STRONG_OVERLAP) {
      return {
        verdict: "allow",
        confidence: 0.85,
        reason: `Your search "${searchQuery}" matches your focus.`,
        suggestedAction: "continue",
        source: "rule",
      };
    }
  }

  const isDistracting =
    isKnownDomain(hostname, DISTRACTING_DOMAINS);

  if (isDistracting) {
    // Only hard-block when the page shows no sign of relating to the intent.
    // Otherwise let the classifier consider a tangential allow.
    const contextTokens = keywords(
      `${title} ${searchQuery ?? ""} ${domainLabel(hostname)}`
    );
    const relatedness = overlapScore(intentTokens, contextTokens);
    if (relatedness >= 0.34) return null;

    return {
      verdict: "block",
      confidence: 0.9,
      reason: `${domainLabel(hostname)} looks unrelated to "${intent}".`,
      suggestedAction: "return_to_last_focused_tab",
      source: "rule",
    };
  }

  const isProductive =
    isKnownDomain(hostname, PRODUCTIVE_DOMAINS);

  if (isProductive) {
    const contextTokens = keywords(
      `${title} ${searchQuery ?? ""} ${domainLabel(hostname)}`
    );
    const relatedness = overlapScore(intentTokens, contextTokens);
    if (relatedness >= 0.25) {
      return {
        verdict: "allow",
        confidence: 0.8,
        reason: `${domainLabel(hostname)} looks related to your focus.`,
        suggestedAction: "continue",
        source: "rule",
      };
    }
    return null;
  }

  return null;
}
