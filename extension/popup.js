const $ = (id) => document.getElementById(id);
const backendPill = $("backendPill");
const alertBox = $("alertBox");
const alertText = $("alertText");
const resetBreakerBtn = $("resetBreakerBtn");
const autoToggle = $("autoToggle");
const nextRunText = $("nextRunText");
const lastRunText = $("lastRunText");
const dailyText = $("dailyText");
const runNowBtn = $("runNowBtn");
const stopBtn = $("stopBtn");
const statusText = $("statusText");
const progressText = $("progressText");
const summaryGrid = $("summaryGrid");

function screenInfo() {
  return {
    availLeft: window.screen.availLeft ?? 0,
    availTop: window.screen.availTop ?? 0,
    availWidth: window.screen.availWidth,
    availHeight: window.screen.availHeight,
  };
}

function formatTime(ts) {
  if (!ts) return "Never";
  return new Date(ts).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function renderProgress(state) {
  const session = state.session;
  if (session?.status !== "running") {
    progressText.classList.add("hidden");
    return;
  }
  const seg = session.segments[session.segIndex] || {};
  const st = state.sessionProgress?.stats || {};
  const t = session.totals || {};
  const elapsed = Math.round((Date.now() - session.startedAt) / 1000);
  const paused = state.sessionProgress?.paused ? "\nPAUSED: window covered. Make part of it visible." : "";
  progressText.textContent =
    `Part ${session.segIndex + 1}/${session.segments.length}: ${seg.label} · ${Math.floor(elapsed / 60)}m ${elapsed % 60}s\n` +
    `This part: ${st.cards || 0} read, ${st.alreadySeen || 0} already seen\n` +
    `Session: ${t.newPosts || 0} new → ${t.matched || 0} matched, ${t.review || 0} review` +
    paused;
  progressText.classList.remove("hidden");
}

function render(state, health, limits) {
  if (health?.ok) {
    const geminiOk = health.data?.gemini_configured;
    backendPill.textContent = geminiOk ? "Backend Ready" : "No Gemini Key";
    backendPill.className = geminiOk ? "pill online" : "pill offline";
  } else {
    backendPill.textContent = "Backend Offline";
    backendPill.className = "pill offline";
  }

  const running = state.session?.status === "running";
  autoToggle.checked = Boolean(state.autoEnabled);
  autoToggle.disabled = Boolean(state.circuitBreakerTripped);
  nextRunText.textContent = state.autoEnabled && state.nextRunAt ? formatTime(state.nextRunAt) : "Off";
  lastRunText.textContent = formatTime(state.lastRunAt);
  const d = state.daily || {};
  dailyText.textContent = limits
    ? `${d.sessions || 0}/${limits.sessionsPerDay} sessions · ${d.posts || 0}/${limits.postsPerDay} posts · ${d.searches || 0}/${limits.searchesPerDay} searches`
    : "-";
  statusText.textContent = state.statusText || "Idle";

  runNowBtn.disabled = running || Boolean(state.circuitBreakerTripped);
  runNowBtn.textContent = running ? "Session running..." : "Run session now";
  stopBtn.classList.toggle("hidden", !running);
  renderProgress(state);

  if (state.circuitBreakerTripped) {
    alertBox.classList.remove("hidden");
    alertText.textContent =
      "Paused because LinkedIn showed a login/security check. Open LinkedIn yourself and verify, then reset.";
  } else {
    alertBox.classList.add("hidden");
  }

  const s = state.lastSummary;
  if (s) {
    summaryGrid.classList.remove("hidden");
    $("sumRead").textContent = s.cards ?? 0;
    $("sumNew").textContent = s.newPosts ?? 0;
    $("sumMatched").textContent = s.matched ?? 0;
    $("sumReview").textContent = s.review ?? 0;
  }
}

autoToggle.addEventListener("change", async () => {
  await chrome.runtime.sendMessage({ type: "TOGGLE_AUTO", enabled: autoToggle.checked });
  await refresh();
});

runNowBtn.addEventListener("click", async () => {
  runNowBtn.disabled = true;
  runNowBtn.textContent = "Opening LinkedIn...";
  const res = await chrome.runtime.sendMessage({ type: "RUN_NOW" });
  if (!res?.ok) statusText.textContent = `Could not start: ${res?.error || "unknown error"}`;
  else await refresh();
});

stopBtn.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "STOP_SESSION" });
  await refresh();
});

resetBreakerBtn.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "RESET_CIRCUIT_BREAKER" });
  await refresh();
});

const probeWinBtn = $("probeWinBtn");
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
  const res = await chrome.runtime.sendMessage({ type: "START_PROBE", mode, screen: screenInfo() });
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
  if (resp?.state) render(resp.state, resp.health, resp.limits);
  await renderProbe();
}

let refreshQueued = false;
chrome.storage.onChanged.addListener(() => {
  if (refreshQueued) return;
  refreshQueued = true;
  setTimeout(() => {
    refreshQueued = false;
    refresh();
  }, 500);
});

chrome.runtime.sendMessage({ type: "POPUP_OPENED", screen: screenInfo() });
refresh();
setInterval(renderProbe, 1000);
