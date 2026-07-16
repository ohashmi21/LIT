// Message contracts exchanged between the content script, UI pages, and the
// service worker via chrome.runtime messaging.

import type {
  AiSettings,
  FocusVerdict,
  PageContext,
  SessionState,
} from "./types";

export type RuntimeMessage =
  | { type: "PAGE_CONTEXT"; context: PageContext }
  | { type: "EXTRACT_PAGE_CONTEXT" }
  | { type: "START_SESSION"; intent: string; durationMinutes: number }
  | { type: "STOP_SESSION" }
  | { type: "GET_STATE" }
  | { type: "GET_SETTINGS" }
  | { type: "SAVE_SETTINGS"; settings: AiSettings }
  | { type: "CLEAR_ALL" }
  | { type: "RETURN_TO_LAST_TAB" }
  | { type: "FORCE_ALLOW"; url: string }
  | { type: "EDIT_GOAL"; intent: string; url: string }
  | { type: "APPEAL"; url: string; reason: string };

export interface StateResponse {
  state: SessionState;
  timeRemainingMs: number | null;
}

export interface PageContextResponse {
  context: PageContext;
}

export interface AppealResponse {
  verdict: FocusVerdict;
  granted: boolean;
}

export interface SettingsResponse {
  settings: AiSettings;
}

export interface AckResponse {
  ok: boolean;
  error?: string;
}
