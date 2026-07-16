// Block / interstitial page. Explains why a page was blocked and offers the
// user actions: return to the last productive tab, stop the session, continue
// anyway (soft interstitials only), or appeal for re-evaluation.

import type {
  AckResponse,
  AppealResponse,
  RuntimeMessage,
} from "../../core/messages";

function $<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element: ${id}`);
  return el as T;
}

async function send<T>(message: RuntimeMessage): Promise<T> {
  return (await chrome.runtime.sendMessage(message)) as T;
}

const params = new URLSearchParams(location.search);
const blockedUrl = params.get("url") ?? "";
const blockedTitle = params.get("title") ?? "";
const reason = params.get("reason") ?? "This page seems off track.";
const verdict = params.get("verdict") ?? "block";
const source = params.get("source") ?? "local_classifier";
const intent = params.get("intent") ?? "";
const mode = params.get("mode") ?? "block";
const isRabbitHole = mode === "rabbithole";
const isSoft = params.get("soft") === "1";

const heading = $("heading");
const icon = $("icon");
const reasonEl = $("reason");
const intentEl = $("intent");
const pageEl = $("page");
const sourceBadge = $("source-badge");
const returnBtn = $<HTMLButtonElement>("return-btn");
const continueBtn = $<HTMLButtonElement>("continue-btn");
const stopBtn = $<HTMLButtonElement>("stop-btn");
const editGoalBtn = $<HTMLButtonElement>("edit-goal-btn");
const editGoalForm = $("edit-goal-form");
const editGoalInput = $<HTMLInputElement>("edit-goal-input");
const editGoalSave = $<HTMLButtonElement>("edit-goal-save");
const editGoalResult = $("edit-goal-result");
const appealSection = $("appeal-section");
const appealReason = $<HTMLTextAreaElement>("appeal-reason");
const appealBtn = $<HTMLButtonElement>("appeal-btn");
const appealResult = $("appeal-result");

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

/** Human-readable label for which engine produced a verdict. */
function sourceLabel(verdictSource: string): string {
  if (verdictSource === "remote_model") return "decided by your AI provider";
  if (verdictSource === "rule") return "decided locally (rule)";
  return "decided locally";
}

function render(): void {
  if (isRabbitHole) {
    heading.textContent = "Heading down a rabbit hole?";
    icon.innerHTML = "&#128373;"; // detective
  } else {
    heading.textContent = isSoft ? "Not sure this fits" : "Off track?";
    icon.innerHTML = isSoft ? "&#63;" : "&#9210;";
  }
  reasonEl.textContent = reason;
  intentEl.textContent = intent || "(no active focus)";
  pageEl.textContent = blockedTitle ? `${blockedTitle} - ${hostOf(blockedUrl)}` : hostOf(blockedUrl);

  const decidedByAi = source === "remote_model";
  sourceBadge.textContent = sourceLabel(source);
  sourceBadge.classList.toggle("ai", decidedByAi);

  if (isRabbitHole) {
    // Drift nudge: these pages ARE related, so no appeal is needed. Offer the
    // three deliberate choices instead.
    returnBtn.textContent = "Back to my last on-task page";
    continueBtn.textContent = "Keep going anyway";
    continueBtn.hidden = false;
    editGoalBtn.hidden = false;
    appealSection.hidden = true;
    editGoalInput.value = intent;
  } else {
    continueBtn.hidden = !isSoft;
    editGoalBtn.hidden = true;
    appealSection.hidden = false;
  }
  void verdict;
}

returnBtn.addEventListener("click", async () => {
  const res = await send<AckResponse>({ type: "RETURN_TO_LAST_TAB" });
  if (!res.ok) {
    returnBtn.textContent = res.error ?? "No productive tab found";
    returnBtn.disabled = true;
  }
});

continueBtn.addEventListener("click", async () => {
  await send<AckResponse>({ type: "FORCE_ALLOW", url: blockedUrl });
});

editGoalBtn.addEventListener("click", () => {
  const opening = editGoalForm.hidden;
  editGoalForm.hidden = !opening;
  if (opening) editGoalInput.focus();
});

editGoalSave.addEventListener("click", async () => {
  const nextIntent = editGoalInput.value.trim();
  editGoalResult.hidden = true;
  if (!nextIntent) {
    editGoalResult.textContent = "Please enter a goal.";
    editGoalResult.className = "appeal-result denied";
    editGoalResult.hidden = false;
    return;
  }
  editGoalSave.disabled = true;
  editGoalSave.textContent = "Saving...";
  const res = await send<AckResponse>({
    type: "EDIT_GOAL",
    intent: nextIntent,
    url: blockedUrl,
  });
  if (res.ok) {
    editGoalResult.textContent = "Goal updated. Reloading...";
    editGoalResult.className = "appeal-result ok";
    editGoalResult.hidden = false;
    window.setTimeout(() => {
      if (blockedUrl) location.href = blockedUrl;
    }, 600);
  } else {
    editGoalSave.disabled = false;
    editGoalSave.textContent = "Save goal & reload";
    editGoalResult.textContent = res.error ?? "Could not update the goal.";
    editGoalResult.className = "appeal-result denied";
    editGoalResult.hidden = false;
  }
});

editGoalInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") editGoalSave.click();
});

stopBtn.addEventListener("click", async () => {
  await send<AckResponse>({ type: "STOP_SESSION" });
  if (blockedUrl) location.href = blockedUrl;
});

appealBtn.addEventListener("click", async () => {
  const text = appealReason.value.trim();
  appealResult.hidden = true;
  if (!text) {
    appealResult.textContent = "Please explain how this helps your goal.";
    appealResult.className = "appeal-result denied";
    appealResult.hidden = false;
    return;
  }
  appealBtn.disabled = true;
  appealBtn.textContent = "Re-evaluating...";
  const res = await send<AppealResponse>({
    type: "APPEAL",
    url: blockedUrl,
    reason: text,
  });
  appealBtn.disabled = false;
  appealBtn.textContent = "Submit";

  const decidedBy = sourceLabel(res.verdict.source);
  if (res.granted) {
    appealResult.textContent = `Appeal granted (${decidedBy}). Taking you back...`;
    appealResult.className = "appeal-result ok";
    appealResult.hidden = false;
    // The worker navigates the tab; this is a fallback.
    window.setTimeout(() => {
      if (blockedUrl) location.href = blockedUrl;
    }, 800);
  } else {
    appealResult.textContent = `Appeal denied (${decidedBy}): ${res.verdict.reason}`;
    appealResult.className = "appeal-result denied";
    appealResult.hidden = false;
  }
});

render();
