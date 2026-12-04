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

const probeWinBtn = document.getElementById("probeWinBtn");
const probeStopBtn = document.getElementById("probeStopBtn");
const probeStatus = document.getElementById("probeStatus");
const probeCopyBtn = document.getElementById("probeCopyBtn");
let lastProbeReport = null;

function describeSummary(s) {
  if (!s) return "No measurements recorded.";
  return [
    s.verdict,
    `Posts seen: ${s.totalUnique} (after 1 min: ${s.uniqueAt1Min}, after 3 min: ${s.uniqueAt3Min})`,
    `New in last 2 min: ${s.newInLastTwoMin} · Longest stall: ${s.longestStallSteps} scrolls`,
    `Visible ${s.visibleSec ?? "-"}s, covered ${s.hiddenSec ?? "-"}s · ${s.postsPerVisibleMin ?? "-"} posts per visible minute`,
    `Real post IDs: ${s.realUrns} of ${s.totalUnique}`,
  ].join("\n");
}

async function renderProbe() {
  const { probe, probeProgress } = await chrome.storage.local.get({ probe: null, probeProgress: null });
  const running = probe?.status === "running";
  probeWinBtn.disabled = running;
  probeStopBtn.classList.toggle("hidden", !running);

  if (running) {
    const elapsed = Math.round((Date.now() - probe.startedAt) / 1000);
    const total = Math.round(probe.durationMs / 1000);
    const seen = probeProgress?.summary?.totalUnique ?? 0;
    const paused = probeProgress?.steps?.at(-1)?.vis === "hidden" ? " · PAUSED (window covered)" : "";
    probeStatus.textContent = `Running: ${elapsed}s / ${total}s · ${seen} posts seen so far${paused}`;
    probeCopyBtn.classList.add("hidden");
  } else if (probe?.status === "done") {
    const r = probe.report || {};
    lastProbeReport = r;
    const a = probe.windowInfo?.actual;
    const winLine = a ? `\nWindow: ${a.width}×${a.height} (${a.state}), first opened as ${probe.windowInfo.initial?.state}` : "";
    const header = `Last test (${probe.mode}) ended: ${r.endReason || "done"}${winLine}`;
    probeStatus.textContent = `${header}\n${r.error ? `Error: ${r.error}\n` : ""}${describeSummary(r.summary)}`;
    probeCopyBtn.classList.remove("hidden");
  } else {
    probeStatus.textContent = "";
    probeCopyBtn.classList.add("hidden");
  }
}

async function startProbe(mode) {
  probeWinBtn.disabled = true;
  probeStatus.textContent = "Opening LinkedIn feed...";
  const screenInfo = {
    availLeft: window.screen.availLeft ?? 0,
    availTop: window.screen.availTop ?? 0,
    availWidth: window.screen.availWidth,
    availHeight: window.screen.availHeight,
  };
  const res = await chrome.runtime.sendMessage({ type: "START_PROBE", mode, screen: screenInfo });
  if (!res?.ok) probeStatus.textContent = `Could not start: ${res?.error || "unknown error"}`;
  await renderProbe();
}

probeWinBtn.addEventListener("click", () => startProbe("window"));
probeStopBtn.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "STOP_PROBE" });
  await renderProbe();
});
probeCopyBtn.addEventListener("click", async () => {
  if (!lastProbeReport) return;
  await navigator.clipboard.writeText(JSON.stringify(lastProbeReport, null, 1));
  probeCopyBtn.textContent = "Copied!";
  setTimeout(() => (probeCopyBtn.textContent = "Copy full report"), 1500);
});

async function refresh() {
  const resp = await chrome.runtime.sendMessage({ type: "GET_STATE" });
  render(resp.state, resp.health);
  await renderProbe();
}

setInterval(renderProbe, 1000);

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
