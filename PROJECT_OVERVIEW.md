# AI Focus — Project Overview (for humans and AI agents)

This document is the single source of truth for understanding the app so changes
can be made surgically. Prefer reading this over scanning the whole tree. If you
change behavior, update the matching section below (especially "Where to change
things").

> All implementation lives under [`extension/`](extension/). There is **no
> backend**. Application code is TypeScript, bundled with esbuild. Load
> `extension/dist` as an unpacked Chrome extension.

---

## 1. What the app is

**AI Focus** is a privacy-preserving **Chrome MV3** extension that helps a user
stay on task. The user declares an **intent** (e.g. "study kafka for backend
interviews") and a **duration**. While the session is active, the extension
evaluates each page and either:

- **allows** it (on task),
- **allows it as tangential** (goal-adjacent),
- **blocks** it and offers a way back to the last productive tab, or
- shows a **soft interstitial** when confidence is low (`uncertain`).

### Core principles

| Principle | What it means in code |
| --- | --- |
| **Local-first** | Almost every decision uses deterministic rules + keyword/topic scoring. No network by default (`escalationEnabled: false`). |
| **Optional AI escalation** | Only ambiguous/low-confidence cases (and appeals) may call a remote model, and only if the user enabled it and supplied their own API key. The browser talks directly to the provider. |
| **No profiling / no first-party server** | Browsing state is ephemeral (`chrome.storage.session`, cleared when the browser closes). Never use `chrome.storage.sync`. |
| **Bounded extraction** | Content script captures visible text only, with hard caps. Sensitive domains skip body text and remote calls. |

---

## 2. Decision pipeline (the heart of the app)

Orchestrated by the service worker; implemented across `focus/` and `ai/`.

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
  rules -->|null or weak| local{Session has expansion terms?}
  local -->|yes| terms[classifyWithTerms / semanticRelevance]
  local -->|no| kw[classifyLocally]
  terms --> escalate{Appeal or shouldEscalate?}
  kw --> escalate
  escalate -->|yes and AI configured and not sensitive| remote[callModel]
  escalate -->|no| apply
  remote --> apply
  apply -->|allow| productive[Reset adjacent + mark lastFocusedTab + cache]
  apply -->|tangential| adj[Record adjacent page]
  adj -->|streak >= 3| rabbit[Redirect rabbit-hole interstitial]
  adj -->|under limit| stay[Stay on page]
  apply -->|block or uncertain| redirect[Redirect to block page]
```

### Verdict shape

Defined in [`extension/src/core/types.ts`](extension/src/core/types.ts). Identical
for local and remote sources:

```json
{
  "verdict": "allow | tangential | block | uncertain",
  "confidence": 0.0,
  "reason": "short user-facing explanation",
  "suggestedAction": "continue | return_to_last_focused_tab | ask_user",
  "source": "rule | local_classifier | remote_model"
}
```

| Verdict | UX meaning | Side effects |
| --- | --- | --- |
| `allow` | **ON TASK** | Stay; becomes `lastFocusedTab`; resets adjacent streak; cached |
| `tangential` | **GOAL ADJACENT** | Stay; does **not** become last on-task tab; accumulates in `adjacentPages` |
| `block` | **NOT ON TASK** | Hard redirect to block page; appeal available |
| `uncertain` | Ambiguous | Soft interstitial (`soft=1`, "Continue anyway"); **not cached** |

### `evaluateFocus` order

[`extension/src/focus/focusEvaluator.ts`](extension/src/focus/focusEvaluator.ts):

1. **`evaluateRules`** — skipped on appeal. Instant domain/search decisions.
2. **Local classify** — if session has `primaryTerms` / `adjacentTerms`, use
   **`classifyWithTerms`** (semantic whitelist). Else **`classifyLocally`**
   (keyword overlap).
3. **Remote** — if appeal or `shouldEscalate(local)`, AI configured, and host is
   not sensitive → **`callModel`**. Failures return `null`; keep local verdict.
4. **Appeal fallback** — if still not allowed but page shares a goal/primary
   token and has no negative matches → synthetic `tangential` (confidence 0.55).

---

## 3. Directory map

```
extension/
  manifest.json            MV3 manifest (permissions, entry points)
  build.mjs                esbuild (ESM for SW/UI, IIFE for content script)
  package.json             scripts + dev deps (esbuild, vitest, typescript)
  tsconfig.json            strict TS
  src/
    core/                  Pure, chrome-free logic (unit-testable)
      types.ts             Types, defaults, thresholds, constants
      messages.ts          RuntimeMessage union + response types
      url.ts               hostname / normalize / isSystemUrl / search query
      text.ts              tokenize / keywords / overlapScore / STOP_WORDS
      session.ts           Pure session transforms (start/stop/cache/adjacent)
      storage.ts           chrome.storage wrappers (session + local)
    focus/
      localRules.ts        Deterministic instant decisions (domains, search)
      localClassifier.ts   Keyword/topic-overlap classifier + SEMANTIC_GROUPS
      goalExpansion.ts     Goal → primary/adjacent/negative terms + domains
      semanticRelevance.ts Four-band scorer (aligned → distraction) → verdict
      focusEvaluator.ts    Orchestrates rules → local → escalation → appeal
    ai/
      modelAdapter.ts      Optional remote providers + prompt + parsing
    content/
      pageExtractor.ts     Bounded, visible-text PageContext extraction
    background/
      serviceWorker.ts     Hub: tabs, nav, messages, blocking, rabbit-hole
    ui/
      popup/               Start/stop session, timer, mode badge
      options/             AI + privacy settings, clear all
      blockPage/           Block / soft / rabbit-hole interstitial
  test/                    Vitest tests mirroring src/ structure
  dist/                    Build output (load as unpacked extension)
```

**Layering rule:** `core/`, `focus/`, and the parsing/prompt parts of `ai/` must
stay free of `chrome.*` so they remain unit-testable. Anything touching
`chrome.*` belongs in `serviceWorker.ts`, `storage.ts`, the content script, or
UI scripts.

---

## 4. Runtime components

### Service worker — `background/serviceWorker.ts`

- Listens to `webNavigation.onCommitted`, `tabs.onActivated`, `tabs.onUpdated`
  → `precheckTab` (URL/title fast path).
- Handles all `chrome.runtime` messages (see §5).
- `handlePageContext` → full `evaluateFocus` with extracted content.
- `applyVerdict` → productive mark, adjacent streak / rabbit-hole, or block redirect.
- Session lifecycle + `alarms` tick (`focus-tick`, every 1 min) ends expired sessions.
- On `START_SESSION`: expand goal, merge whitelist into `adjacentTerms`, precheck
  active tab, and request a fresh `EXTRACT_PAGE_CONTEXT`.

### Content script — `content/pageExtractor.ts`

- Runs at `document_idle` on all URLs.
- Builds bounded, visible-text-only `PageContext` (title, headings, summary via
  `TreeWalker` skipping scripts/forms/nav/footer/hidden nodes, canonical URL,
  search query, lightweight video metadata).
- Sends `PAGE_CONTEXT` on load and SPA URL changes; answers `EXTRACT_PAGE_CONTEXT`.

### UI — `ui/`

| Page | Job |
| --- | --- |
| `popup` | Intent + duration, start/stop, live timer, local-only vs AI badge |
| `options` | Toggle escalation, provider/model/base URL, API key, clear all, privacy copy |
| `blockPage` | Reason + source; RETURN / STOP / FORCE_ALLOW (soft) / APPEAL / EDIT_GOAL (rabbit-hole) |

---

## 5. Message contracts — `core/messages.ts`

All cross-context communication uses `chrome.runtime` messaging with the
`RuntimeMessage` union. Keep this union and the service worker `switch` in sync.

| Message | From → To | Purpose |
| --- | --- | --- |
| `PAGE_CONTEXT` | content → SW | Deliver extracted context |
| `EXTRACT_PAGE_CONTEXT` | SW → content | Fresh snapshot (`PageContextResponse`) |
| `START_SESSION` | popup → SW | `intent`, `durationMinutes` |
| `STOP_SESSION` | popup/block → SW | End session |
| `GET_STATE` | popup → SW | `StateResponse` (state + `timeRemainingMs`) |
| `GET_SETTINGS` / `SAVE_SETTINGS` | options/popup → SW | AI settings |
| `CLEAR_ALL` | options → SW | Wipe state + settings + keys + whitelist |
| `RETURN_TO_LAST_TAB` | block → SW | Navigate to last productive tab |
| `FORCE_ALLOW` | block → SW | Override soft interstitial; records allow; resets adjacent |
| `EDIT_GOAL` | block (rabbit-hole) → SW | Mid-session goal change; keeps timer; clears cache/adjacent |
| `APPEAL` | block → SW | Re-evaluate with user reason (`AppealResponse`) |

---

## 6. State & storage

### `SessionState` (`chrome.storage.session` key `focusState`)

```ts
{
  session: FocusSession | null,      // intent, endsAt, mode, expansion terms…
  lastFocusedTab: LastFocusedTab | null,
  verdictCache: Record<string, VerdictRecord>,  // max MAX_VERDICT_CACHE
  adjacentPages: string[],           // distinct tangential URLs since last allow
}
```

| Key | Store | Contents |
| --- | --- | --- |
| `focusState` | **session** | Full `SessionState` (ephemeral) |
| `blockedContexts` | **session** | URL → `PageContext` for appeals (max 10) |
| `aiSettings` | **local** | Provider, model, API key, escalation flag |
| `adjacentWhitelist` | **local** | Terms taught via "This is related" (max 100) |

- `uncertain` verdicts are **not** cached so they can be re-resolved.
- **Never** use `chrome.storage.sync`.

### Soft vs hard (two concepts — do not confuse)

1. **`SessionMode` on `FocusSession`** (`"soft" | "hard"`): in
   `semanticRelevance`, a `distraction` becomes `block` (hard) or `uncertain`
   (soft). Default is `"hard"`. **Today the popup does not pass `mode` on
   `START_SESSION`, so runtime sessions are always hard** unless state is
   written another way.
2. **Block-page soft interstitial** (`?soft=1`): used for `uncertain` verdicts
   and rabbit-hole; shows "Continue anyway" → `FORCE_ALLOW`.

---

## 7. Goal expansion & semantic whitelist

On `START_SESSION` / `EDIT_GOAL`:

1. [`expandGoal`](extension/src/focus/goalExpansion.ts) builds `primaryTerms`,
   `adjacentTerms`, `allowedDomains`, `riskyDomains`, `negativeTerms`.
2. Persistent `adjacentWhitelist` is merged into **`adjacentTerms`**.
3. Terms are stored on the session; the evaluator prefers term scoring when
   present, else falls back to the keyword classifier.

### Scoring bands (`semanticRelevance.ts`)

| Score | Class | Typical verdict |
| --- | --- | --- |
| ≥ 4 | `aligned` | `allow` |
| ≥ 2 | `useful_tangent` | `tangential` |
| ≥ 0.5 | `risky_tangent` | `uncertain` |
| else | `distraction` | `block` (hard) / `uncertain` (soft) |

Weights (approx.): primary `+3`, adjacent `+1.5`, allowed domain `+2`, risky
domain `-1`, negative term `-3`.

### Rabbit-hole drift

- After `ADJACENT_STREAK_LIMIT` (**3**) distinct tangential pages without an
  `allow`, redirect to block page with `mode=rabbithole`.
- UI: Continue / Edit goal / Back to last on-task. **No appeal section.**
- Helpers: `recordAdjacentPage` / `adjacentPageCount` / `resetAdjacentPages` in
  `core/session.ts`.

### Appeal teaching

1. User argues "This is related" → `APPEAL`.
2. Rules skipped; full re-eval with `appealReason`.
3. If granted (`allow` or `tangential`):
   - `extractLearnedTerms` → up to 3 new tokens
   - **`addPrimaryTerm`** on the **current** session
   - **`addToWhitelist`** → future sessions load those terms as **adjacent**

---

## 8. Optional AI escalation — `ai/modelAdapter.ts`

| Provider | How |
| --- | --- |
| `gemini` (default) | Interactions API: `POST /v1beta/interactions`, `x-goog-api-key`, `Api-Revision`, structured `response_format`, `store: false` |
| `openai` / `custom` | Chat completions (`custom` uses `baseUrl`) |
| `anthropic` | `/v1/messages` + browser-access header |

- Default model: `gemini-3.5-flash`.
- Gates: `isEscalationConfigured`, `shouldEscalate` (`uncertain` OR
  `confidence < ESCALATION_CONFIDENCE_THRESHOLD` which is **0.6**).
- `callModel` never throws; 12s abort; returns `null` on failure.
- Prompt sends minimum context: intent, minutes left, URL, title, search query,
  headings, short summary, video metadata, appeal reason.

---

## 9. Important constants

| Constant | Value | Where |
| --- | --- | --- |
| `ESCALATION_CONFIDENCE_THRESHOLD` | `0.6` | `core/types.ts` |
| `MAX_VERDICT_CACHE` | `100` | `core/types.ts` |
| `ADJACENT_STREAK_LIMIT` | `3` | `core/types.ts` |
| `MAX_ADJACENT_PAGES` | `25` | `core/types.ts` |
| Classifier bands | allow ≥0.5 / tangential ≥0.3 / uncertain ≥0.15 | `localClassifier.ts` |
| Semantic bands | aligned ≥4 / useful ≥2 / risky ≥0.5 | `semanticRelevance.ts` |
| Blocked context cap | 10 | `storage.ts` |
| Whitelist cap | 100 | `storage.ts` |
| Model timeout | 12s | `modelAdapter.ts` |

---

## 10. Build, test, and definition of done

Run from `extension/` (or `npm --prefix extension …`):

```bash
npm install
npm run build        # → dist/ (load unpacked)
npm run watch
npm run typecheck    # tsc --noEmit
npm test             # vitest run
```

Chrome: `chrome://extensions` → Developer mode → Load unpacked →
`extension/dist`. After code changes: rebuild + reload the extension.

**Definition of done:** `npm run typecheck`, `npm test`, and `npm run build`
all pass; lints clean; update this overview if behavior or contracts changed.

---

## 11. Where to change things (cookbook)

Make the smallest change in the lowest-appropriate layer, then add/adjust a test.

| Goal | Where |
| --- | --- |
| Block/allow a domain outright | `DISTRACTING_DOMAINS` / `PRODUCTIVE_DOMAINS` in `focus/localRules.ts` |
| Treat homepage as search launchpad | `SEARCH_SURFACE_DOMAINS` / `isSearchLandingPage` in `localRules.ts` |
| Improve topical recall | `SEMANTIC_GROUPS` in `focus/localClassifier.ts` |
| Goal → vocabulary mapping | `TOPICS` / `GLOBAL_*` in `focus/goalExpansion.ts` |
| Relevance scoring / bands / sensitive domains | `focus/semanticRelevance.ts` |
| Keyword allow/tangential/uncertain sensitivity | `ALLOW_MIN` / `TANGENTIAL_MIN` / `UNCERTAIN_MIN` + `alignmentScore` in `localClassifier.ts` |
| When AI is called | `shouldEscalate` / `ESCALATION_CONFIDENCE_THRESHOLD` |
| Add a model provider | `ModelProvider` in `types.ts`, `buildProviderRequest` in `modelAdapter.ts`, provider `<select>` in `ui/options/options.html` |
| What is extracted / privacy | `buildContext` in `pageExtractor.ts`, `buildPrompt` in `modelAdapter.ts` |
| Block / return / appeal UX | `ui/blockPage/*` + handlers in `serviceWorker.ts` |
| Rabbit-hole streak | `ADJACENT_STREAK_LIMIT` / session helpers / `applyVerdict` / `redirectToRabbitHole` / `mode=rabbithole` UI |
| Mid-session goal edit | `updateSessionGoal` in `session.ts`, `handleEditGoal` / `EDIT_GOAL` in `serviceWorker.ts` |
| New message | `RuntimeMessage` (+ response) in `messages.ts` + `switch` in `serviceWorker.ts` |
| Session timing / caching | Pure helpers in `core/session.ts` |

---

## 12. Known limitations & gotchas

- **The "classifier" is keyword/topic overlap, not an ML model.** Broad
  vocabulary groups (e.g. generic "backend") can false-allow generic career
  pages. Prefer distinctive intent terms over widening groups.
- **MV3 service workers are ephemeral.** Never keep long-lived in-memory state;
  always read/write via `storage.ts`.
- **Content scripts cannot be ES modules.** Build emits IIFE; keep imports
  bundler-friendly.
- **Remote calls may hit provider CORS** depending on provider; `custom` /
  local base URL exists for that.
- **Sensitive pages:** extraction is bounded; stay conservative when expanding
  what is captured or sent.
- **Tangential pages never become `lastFocusedTab`.** Only `allow` does.
- **Appeal teaching split:** granted terms become **primary** for the rest of
  the current session, but whitelist reloads as **adjacent** next session.
- **`SessionMode` soft is not wired in the popup yet** — sessions start hard.
- **Do not edit** `.cursor/plans/*.plan.md` as part of feature work.

---

## 13. Conventions for agents

- Strict TypeScript; keep `core/`, `focus/`, and AI parse/prompt logic
  `chrome`-free.
- Add a Vitest test under `test/` mirroring the `src/` path for any logic
  change in rules, classifier, semantic scoring, parsing, or session state.
- Keep verdict `reason` strings short and user-facing (they appear in the UI).
- Comments explain intent/trade-offs, not narration.
- After behavior or contract changes, update **this file**.
