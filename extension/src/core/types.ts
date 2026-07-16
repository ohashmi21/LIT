// Shared type definitions used across the service worker, content script,
// classifier pipeline, and UI. Keep this file free of any `chrome` usage so it
// can be imported from tests and any runtime context.

export type Verdict = "allow" | "tangential" | "block" | "uncertain";

/**
 * Session enforcement mode. "hard" blocks distractions outright; "soft" turns
 * distractions into a dismissible interstitial (overlay/nudge).
 */
export type SessionMode = "soft" | "hard";

/**
 * Four-band relevance label produced by the semantic-whitelist scorer. Maps to
 * the internal Verdict (see focus/semanticRelevance.ts): aligned -> allow,
 * useful_tangent -> tangential, risky_tangent -> uncertain (warn), distraction
 * -> block (hard) or uncertain (soft).
 */
export type RelevanceClass =
  | "aligned"
  | "useful_tangent"
  | "risky_tangent"
  | "distraction";

/**
 * Controlled vocabulary derived from the user's goal when a session starts.
 * Adjacent terms raise relevance without guaranteeing an allow. Kept small and
 * conservative to avoid false allows on generic pages.
 */
export interface GoalExpansion {
  primaryTerms: string[];
  adjacentTerms: string[];
  allowedDomains: string[];
  riskyDomains: string[];
  negativeTerms: string[];
}

export type SuggestedAction =
  | "continue"
  | "return_to_last_focused_tab"
  | "ask_user";

export type VerdictSource = "rule" | "local_classifier" | "remote_model";

/**
 * The structured verdict shape shared by local rules, the on-device
 * classifier, and any remote model. `source` is internal metadata so the UI
 * can disclose whether an external call was made.
 */
export interface FocusVerdict {
  verdict: Verdict;
  confidence: number;
  reason: string;
  suggestedAction: SuggestedAction;
  source: VerdictSource;
}

/** Minimal, bounded context extracted from a page for classification. */
export interface PageContext {
  url: string;
  title: string;
  /** Search query when the page is a recognized search results page. */
  searchQuery?: string;
  /** Bounded, de-duplicated headings from the page. */
  headings: string[];
  /** Bounded plain-text summary of visible page content. */
  summary: string;
  /** Canonical URL when present. */
  canonicalUrl?: string;
  /** Lightweight video metadata when the page hosts a video. */
  video?: VideoContext;
}

export interface VideoContext {
  platform: string;
  title?: string;
  channel?: string;
  description?: string;
}

export type ModelProvider = "openai" | "anthropic" | "gemini" | "custom";

export interface AiSettings {
  /** Whether ambiguous cases may escalate to a remote model. */
  escalationEnabled: boolean;
  provider: ModelProvider;
  apiKey: string;
  /** Model identifier, e.g. "gpt-4o-mini". */
  model: string;
  /** Custom OpenAI-compatible base URL when provider is "custom". */
  baseUrl?: string;
}

export interface FocusSession {
  /** The user's declared focus goal (also referred to as the goal). */
  intent: string;
  /** Epoch ms when the session started. */
  startedAt: number;
  /** Epoch ms when the session should end. */
  endsAt: number;
  active: boolean;
  /** How distractions are enforced. Defaults to "hard". */
  mode: SessionMode;
  /** Distinctive terms taken directly from the goal (strongest signal). */
  primaryTerms: string[];
  /** Adjacent/related terms that raise relevance but never auto-allow. */
  adjacentTerms: string[];
  /** Domains that strongly indicate on-task browsing for this goal. */
  allowedDomains: string[];
  /** Domains that are related but easy to lose focus on (mild penalty). */
  riskyDomains: string[];
  /** Terms that signal a distraction even alongside a topic keyword. */
  negativeTerms: string[];
}

/** Record of a page verdict, kept only for the active session. */
export interface VerdictRecord {
  url: string;
  verdict: Verdict;
  source: VerdictSource;
  reason: string;
  at: number;
}

export interface LastFocusedTab {
  tabId: number;
  url: string;
  title: string;
  at: number;
}

/** The full ephemeral session state persisted in extension storage. */
export interface SessionState {
  session: FocusSession | null;
  lastFocusedTab: LastFocusedTab | null;
  /** Bounded cache of recent verdicts keyed by normalized URL. */
  verdictCache: Record<string, VerdictRecord>;
  /**
   * Distinct goal-adjacent (tangential) pages visited since the last on-task
   * page. Used to detect a "rabbit hole" drift. Reset to [] whenever an on-task
   * page is visited or the user acknowledges the drift.
   */
  adjacentPages: string[];
}

export const DEFAULT_AI_SETTINGS: AiSettings = {
  escalationEnabled: false,
  provider: "gemini",
  apiKey: "",
  model: "gemini-3.5-flash",
  baseUrl: "",
};

export const DEFAULT_SESSION_STATE: SessionState = {
  session: null,
  lastFocusedTab: null,
  verdictCache: {},
  adjacentPages: [],
};

/** Confidence threshold below which local decisions may escalate. */
export const ESCALATION_CONFIDENCE_THRESHOLD = 0.6;

/** Maximum number of verdicts retained in the per-session cache. */
export const MAX_VERDICT_CACHE = 100;

/**
 * Number of distinct goal-adjacent pages that, once reached, triggers the
 * "rabbit hole?" nudge. The user has drifted onto neighboring-but-off-goal
 * topics this many times without returning to an on-task page.
 */
export const ADJACENT_STREAK_LIMIT = 3;

/** Upper bound on tracked adjacent pages so ephemeral state stays small. */
export const MAX_ADJACENT_PAGES = 25;
