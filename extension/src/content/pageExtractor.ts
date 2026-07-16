// Content script. Extracts a bounded, privacy-filtered snapshot of the current
// page and sends it to the service worker for classification. It never stores
// anything and only reads visible, non-sensitive text.

import { clampText } from "../core/text";
import { extractSearchQuery, isSystemUrl } from "../core/url";
import { isSensitiveDomain } from "../focus/semanticRelevance";
import type { PageContextResponse, RuntimeMessage } from "../core/messages";
import type { PageContext, VideoContext } from "../core/types";

const MAX_HEADINGS = 12;
const MAX_HEADING_LEN = 120;
const MAX_SUMMARY_LEN = 1500;
const MAX_DESCRIPTION_LEN = 600;
const MAX_TEXT_CHUNKS = 80;
const SKIP_TEXT_SELECTOR =
  "script, style, noscript, template, input, textarea, select, button, " +
  "[contenteditable='true'], [contenteditable=''], [aria-hidden='true'], " +
  "nav, footer, aside, [role='complementary'], " +
  // Recommendation rails / comments drown out the actual page content (esp. on
  // video sites), so they are excluded from the summary.
  "#secondary, #related, #comments, ytd-comments, " +
  "ytd-watch-next-secondary-results-renderer";

function metaContent(selectors: string[]): string | undefined {
  for (const selector of selectors) {
    const el = document.querySelector<HTMLMetaElement>(selector);
    const value = el?.content?.trim();
    if (value) return value;
  }
  return undefined;
}

/**
 * Chooses the element to read page content from. Most sites are fine with
 * main/article/body, but single-page video sites (YouTube) have no <main> and
 * pack the body with a recommendation rail + comments that bury the actual
 * video. On a watch page we scope to the primary column so the extracted content
 * reflects the video the user is watching, not the surrounding feed.
 */
function pickContentRoot(): Element {
  const host = location.hostname.replace(/^www\./, "");
  if (host.endsWith("youtube.com") && location.pathname === "/watch") {
    const primary =
      document.querySelector("#primary-inner") ??
      document.querySelector("#primary") ??
      document.querySelector("ytd-watch-metadata");
    if (primary) return primary;
  }
  return document.querySelector("main") ?? document.querySelector("article") ?? document.body;
}

function extractHeadings(root: Element): string[] {
  const nodes = Array.from(root.querySelectorAll("h1, h2, h3"));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const node of nodes) {
    if (node.closest(SKIP_TEXT_SELECTOR)) continue;
    const text = clampText(node.textContent ?? "", MAX_HEADING_LEN);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length >= MAX_HEADINGS) break;
  }
  return out;
}

function extractSummary(container: Element): string {
  if (!container) return "";

  const chunks: string[] = [];
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent || parent.closest(SKIP_TEXT_SELECTOR)) {
        return NodeFilter.FILTER_REJECT;
      }
      if (!isVisible(parent)) {
        return NodeFilter.FILTER_REJECT;
      }
      const text = clampText(node.textContent ?? "", 220);
      return text ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    },
  });

  while (walker.nextNode() && chunks.length < MAX_TEXT_CHUNKS) {
    chunks.push(walker.currentNode.textContent ?? "");
    if (chunks.join(" ").length >= MAX_SUMMARY_LEN) break;
  }

  return clampText(chunks.join(" "), MAX_SUMMARY_LEN);
}

function isVisible(element: Element): boolean {
  if (element instanceof HTMLElement && element.hidden) return false;
  const style = window.getComputedStyle(element);
  return (
    style.display !== "none" &&
    style.visibility !== "hidden" &&
    style.opacity !== "0"
  );
}

/** Reads the on-page video title element as a fallback when meta tags are stale. */
function domVideoTitle(): string | undefined {
  const selectors = [
    "ytd-watch-metadata h1",
    "h1.ytd-watch-metadata",
    "#title h1",
    "h1.video-title",
  ];
  for (const selector of selectors) {
    const text = document.querySelector(selector)?.textContent?.trim();
    if (text) return text;
  }
  return undefined;
}

function extractVideo(): VideoContext | undefined {
  const host = location.hostname.replace(/^www\./, "");
  const isYouTube = host.endsWith("youtube.com") || host === "youtu.be";
  const isVimeo = host.endsWith("vimeo.com");
  const hasVideoTag = Boolean(document.querySelector("video"));
  const ogVideo = document.querySelector('meta[property="og:video"], meta[property="og:video:url"]');

  if (!isYouTube && !isVimeo && !hasVideoTag && !ogVideo) return undefined;

  const platform = isYouTube ? "youtube" : isVimeo ? "vimeo" : host;
  const title =
    metaContent(['meta[property="og:title"]', 'meta[name="twitter:title"]']) ??
    domVideoTitle() ??
    clampText(document.title, 200);
  const channel = metaContent([
    'meta[itemprop="author"]',
    'link[itemprop="name"]',
    'meta[name="author"]',
  ]);
  const description = metaContent([
    'meta[property="og:description"]',
    'meta[name="description"]',
    'meta[name="twitter:description"]',
  ]);

  const video: VideoContext = { platform };
  if (title) video.title = clampText(title, 200);
  if (channel) video.channel = clampText(channel, 120);
  if (description) video.description = clampText(description, MAX_DESCRIPTION_LEN);
  return video;
}

function buildContext(): PageContext {
  const url = location.href;
  const domain = location.hostname.replace(/^www\./, "");

  // Privacy: never read the body of sensitive/private pages (email, banking,
  // health, password managers, etc.). Only the domain/title/search are used.
  if (isSensitiveDomain(domain)) {
    const ctx: PageContext = {
      url,
      title: clampText(document.title, 200),
      headings: [],
      summary: "",
    };
    const q = extractSearchQuery(url);
    if (q) ctx.searchQuery = q;
    return ctx;
  }

  const canonical = document.querySelector<HTMLLinkElement>('link[rel="canonical"]')?.href;
  const root = pickContentRoot();

  const ctx: PageContext = {
    url,
    title: clampText(document.title, 200),
    headings: extractHeadings(root),
    summary: extractSummary(root),
  };

  const searchQuery = extractSearchQuery(url);
  if (searchQuery) ctx.searchQuery = searchQuery;
  if (canonical) ctx.canonicalUrl = canonical;

  const video = extractVideo();
  if (video) ctx.video = video;

  return ctx;
}

function sendContext(): void {
  if (isSystemUrl(location.href)) return;
  const context = buildContext();
  const message: RuntimeMessage = { type: "PAGE_CONTEXT", context };
  // Fire-and-forget; the worker may be starting up. Ignore delivery errors.
  chrome.runtime.sendMessage(message).catch(() => {});
}

/**
 * True on a YouTube watch page whose video title has not rendered yet. Until the
 * SPA loads the metadata, `og:title` is still the generic "YouTube", so
 * evaluating now would misjudge the (still-empty) page as unrelated.
 */
function videoMetadataPending(): boolean {
  const host = location.hostname.replace(/^www\./, "");
  const isWatch = host.endsWith("youtube.com") && location.pathname === "/watch";
  if (!isWatch) return false;
  const title = metaContent(['meta[property="og:title"]']) ?? domVideoTitle();
  return !title || title.trim().toLowerCase() === "youtube";
}

/**
 * Sends context, but on video watch pages first waits (bounded to ~4s) for the
 * title to render so classification runs on real content, not an unfinished
 * shell. This is what keeps an aligned video from being misjudged on load.
 */
function scheduleSend(startedAt = Date.now()): void {
  if (isSystemUrl(location.href)) return;
  if (videoMetadataPending() && Date.now() - startedAt < 4000) {
    window.setTimeout(() => scheduleSend(startedAt), 300);
    return;
  }
  sendContext();
}

// Extract shortly after idle so dynamic content (SPA/video pages) can settle.
let lastUrl = location.href;
let pendingSend = window.setTimeout(() => scheduleSend(), 600);

// Re-extract on SPA navigations where the URL changes without a full reload.
const observer = new MutationObserver(() => {
  if (location.href !== lastUrl) {
    lastUrl = location.href;
    window.clearTimeout(pendingSend);
    pendingSend = window.setTimeout(() => scheduleSend(), 600);
  }
});
observer.observe(document.documentElement, { childList: true, subtree: true });

chrome.runtime.onMessage.addListener((message: RuntimeMessage, _sender, sendResponse) => {
  if (message.type !== "EXTRACT_PAGE_CONTEXT") return false;
  const response: PageContextResponse = { context: buildContext() };
  sendResponse(response);
  return false;
});
