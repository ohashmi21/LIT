// URL helpers shared by rules, the classifier, and the verdict cache. Pure
// functions with no chrome dependency so they are unit-testable.

/** Returns the lowercased hostname without a leading "www.", or "". */
export function getHostname(rawUrl: string): string {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host.startsWith("www.") ? host.slice(4) : host;
  } catch {
    return "";
  }
}

/**
 * Normalizes a URL for use as a stable cache key: strips the hash and common
 * tracking params, and drops a trailing slash. Falls back to the raw string
 * when the URL cannot be parsed.
 */
export function normalizeUrl(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    url.hash = "";
    const trackingParams = [
      "utm_source",
      "utm_medium",
      "utm_campaign",
      "utm_term",
      "utm_content",
      "gclid",
      "fbclid",
    ];
    for (const param of trackingParams) url.searchParams.delete(param);
    let out = url.toString();
    if (out.endsWith("/")) out = out.slice(0, -1);
    return out;
  } catch {
    return rawUrl;
  }
}

/** True for pages the extension should never evaluate or block. */
export function isSystemUrl(rawUrl: string): boolean {
  if (!rawUrl) return true;
  return (
    rawUrl.startsWith("chrome://") ||
    rawUrl.startsWith("chrome-extension://") ||
    rawUrl.startsWith("edge://") ||
    rawUrl.startsWith("about:") ||
    rawUrl.startsWith("devtools://") ||
    rawUrl.startsWith("view-source:") ||
    rawUrl === "about:blank"
  );
}

/**
 * Extracts a search query from known search engines and site-search pages.
 * Returns undefined when the URL is not a recognized search results page.
 */
export function extractSearchQuery(rawUrl: string): string | undefined {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return undefined;
  }
  const host = getHostname(rawUrl);
  const params = url.searchParams;

  const queryParamByHost: Record<string, string> = {
    "google.com": "q",
    "bing.com": "q",
    "duckduckgo.com": "q",
    "search.brave.com": "q",
    "ecosia.org": "q",
    "startpage.com": "query",
    "youtube.com": "search_query",
    "stackoverflow.com": "q",
    "github.com": "q",
    "reddit.com": "q",
  };

  for (const [knownHost, param] of Object.entries(queryParamByHost)) {
    if (host === knownHost || host.endsWith(`.${knownHost}`)) {
      const value = params.get(param);
      if (value && value.trim()) return value.trim();
    }
  }

  // Generic fallback: a "/search" path with a "q" parameter.
  if (url.pathname.includes("/search")) {
    const value = params.get("q") ?? params.get("query");
    if (value && value.trim()) return value.trim();
  }

  return undefined;
}
