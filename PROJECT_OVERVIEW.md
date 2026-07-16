# AI Focus — Project Overview (for humans and AI agents)

This document is the single source of truth for understanding the app and its
architecture so that changes can be made surgically, without reading the entire
codebase. If you change behavior, update the relevant "Where to change things"
entry below.

> The implementation lives entirely under [`extension/`](extension/). There is
> no backend. All application code is TypeScript, bundled with esbuild.

---

## 1. What the app is

AI Focus is a **privacy-preserving Chrome MV3 extension** that helps a user stay
on task. The user declares an **intent** (e.g. "study kafka for backend
interviews") and a **duration**. While the session is active, the extension
evaluates each page the user visits and either allows it, allows it as
tangential learning, or blocks it and offers a way back to the last productive
tab.

Core principles:

- **Local-first.** Almost every decision is made on-device using deterministic
  rules and a lightweight keyword/topic classifier. No network calls by default.
- **Optional AI escalation.** Only ambiguous/low-confidence cases (and appeals)
  may call a remote model, and only if the user enabled it and supplied their
  own API key. The browser talks directly to the provider.
- **No profiling.** State is ephemeral (cleared when the browser closes). No
  browsing history is persisted, and nothing is sent to any first-party server.

---

## 2. Decision pipeline (the heart of the app)

This is the flow you will touch most often. It is orchestrated by the service
worker and implemented across `focus/` and `ai/`.

```mermaid
flowchart TD
  nav[Tab navigation or activation] --> precheck[precheckTab: URL and title only]
  precheck -->|cached verdict| apply[applyVerdict]
  precheck -->|rule allow or block| apply
  precheck -->|inconclusive| wait[Wait for content script]
  wait --> ctx[PAGE_CONTEXT message]
  ctx --> handle[handlePageContext]
  handle -->|cached| apply
  handle --> evaluate[evaluateFocus]
  evaluate --> rules[evaluateRules]
  rules -->|confident| apply
  rules -->|null or weak| classify[classifyLocally]
  classify -->|uncertain or low confidence and AI enabled| remote[callModel]
  classify -->|otherwise| apply
  remote --> apply
  apply -->|allow or tangential| productive[Update lastFocusedTab and cache]
  apply -->|block or uncertain| redirect[Redirect tab to block page]
```

Verdict shape (identical for local and remote), defined in
[`extension/src/core/types.ts`](extension/src/core/types.ts):

```json
{
  "verdict": "allow | tangential | block | uncertain",
  "confidence": 0.0,
  "reason": "short user-facing explanation",
  "suggestedAction": "continue | return_to_last_focused_tab | ask_user",
  "source": "rule | local_classifier | remote_model"
}
```

- `allow` (**ON TASK**) keeps the user on the page and marks it the last
  productive tab.
- `tangential` (**GOAL ADJACENT**) keeps the user on the page but does NOT become
  the last on-task tab. Distinct adjacent pages accumulate in
  `SessionState.adjacentPages`; once `ADJACENT_STREAK_LIMIT` (3) distinct pages
  pile up without an on-task page, the user is redirected to the **rabbit-hole**
  interstitial (block page with `mode=rabbithole`) offering Continue / Edit goal
  / Back to last on-task page.
- `block` (**NOT ON TASK**) redirects to the block page, where the user can
  appeal (argue with the model).
- `uncertain` becomes a **soft** interstitial (block page with "Continue
  anyway"), never a hard block.
- `source` is internal metadata so the UI can disclose whether a remote call was
  used.
- The optional remote model (Gemini by default) is prompted to classify pages as
  ON TASK / GOAL ADJACENT / NOT ON TASK (mapping to `allow`/`tangential`/`block`,
  with `uncertain` reserved for genuine ambiguity).

---

## 3. Directory map

```
extension/
  manifest.json            MV3 manifest (permissions, entry points)
  build.mjs                esbuild build (ESM for SW/UI, IIFE for content script)
  package.json             scripts + dev deps (esbuild, vitest, typescript, types)
  tsconfig.json            strict TS config
  src/
    core/                  Pure, chrome-free logic (safe to unit test)
      types.ts             Shared types, defaults, thresholds, constants
      messages.ts          RuntimeMessage union + response types
      url.ts               hostname/normalize/isSystemUrl/extractSearchQuery
      text.ts              tokenize/keywords/overlapScore/clampText + STOP_WORDS
      session.ts           Pure session-state transforms (start/stop/cache/tab)
      storage.ts           chrome.storage wrappers (session + local)
    focus/
      localRules.ts        Deterministic instant decisions (domains, search)
      localClassifier.ts   Keyword/topic-overlap classifier + SEMANTIC_GROUPS
      focusEvaluator.ts    Orchestrates rules -> classifier -> escalation
    ai/
      modelAdapter.ts      Optional remote providers + prompt + response parsing
    content/
      pageExtractor.ts     Content script: bounded, visible-text extraction
    background/
      serviceWorker.ts     Orchestration hub: tabs, nav, messages, blocking
    ui/
      popup/               Start/stop session, timer, mode badge
      options/             AI + privacy settings
      blockPage/           Block/interstitial: return, stop, continue, appeal
  test/                    Vitest unit tests mirroring src/ structure
  dist/                    Build output (load this as an unpacked extension)
```

**Layering rule:** `core/` and `focus/` and the parsing/prompt parts of `ai/`
must stay free of `chrome.*` so they remain unit-testable. Anything touching
`chrome.*` belongs in `serviceWorker.ts`, `storage.ts`, the content script, or
UI scripts.

---

## 4. Runtime components

### Service worker — [`background/serviceWorker.ts`](extension/src/background/serviceWorker.ts)
- Listens to `webNavigation.onCommitted`, `tabs.onActivated`, `tabs.onUpdated`
  to run `precheckTab` (URL/title only, fast path).
- Handles all `chrome.runtime` messages (see contracts below).
- `handlePageContext` runs the full `evaluateFocus` with extracted content.
- `applyVerdict` either marks the tab productive (updates `lastFocusedTab` +
  verdict cache) or redirects to the block page.
- Manages session lifecycle and an `alarms`-based tick that ends expired
  sessions.
- On `START_SESSION`, it prechecks the active tab AND requests a fresh
  `EXTRACT_PAGE_CONTEXT` snapshot so the current page is evaluated immediately.

### Content script — [`content/pageExtractor.ts`](extension/src/content/pageExtractor.ts)
- Runs at `document_idle` on all URLs.
- Builds a **bounded, visible-text-only** `PageContext` (title, headings,
  summary via a `TreeWalker` that skips scripts/forms/nav/footer/hidden nodes,
  canonical URL, search query, and lightweight video metadata).
- Sends `PAGE_CONTEXT` on load and on SPA URL changes; also answers
  `EXTRACT_PAGE_CONTEXT` on demand.

### UI pages — [`ui/`](extension/src/ui/)
- `popup`: declare intent + duration, start/stop, live timer, local-only vs
  AI-escalation badge.
- `options`: toggle escalation, choose provider/model/base URL, enter API key,
  clear all data/keys, privacy explainer.
- `blockPage`: shows reason + source, and actions RETURN_TO_LAST_TAB,
  STOP_SESSION, FORCE_ALLOW (soft only), APPEAL.

---

## 5. Message contracts — [`core/messages.ts`](extension/src/core/messages.ts)

All cross-context communication uses `chrome.runtime` messaging with the
`RuntimeMessage` union. Keep this union and the service worker's `switch` in
sync when adding a message.

| Message | From → To | Purpose |
| --- | --- | --- |
| `PAGE_CONTEXT` | content → SW | Deliver extracted context for evaluation |
| `EXTRACT_PAGE_CONTEXT` | SW → content | Request a fresh snapshot (returns `PageContextResponse`) |
| `START_SESSION` / `STOP_SESSION` | popup → SW | Session lifecycle |
| `GET_STATE` | popup → SW | Returns `StateResponse` (state + timeRemainingMs) |
| `GET_SETTINGS` / `SAVE_SETTINGS` | options/popup → SW | AI settings |
| `CLEAR_ALL` | options → SW | Wipe state + settings + keys |
| `RETURN_TO_LAST_TAB` | block → SW | Go back to last productive tab |
| `FORCE_ALLOW` | block → SW | Override a soft interstitial (records allow) |
| `APPEAL` | block → SW | Re-evaluate with a user reason (`AppealResponse`) |

---

## 6. State & storage — [`core/session.ts`](extension/src/core/session.ts), [`core/storage.ts`](extension/src/core/storage.ts)

- `SessionState` = `{ session, lastFocusedTab, verdictCache }`.
- Session state and blocked-page contexts live in **`chrome.storage.session`**
  (ephemeral, survives SW restarts, cleared on browser close).
- AI settings (including the optional API key) live in **`chrome.storage.local`**
  so they persist. **Never** use `chrome.storage.sync`.
- `verdictCache` is bounded (`MAX_VERDICT_CACHE`) and keyed by normalized URL.
  `uncertain` verdicts are intentionally not cached so they can be re-resolved.

---

## 7. Optional AI escalation — [`ai/modelAdapter.ts`](extension/src/ai/modelAdapter.ts)

- Providers: `openai`, `anthropic`, `gemini`, and `custom` (OpenAI-compatible,
  including local endpoints via base URL).
- `isEscalationConfigured` gates all remote calls (needs `escalationEnabled` +
  non-empty `apiKey`).
- `shouldEscalate` decides when a local verdict is weak enough to escalate
  (`uncertain` OR `confidence < ESCALATION_CONFIDENCE_THRESHOLD`).
- `callModel` never throws and returns `null` on any failure; callers then fall
  back to the local verdict / soft interstitial.
- `parseModelVerdict` tolerates prose/code-fenced JSON and validates the shape.
- `buildPrompt` sends the **minimum** context: intent, minutes left, URL, title,
  search query, headings, short summary, video metadata, and appeal reason.
- **Gemini uses the current Interactions API** (`POST /v1beta/interactions`,
  `Api-Revision` header, `x-goog-api-key`), not the legacy `generateContent`
  endpoint. It requests **structured output** (`response_format` with the
  `VERDICT_SCHEMA` enum) so the JSON verdict is schema-valid, and sends
  `store: false` so page content is **not retained** on Google's servers
  (privacy). Response text is read from the trailing `model_output` step via
  `extractInteractionText`. Default model: `gemini-3.5-flash`. OpenAI/Anthropic/
  custom still use their chat-completions/messages endpoints.

---

## 8. Build, test, and dev workflow

Run all commands from `extension/` (or use `--prefix "extension"`).

```bash
npm install          # install dev deps
npm run build        # bundle to dist/ (load dist/ as an unpacked extension)
npm run watch        # rebuild on change
npm run typecheck    # tsc --noEmit (strict)
npm test             # vitest run (unit tests in test/)
```

Load in Chrome: `chrome://extensions` → enable Developer mode → "Load unpacked"
→ select `extension/dist`. After code changes, run `npm run build` and reload the
extension.

**Definition of done for any change:** `npm run typecheck`, `npm test`, and
`npm run build` all pass, and lints are clean.

---

## 9. Where to change things (cookbook)

Make the smallest change in the lowest-appropriate layer, then add/adjust a test.

- **Block or allow a specific domain outright** → edit `DISTRACTING_DOMAINS` /
  `PRODUCTIVE_DOMAINS` in [`focus/localRules.ts`](extension/src/focus/localRules.ts).
- **Treat a homepage as a search launchpad** → `SEARCH_SURFACE_DOMAINS` /
  `isSearchLandingPage` in `focus/localRules.ts`.
- **Improve topical recall (e.g. add a subject vocabulary)** → add a group to
  `SEMANTIC_GROUPS` in
  [`focus/localClassifier.ts`](extension/src/focus/localClassifier.ts).
- **Goal expansion / semantic whitelist** → the goal-to-terms mapping lives in
  `TOPICS`/`GLOBAL_*` in
  [`focus/goalExpansion.ts`](extension/src/focus/goalExpansion.ts). The relevance
  scoring, four-band classification (`aligned`/`useful_tangent`/`risky_tangent`/
  `distraction`), verdict mapping, and sensitive-domain list live in
  [`focus/semanticRelevance.ts`](extension/src/focus/semanticRelevance.ts). Terms
  are generated on `START_SESSION` and stored on the session (`primaryTerms`,
  `adjacentTerms`, `allowedDomains`, `riskyDomains`, `negativeTerms`, `mode`).
  The evaluator uses term scoring whenever the session has expansion terms and
  falls back to the keyword classifier otherwise. The "This is related" appeal
  teaches a term into the session and a persistent `adjacentWhitelist`.
- **Tune allow/tangential/block/uncertain sensitivity** → thresholds
  `ALLOW_MIN`, `TANGENTIAL_MIN`, `UNCERTAIN_MIN` and the scoring in
  `alignmentScore` (`focus/localClassifier.ts`).
- **Change when AI is called** → `shouldEscalate` /
  `ESCALATION_CONFIDENCE_THRESHOLD` (`ai/modelAdapter.ts`, `core/types.ts`).
- **Add a model provider** → extend `ModelProvider` (`core/types.ts`) and
  `buildProviderRequest` (`ai/modelAdapter.ts`), and the provider `<select>` in
  `ui/options/options.html`.
- **Change what is extracted / tighten privacy** → `buildContext` and helpers in
  [`content/pageExtractor.ts`](extension/src/content/pageExtractor.ts) and the
  prompt in `buildPrompt` (`ai/modelAdapter.ts`).
- **Change blocking/return/appeal UX** → `ui/blockPage/*` plus the corresponding
  handlers in `serviceWorker.ts`.
- **Tune the "rabbit hole" drift nudge** → `ADJACENT_STREAK_LIMIT` /
  `MAX_ADJACENT_PAGES` in `core/types.ts`; the streak transforms
  (`recordAdjacentPage`/`adjacentPageCount`/`resetAdjacentPages`) in
  `core/session.ts`; the `tangential` branch of `applyVerdict` and
  `redirectToRabbitHole` in `serviceWorker.ts`; the `mode=rabbithole` rendering
  in `ui/blockPage/*`.
- **Change the mid-session goal edit** → `updateSessionGoal` in `core/session.ts`
  and `handleEditGoal` (`EDIT_GOAL` message) in `serviceWorker.ts`.
- **Add a new message** → update `RuntimeMessage` (+ response type) in
  `core/messages.ts` and the `switch` in `serviceWorker.ts`.
- **Change session timing / caching** → pure helpers in `core/session.ts`.

---

## 10. Known limitations & gotchas

- **The "classifier" is keyword/topic overlap, not an ML model.** It has limited
  semantic understanding. Broad vocabulary groups (e.g. a generic "backend"
  group) can cause **false allows** on generic software/career pages. Prefer
  making distinctive intent terms (e.g. `kafka`) carry more weight than generic
  context terms rather than widening groups.
- **MV3 service workers are ephemeral.** Never keep long-lived in-memory state;
  always read/write via `storage.ts`.
- **Content scripts cannot be ES modules.** The build emits the content script as
  IIFE; keep imports bundler-friendly.
- **Remote calls may hit provider CORS/browser restrictions** depending on
  provider; the custom/local base URL path exists for this reason.
- **Sensitive pages:** extraction is bounded and visible-text only, but be
  conservative when expanding what is captured or sent.
- **Do not edit** `.cursor/plans/*.plan.md` as part of feature work.

---

## 11. Conventions

- Strict TypeScript; keep `core/`, `focus/`, and AI parsing/prompt logic
  `chrome`-free.
- Add a Vitest test under `test/` mirroring the `src/` path for any logic change
  in rules, classifier, parsing, or session state.
- Keep verdict `reason` strings short and user-facing (they appear in the UI).
- Comments should explain intent/trade-offs, not narrate the code.
