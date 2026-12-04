const backendPill = document.getElementById("backendPill");
const alertBox = document.getElementById("alertBox");
const alertText = document.getElementById("alertText");
const resetBreakerBtn = document.getElementById("resetBreakerBtn");
const autoToggle = document.getElementById("autoToggle");
const nextRunText = document.getElementById("nextRunText");
const lastRunText = document.getElementById("lastRunText");
const runNowBtn = document.getElementById("runNowBtn");
const scanTabBtn = document.getElementById("scanTabBtn");
const statusText = document.getElementById("statusText");
const summaryGrid = document.getElementById("summaryGrid");
const sumNew = document.getElementById("sumNew");
const sumMatched = document.getElementById("sumMatched");
const sumReview = document.getElementById("sumReview");
const sumSynced = document.getElementById("sumSynced");

function formatTime(ts) {
  if (!ts) return "Never";
  return new Date(ts).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function render(state, health) {
  if (health?.ok) {
    const geminiOk = health.data?.gemini_configured;
    backendPill.textContent = geminiOk ? "Backend Ready" : "No Gemini Key";
    backendPill.className = geminiOk ? "pill online" : "pill offline";
  } else {
    backendPill.textContent = "Backend Offline";
    backendPill.className = "pill offline";
  }

  autoToggle.checked = Boolean(state.autoEnabled);
  autoToggle.disabled = Boolean(state.circuitBreakerTripped);
  nextRunText.textContent = state.autoEnabled && state.nextRunAt ? formatTime(state.nextRunAt) : "Off";
  lastRunText.textContent = state.lastRunAt ? formatTime(state.lastRunAt) : "Never";
  statusText.textContent = state.statusText || "Idle";

  runNowBtn.disabled = Boolean(state.isRunning);
  scanTabBtn.disabled = Boolean(state.isRunning);
  runNowBtn.textContent = state.isRunning ? "Scanning LinkedIn..." : "Run Scan Now";

  if (state.circuitBreakerTripped) {
    alertBox.classList.remove("hidden");
    alertText.textContent =
      "Auto-schedule paused because LinkedIn showed a login/security check. Verify LinkedIn in a tab first, then reset.";
  } else {
    alertBox.classList.add("hidden");
  }

  if (state.lastSummary) {
    summaryGrid.classList.remove("hidden");
    sumNew.textContent = state.lastSummary.new_posts ?? 0;
    sumMatched.textContent = state.lastSummary.matched_40k ?? 0;
    sumReview.textContent = state.lastSummary.review_unlisted ?? 0;
    sumSynced.textContent = state.lastSummary.synced_to_sheets ?? 0;
  }
}

async function refresh() {
  const resp = await chrome.runtime.sendMessage({ type: "GET_STATE" });
  render(resp.state, resp.health);
}

autoToggle.addEventListener("change", async () => {
  await chrome.runtime.sendMessage({ type: "TOGGLE_AUTO", enabled: autoToggle.checked });
  await refresh();
});

runNowBtn.addEventListener("click", async () => {
  runNowBtn.disabled = true;
  scanTabBtn.disabled = true;
  runNowBtn.textContent = "Scanning LinkedIn...";
  await chrome.runtime.sendMessage({ type: "RUN_NOW" });
  await refresh();
});

scanTabBtn.addEventListener("click", async () => {
  runNowBtn.disabled = true;
  scanTabBtn.disabled = true;
  scanTabBtn.textContent = "Scanning Tab...";
  await chrome.runtime.sendMessage({ type: "SCAN_CURRENT_TAB" });
  scanTabBtn.textContent = "Scan Current Tab";
  await refresh();
});

resetBreakerBtn.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "RESET_CIRCUIT_BREAKER" });
  await refresh();
});

chrome.storage.onChanged.addListener(() => {
  refresh();
});

refresh();
