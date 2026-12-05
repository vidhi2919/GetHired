// GetHired background worker.
//
// Sessions: a small LinkedIn window opens at the edge of your screen, scrolls
// your home feed for a few minutes, then runs 1–2 keyword searches, at human
// pace. Posts go to the local backend (prefilter -> Gemini -> Sheets).
// All session state lives in chrome.storage so the worker can sleep/restart.

const BACKEND_URL = "http://127.0.0.1:8765";
const FEED_URL = "https://www.linkedin.com/feed/";

const ALARM_SESSION = "gethired-session";
const ALARM_WATCHDOG = "gethired-session-watchdog";

const WAKING_START_HOUR = 8; // 08:00 local
const WAKING_END_HOUR = 23.5; // 23:30 local

const LIMITS = {
  sessionsPerDay: 5,
  postsPerDay: 1000,
  searchesPerDay: 6,
  searchesPerSession: 2,
  gapMinMinutes: 100, // between automatic sessions
  gapMaxMinutes: 200,
  retryAfterCoveredMinutes: [30, 50], // when a session ended because the window was covered
};

const SEGMENT = {
  feed: { minMs: 6 * 60e3, maxMs: 10 * 60e3, maxPosts: 300, stopAfterSeen: 15 },
  search: { minMs: 2 * 60e3, maxMs: 3.5 * 60e3, maxPosts: 80, stopAfterSeen: 10 },
  maxHiddenMs: 3 * 60e3, // end the session if the window stays covered this long
  stalledMs: 3 * 60e3, // watchdog: no message from the page for this long
};

// Short, plain queries work best on LinkedIn post search.
const SEARCH_QUERIES = [
  { tag: "q_ai_intern", keywords: "AI intern" },
  { tag: "q_ml_intern", keywords: "ML intern" },
  { tag: "q_genai_intern", keywords: "GenAI intern" },
  { tag: "q_llm_intern", keywords: "LLM intern" },
  { tag: "q_sde_intern", keywords: "SDE intern" },
  { tag: "q_swe_intern", keywords: "software engineer intern" },
  { tag: "q_backend_intern", keywords: "backend intern" },
  { tag: "q_fullstack_intern", keywords: "full stack intern" },
  { tag: "q_ai_engineer_intern", keywords: "AI engineer intern" },
  { tag: "q_founding_intern", keywords: "founding engineer intern" },
  { tag: "q_fde", keywords: "forward deployed engineer intern" },
  { tag: "q_research_intern", keywords: "AI research intern" },
  { tag: "q_hiring_interns", keywords: "hiring interns" },
  { tag: "q_looking_interns", keywords: "looking for interns" },
  { tag: "q_internship_opp", keywords: "internship opportunity" },
  { tag: "q_paid_internship", keywords: "paid internship" },
  { tag: "q_intern_stipend", keywords: "intern stipend" },
  { tag: "q_remote_india", keywords: "remote internship India" },
  { tag: "q_bangalore", keywords: "internship Bangalore" },
  { tag: "q_summer_2027", keywords: "summer internship 2027" },
  { tag: "q_form_intern", keywords: "internship google form" },
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const randomInt = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const STATE_DEFAULTS = {
  autoEnabled: false,
  circuitBreakerTripped: false,
  statusText: "Idle",
  lastRunAt: null,
  nextRunAt: null,
  lastSummary: null,
  session: null,
  sessionProgress: null,
  daily: null,
  newMatchedCount: 0,
  lastQueryTags: [],
  screenInfo: null,
};

async function getState() {
  return chrome.storage.local.get(STATE_DEFAULTS);
}

async function updateState(patch) {
  await chrome.storage.local.set(patch);
}

function todayKey(ts = Date.now()) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

async function getDaily() {
  const { daily } = await chrome.storage.local.get({ daily: null });
  if (!daily || daily.date !== todayKey()) {
    return { date: todayKey(), sessions: 0, posts: 0, searches: 0 };
  }
  return daily;
}

async function bumpDaily(patch) {
  const daily = await getDaily();
  for (const [k, v] of Object.entries(patch)) daily[k] = (daily[k] || 0) + v;
  await updateState({ daily });
  return daily;
}

// ---------------------------------------------------------------------------
// Scheduling
// ---------------------------------------------------------------------------

function isWithinWakingHours(tsMs) {
  const d = new Date(tsMs);
  const hourDecimal = d.getHours() + d.getMinutes() / 60;
  return hourDecimal >= WAKING_START_HOUR && hourDecimal < WAKING_END_HOUR;
}

function nextWakingMorning(fromMs) {
  const d = new Date(fromMs);
  const hourDecimal = d.getHours() + d.getMinutes() / 60;
  if (hourDecimal >= WAKING_START_HOUR) d.setDate(d.getDate() + 1);
  d.setHours(WAKING_START_HOUR, randomInt(5, 50), 0, 0);
  return d.getTime();
}

function computeNextRunTimestamp(fromMs, gapRangeMinutes) {
  const [minGap, maxGap] = gapRangeMinutes || [LIMITS.gapMinMinutes, LIMITS.gapMaxMinutes];
  const target = fromMs + randomInt(minGap, maxGap) * 60e3;
  return isWithinWakingHours(target) ? target : nextWakingMorning(target);
}

async function scheduleNextSession(fromMs = Date.now(), gapRangeMinutes = null) {
  const state = await getState();
  if (!state.autoEnabled || state.circuitBreakerTripped) {
    await chrome.alarms.clear(ALARM_SESSION);
    await updateState({ nextRunAt: null });
    return null;
  }
  let nextRunAt = computeNextRunTimestamp(fromMs, gapRangeMinutes);
  const daily = await getDaily();
  if (daily.sessions >= LIMITS.sessionsPerDay && todayKey(nextRunAt) === daily.date) {
    nextRunAt = nextWakingMorning(nextRunAt);
  }
  await chrome.alarms.create(ALARM_SESSION, { when: nextRunAt });
  await updateState({ nextRunAt });
  return nextRunAt;
}

// ---------------------------------------------------------------------------
// Backend
// ---------------------------------------------------------------------------

async function backendFetch(path, options = {}, timeoutMs = 4000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(`${BACKEND_URL}${path}`, { ...options, signal: controller.signal });
    if (!resp.ok) return { ok: false, error: `HTTP ${resp.status}: ${(await resp.text()).slice(0, 300)}` };
    return { ok: true, data: await resp.json() };
  } catch (err) {
    return { ok: false, error: err?.message || "Backend unreachable" };
  } finally {
    clearTimeout(timer);
  }
}

const checkBackendHealth = () => backendFetch("/health");

function postJson(path, body, timeoutMs) {
  return backendFetch(
    path,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
    timeoutMs
  );
}

// ---------------------------------------------------------------------------
// Circuit breaker & badge
// ---------------------------------------------------------------------------

function isCheckpointUrl(url = "") {
  const lower = url.toLowerCase();
  return ["/login", "/uas/", "/checkpoint", "/challenge", "/authwall"].some((p) => lower.includes(p));
}

async function tripCircuitBreaker(reason) {
  await chrome.alarms.clear(ALARM_SESSION);
  await chrome.action.setBadgeText({ text: "!" });
  await chrome.action.setBadgeBackgroundColor({ color: "#dc2626" });
  await updateState({
    autoEnabled: false,
    circuitBreakerTripped: true,
    nextRunAt: null,
    statusText: `Paused: ${reason}`,
  });
}

async function refreshBadge() {
  const state = await getState();
  if (state.circuitBreakerTripped) return;
  const n = state.newMatchedCount || 0;
  await chrome.action.setBadgeText({ text: n > 0 ? String(n) : "" });
  await chrome.action.setBadgeBackgroundColor({ color: "#16a34a" });
}

// ---------------------------------------------------------------------------
// Query rotation: mostly queries that produced Matched/Review posts before,
// plus some exploration so weaker queries still get a chance.
// ---------------------------------------------------------------------------

async function pickQueries(count) {
  if (count <= 0) return [];
  const statsResp = await backendFetch("/stats/queries");
  const stats = statsResp.ok ? statsResp.data : {};
  const { lastQueryTags } = await getState();
  const pool = SEARCH_QUERIES.filter((q) => !lastQueryTags.includes(q.tag));
  const weighted = pool.map((q) => {
    const st = stats[q.tag] || { posts: 0, matched: 0, review: 0 };
    const yieldScore = (st.matched * 3 + st.review) / (st.posts + 3);
    const untried = st.posts === 0 ? 0.5 : 0;
    return { q, w: 0.2 + yieldScore * 5 + untried };
  });
  const picked = [];
  while (picked.length < count && weighted.length) {
    const total = weighted.reduce((sum, x) => sum + x.w, 0);
    let r = Math.random() * total;
    let idx = 0;
    for (; idx < weighted.length - 1; idx++) {
      r -= weighted[idx].w;
      if (r <= 0) break;
    }
    picked.push(weighted.splice(idx, 1)[0].q);
  }
  return picked;
}

function buildSearchUrl(keywords) {
  const params = new URLSearchParams({
    keywords,
    origin: "GLOBAL_SEARCH_HEADER",
    sortBy: '"date_posted"',
    datePosted: '"past-week"',
  });
  return `https://www.linkedin.com/search/results/content/?${params.toString()}`;
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

async function getSession() {
  const { session } = await chrome.storage.local.get({ session: null });
  return session;
}

async function saveSession(session) {
  await updateState({ session });
}

function emptyTotals() {
  return { cards: 0, sent: 0, alreadySeen: 0, newPosts: 0, matched: 0, review: 0, filtered: 0, prefiltered: 0, parseErrors: 0, synced: 0 };
}

async function startSession({ manual = false } = {}) {
  const state = await getState();
  const existing = await getSession();
  if (existing?.status === "running") return { ok: false, error: "A session is already running." };
  const probe = await getProbe();
  if (probe?.status === "running") return { ok: false, error: "The feed test is running." };
  if (state.circuitBreakerTripped) return { ok: false, error: "Reset the circuit breaker first." };

  const daily = await getDaily();
  if (daily.posts >= LIMITS.postsPerDay) {
    if (!manual) await scheduleNextSession();
    return { ok: false, error: `Daily limit reached (${LIMITS.postsPerDay} posts).` };
  }
  if (!manual && daily.sessions >= LIMITS.sessionsPerDay) {
    await scheduleNextSession();
    return { ok: false, error: "Daily session limit reached." };
  }

  const health = await checkBackendHealth();
  if (!health.ok) {
    const msg = `Backend offline (${BACKEND_URL}). Start the local server first.`;
    await updateState({ statusText: msg });
    if (!manual) await scheduleNextSession(Date.now(), [30, 45]);
    return { ok: false, error: msg };
  }

  const searchesLeft = Math.max(0, LIMITS.searchesPerDay - daily.searches);
  const queries = await pickQueries(Math.min(LIMITS.searchesPerSession, searchesLeft));
  const segments = [
    {
      kind: "feed",
      tag: "feed",
      label: "Home feed",
      url: FEED_URL,
      maxMs: randomInt(SEGMENT.feed.minMs, SEGMENT.feed.maxMs),
      maxPosts: SEGMENT.feed.maxPosts,
      stopAfterSeen: SEGMENT.feed.stopAfterSeen,
    },
    ...queries.map((q) => ({
      kind: "search",
      tag: q.tag,
      label: `Search: "${q.keywords}"`,
      url: buildSearchUrl(q.keywords),
      maxMs: randomInt(SEGMENT.search.minMs, SEGMENT.search.maxMs),
      maxPosts: SEGMENT.search.maxPosts,
      stopAfterSeen: SEGMENT.search.stopAfterSeen,
    })),
  ];

  const { win, windowInfo } = await openSmallWindow(FEED_URL, state.screenInfo);

  const session = {
    id: `s${Date.now()}`,
    status: "running",
    manual,
    windowId: win.id,
    tabId: win.tabs[0].id,
    windowInfo,
    segments,
    segIndex: 0,
    startedAt: Date.now(),
    lastActivityAt: Date.now(),
    totals: emptyTotals(),
    segmentResults: [],
  };
  await saveSession(session);
  await updateState({
    sessionProgress: null,
    lastQueryTags: queries.map((q) => q.tag),
    statusText: `Session running: ${segments[0].label}`,
  });
  await bumpDaily({ sessions: 1 });
  await chrome.alarms.create(ALARM_WATCHDOG, { periodInMinutes: 1 });

  runSegment(0, { alreadyLoading: true });
  return { ok: true };
}

async function runSegment(index, { alreadyLoading = false } = {}) {
  const session = await getSession();
  if (!session || session.status !== "running") return;
  if (index >= session.segments.length) {
    await finishSession("completed");
    return;
  }

  const seg = session.segments[index];
  session.segIndex = index;
  session.lastActivityAt = Date.now();
  await saveSession(session);
  await updateState({
    statusText: `Session ${index + 1}/${session.segments.length}: ${seg.label}`,
    sessionProgress: null,
  });

  try {
    if (!alreadyLoading) await chrome.tabs.update(session.tabId, { url: seg.url });
    const loaded = await waitForTabComplete(session.tabId, 30000);
    if (isCheckpointUrl(loaded.url)) {
      await finishSession("LinkedIn login/security check", { checkpoint: true });
      return;
    }
    if (!loaded.ok) {
      await finishSegment(index, "page did not load", {});
      return;
    }
    if (seg.kind === "search") await bumpDaily({ searches: 1 });

    await sleep(randomInt(1200, 2500));
    await chrome.scripting.executeScript({ target: { tabId: session.tabId }, files: ["content.js", "collector.js"] });
    await chrome.scripting.executeScript({
      target: { tabId: session.tabId },
      func: (opts) => window.__getHiredStartCollector(opts),
      args: [
        {
          segmentId: `${session.id}:${index}`,
          queryTag: seg.tag,
          maxMs: seg.maxMs,
          maxPosts: seg.maxPosts,
          stopAfterSeen: seg.stopAfterSeen,
          maxHiddenMs: SEGMENT.maxHiddenMs,
        },
      ],
    });
  } catch (err) {
    await finishSession(`error: ${err?.message || err}`);
  }
}

async function finishSegment(index, reason, stats, { checkpoint = false } = {}) {
  const session = await getSession();
  if (!session || session.status !== "running" || session.segIndex !== index) return;

  const seg = session.segments[index];
  session.totals.cards += stats.cards || 0;
  session.totals.alreadySeen += stats.alreadySeen || 0;
  session.segmentResults.push({
    label: seg.label,
    reason,
    cards: stats.cards || 0,
    sent: stats.sent || 0,
    alreadySeen: stats.alreadySeen || 0,
    loadMoreClicks: stats.loadMoreClicks || 0,
    hiddenSec: Math.round((stats.hiddenMs || 0) / 1000),
  });
  session.lastActivityAt = Date.now();
  await saveSession(session);

  if (checkpoint) {
    await finishSession("LinkedIn login/security check", { checkpoint: true });
    return;
  }
  if (reason === "window covered" || reason === "daily limit") {
    await finishSession(reason);
    return;
  }
  if (index + 1 >= session.segments.length) {
    await finishSession("completed");
    return;
  }
  // Short, human-like break before the next search.
  await sleep(randomInt(6000, 20000));
  await runSegment(index + 1);
}

async function finishSession(reason, { checkpoint = false } = {}) {
  const session = await getSession();
  if (!session || session.status !== "running") return;

  session.status = "done";
  session.endReason = reason;
  session.finishedAt = Date.now();
  await saveSession(session);
  await chrome.alarms.clear(ALARM_WATCHDOG);
  try {
    await chrome.windows.remove(session.windowId);
  } catch (_) {
    // Already closed
  }

  const t = session.totals;
  const minutes = Math.max(1, Math.round((session.finishedAt - session.startedAt) / 60e3));
  await updateState({
    lastRunAt: session.finishedAt,
    lastSummary: { ...t, reason, minutes, segments: session.segmentResults },
    statusText: `Last session (${minutes} min, ${reason}): ${t.cards} posts read, ${t.newPosts} new, ${t.matched} matched, ${t.review} review`,
  });

  if (checkpoint) {
    await tripCircuitBreaker("LinkedIn showed a login/security check. Open LinkedIn yourself, then reset.");
    return;
  }
  const state = await getState();
  if (state.autoEnabled) {
    const retrySoon = reason === "window covered";
    await scheduleNextSession(Date.now(), retrySoon ? LIMITS.retryAfterCoveredMinutes : null);
  }
}

async function handleBatch(session, posts, segIndex) {
  const seg = session.segments[segIndex];
  const resp = await postJson(
    "/ingest/posts",
    { posts, source: seg.kind === "feed" ? "session_feed" : "session_search" },
    120000
  );
  if (!resp.ok) {
    await updateState({ statusText: `Backend error while saving posts: ${resp.error}` });
    return { ok: false };
  }
  const r = resp.data;
  const fresh = await getSession();
  if (fresh?.id === session.id) {
    const t = fresh.totals;
    t.sent += posts.length;
    t.newPosts += r.new_posts;
    t.matched += r.matched_40k;
    t.review += r.review_unlisted;
    t.filtered += r.filtered_out;
    t.prefiltered += r.prefiltered || 0;
    t.parseErrors += r.parse_errors;
    t.synced += r.synced_to_sheets;
    fresh.lastActivityAt = Date.now();
    await saveSession(fresh);
  }
  if (r.matched_40k > 0) {
    const { newMatchedCount } = await getState();
    await updateState({ newMatchedCount: (newMatchedCount || 0) + r.matched_40k });
    await refreshBadge();
  }
  const daily = await bumpDaily({ posts: posts.length });
  return { ok: true, stop: daily.posts >= LIMITS.postsPerDay ? "daily limit" : null };
}

function segmentIndexFrom(session, segmentId) {
  if (!session || !segmentId) return -1;
  const [sid, idx] = segmentId.split(":");
  return sid === session.id ? Number(idx) : -1;
}

// ---------------------------------------------------------------------------
// Feed test (diagnostic): 5 minutes of feed scrolling that only counts posts.
// Its window helpers are shared with sessions.
// ---------------------------------------------------------------------------

const PROBE_FEED_URL = "https://www.linkedin.com/feed/";
const PROBE_DEFAULT_MS = 5 * 60 * 1000;
const PROBE_WINDOW_WIDTH = 500; // Chrome on macOS will not go narrower
const PROBE_WINDOW_HEIGHT = 760;

async function getProbe() {
  const { probe } = await chrome.storage.local.get({ probe: null });
  return probe;
}

function waitForTabComplete(tabId, timeoutMs = 30000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve(result);
    };
    const timer = setTimeout(() => finish({ ok: false, url: "" }), timeoutMs);
    function onUpdated(id, changeInfo, tab) {
      if (id !== tabId) return;
      if (isCheckpointUrl(tab.url || "")) finish({ ok: true, url: tab.url || "" });
      else if (changeInfo.status === "complete") finish({ ok: true, url: tab.url || "" });
    }
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.get(tabId, (tab) => {
      if (chrome.runtime.lastError || !tab) {
        finish({ ok: false, url: "" });
      } else if (tab.status === "complete") {
        finish({ ok: true, url: tab.url || "" });
      }
    });
  });
}

async function closeProbeTarget(probe) {
  try {
    if (probe?.windowId) await chrome.windows.remove(probe.windowId);
    else if (probe?.tabId) await chrome.tabs.remove(probe.tabId);
  } catch (_) {
    // Already closed by the user
  }
}

async function finishProbe(report, endReason) {
  const probe = await getProbe();
  if (!probe || probe.status !== "running") return;

  let finalReport = report;
  if (!finalReport || !finalReport.steps) {
    // Probe was stopped or its tab closed: use the last progress it saved.
    const { probeProgress } = await chrome.storage.local.get({ probeProgress: null });
    finalReport = probeProgress ? { ...probeProgress } : { steps: [], summary: null };
    if (report?.error) finalReport.error = report.error;
  }
  if (endReason) finalReport.endReason = endReason;
  if (probe.windowInfo) finalReport.windowInfo = probe.windowInfo;

  await chrome.storage.local.set({
    probe: { ...probe, status: "done", finishedAt: Date.now(), report: finalReport },
  });
  await closeProbeTarget(probe);

  if (finalReport.checkpoint) {
    await tripCircuitBreaker("LinkedIn login/security check detected during feed test.");
  }
}

function looksLikeSmallWindow(b, screenInfo) {
  if (!b || !Number.isFinite(b.width) || !Number.isFinite(b.height)) return false;
  const maxW = screenInfo?.availWidth ? screenInfo.availWidth * 0.6 : 900;
  return b.width >= 300 && b.width <= maxW;
}

async function computeProbeWindowBounds(screenInfo) {
  const { probeWindowBounds } = await chrome.storage.local.get({ probeWindowBounds: null });
  if (looksLikeSmallWindow(probeWindowBounds, screenInfo)) {
    // Reuse wherever you last moved/resized the test window.
    return probeWindowBounds;
  }
  if (screenInfo && Number.isFinite(screenInfo.availWidth)) {
    // A narrow strip at the right edge of the screen, outside most app windows.
    const height = Math.round(Math.min(PROBE_WINDOW_HEIGHT, screenInfo.availHeight * 0.85));
    return {
      width: PROBE_WINDOW_WIDTH,
      height,
      left: Math.max(0, screenInfo.availLeft + screenInfo.availWidth - PROBE_WINDOW_WIDTH),
      top: Math.max(0, screenInfo.availTop + screenInfo.availHeight - height),
    };
  }
  return { width: PROBE_WINDOW_WIDTH, height: PROBE_WINDOW_HEIGHT };
}

// Chrome on macOS can ignore the requested size (e.g. when your main window is
// full screen or maximized). Force the window back to a normal, small size and
// record what actually happened.
async function enforceProbeWindowBounds(windowId, desired) {
  const snapshot = (w) => ({ state: w.state, left: w.left, top: w.top, width: w.width, height: w.height });
  let win = await chrome.windows.get(windowId);
  const initial = snapshot(win);
  try {
    if (win.state !== "normal") {
      await chrome.windows.update(windowId, { state: "normal" });
      await sleep(1200); // leaving macOS full screen animates
    }
    await chrome.windows.update(windowId, desired);
    await sleep(400);
    win = await chrome.windows.get(windowId);
  } catch (err) {
    return { requested: desired, initial, actual: snapshot(win), error: err?.message || String(err) };
  }
  return { requested: desired, initial, actual: snapshot(win) };
}

// Opens the small session/test window. If Chrome rejects the position (e.g. a
// saved spot on a monitor that is no longer connected), open it with size only.
async function openSmallWindow(url, screenInfo) {
  const desired = await computeProbeWindowBounds(screenInfo);
  let win;
  try {
    win = await chrome.windows.create({ url, type: "normal", focused: false, ...desired });
  } catch (_) {
    await chrome.storage.local.remove("probeWindowBounds");
    win = await chrome.windows.create({ url, type: "normal", focused: false, width: desired.width, height: desired.height });
  }
  const windowInfo = await enforceProbeWindowBounds(win.id, desired);
  return { win, windowInfo };
}

async function startProbe(mode, screenInfo = null, durationMs = PROBE_DEFAULT_MS) {
  if (screenInfo) await updateState({ screenInfo });
  const state = await getState();
  const session = await getSession();
  if (session?.status === "running") {
    return { ok: false, error: "A session is running. Try again when it finishes." };
  }
  if (state.circuitBreakerTripped) {
    return { ok: false, error: "Reset the circuit breaker first." };
  }
  const existing = await getProbe();
  if (existing?.status === "running") {
    return { ok: false, error: "A feed test is already running." };
  }

  let tabId;
  let windowId = null;
  let windowInfo = null;
  if (mode === "window") {
    const opened = await openSmallWindow(PROBE_FEED_URL, screenInfo);
    windowId = opened.win.id;
    tabId = opened.win.tabs[0].id;
    windowInfo = opened.windowInfo;
  } else {
    const tab = await chrome.tabs.create({ url: PROBE_FEED_URL, active: false });
    tabId = tab.id;
  }

  await chrome.storage.local.set({
    probeProgress: null,
    probe: { status: "running", mode, tabId, windowId, windowInfo, startedAt: Date.now(), durationMs, report: null },
  });

  const loaded = await waitForTabComplete(tabId);
  if (isCheckpointUrl(loaded.url)) {
    await finishProbe({ steps: [], checkpoint: true, summary: null }, "checkpoint");
    return { ok: false, error: "LinkedIn checkpoint detected." };
  }
  if (!loaded.ok) {
    await finishProbe(null, "LinkedIn feed did not load within 30s");
    return { ok: false, error: "LinkedIn feed did not load." };
  }

  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js", "probe.js"] });
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (opts) => window.__getHiredStartProbe(opts),
      args: [{ durationMs, mode }],
    });
  } catch (err) {
    await finishProbe(null, `Could not start: ${err?.message || err}`);
    return { ok: false, error: err?.message || "Could not start feed test." };
  }
  return { ok: true };
}


// ---------------------------------------------------------------------------
// Event listeners
// ---------------------------------------------------------------------------

// Remember where you put the session/test window so the next one opens there.
chrome.windows.onBoundsChanged.addListener(async (win) => {
  const probe = await getProbe();
  const session = await getSession();
  const ours =
    (probe?.status === "running" && probe.windowId === win.id) ||
    (session?.status === "running" && session.windowId === win.id);
  if (!ours) return;
  if (win.state && win.state !== "normal") return;
  if (!looksLikeSmallWindow(win, null)) return;
  await chrome.storage.local.set({
    probeWindowBounds: { left: win.left, top: win.top, width: win.width, height: win.height },
  });
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const probe = await getProbe();
  if (probe?.status === "running" && probe.tabId === tabId) {
    await finishProbe(null, "test tab was closed");
  }
  const session = await getSession();
  if (session?.status === "running" && session.tabId === tabId) {
    await finishSession("window closed by you");
  }
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === ALARM_WATCHDOG) {
    const session = await getSession();
    if (session?.status !== "running") {
      await chrome.alarms.clear(ALARM_WATCHDOG);
    } else if (Date.now() - (session.lastActivityAt || 0) > SEGMENT.stalledMs) {
      await finishSession("stalled (no activity from the page)");
    }
    return;
  }
  if (alarm.name !== ALARM_SESSION) return;
  const state = await getState();
  if (!state.autoEnabled || state.circuitBreakerTripped) return;
  if (!isWithinWakingHours(Date.now())) {
    await scheduleNextSession();
    return;
  }
  try {
    const res = await startSession({ manual: false });
    // startSession reschedules itself for daily limits and backend problems.
    if (!res.ok && /already running|feed test/.test(res.error || "")) {
      await scheduleNextSession(Date.now(), [20, 40]);
    }
  } catch (err) {
    await updateState({ statusText: `Could not start session: ${err?.message || err}` });
    await scheduleNextSession(Date.now(), [20, 40]);
  }
});

async function recoverAfterRestart() {
  // A browser restart kills any running session window.
  const session = await getSession();
  if (session?.status === "running") {
    session.status = "done";
    session.endReason = "browser restarted";
    await saveSession(session);
  }
  const probe = await getProbe();
  if (probe?.status === "running") {
    await chrome.storage.local.set({ probe: { ...probe, status: "done", report: { endReason: "browser restarted" } } });
  }
  const state = await getState();
  if (!state.autoEnabled || state.circuitBreakerTripped) return;
  const now = Date.now();
  if (state.nextRunAt && state.nextRunAt > now) {
    await chrome.alarms.create(ALARM_SESSION, { when: state.nextRunAt });
  } else {
    // Missed while Chrome was closed: run once soon, never several in a row.
    await chrome.alarms.create(ALARM_SESSION, { when: now + randomInt(3, 10) * 60e3 });
  }
}

chrome.runtime.onStartup.addListener(recoverAfterRestart);
chrome.runtime.onInstalled.addListener(async () => {
  await recoverAfterRestart();
  await refreshBadge();
});

const MESSAGE_HANDLERS = {
  async GET_STATE() {
    const state = await getState();
    const health = await checkBackendHealth();
    return { state: { ...state, daily: await getDaily() }, health, limits: LIMITS };
  },

  async POPUP_OPENED(message) {
    const patch = { newMatchedCount: 0 };
    if (message.screen) patch.screenInfo = message.screen;
    await updateState(patch);
    await refreshBadge();
    return { ok: true };
  },

  async TOGGLE_AUTO(message) {
    if (message.enabled) {
      const state = await getState();
      if (state.circuitBreakerTripped) return { ok: false, error: "Reset circuit breaker first." };
      await updateState({ autoEnabled: true, statusText: "Auto sessions on" });
      return { ok: true, nextRunAt: await scheduleNextSession(Date.now(), [2, 5]) };
    }
    await chrome.alarms.clear(ALARM_SESSION);
    await updateState({ autoEnabled: false, nextRunAt: null, statusText: "Auto sessions off" });
    return { ok: true };
  },

  async RUN_NOW() {
    return startSession({ manual: true });
  },

  async STOP_SESSION() {
    await finishSession("stopped by you");
    return { ok: true };
  },

  async COLLECT_SEEN_CHECK(message) {
    const resp = await postJson("/posts/seen", { keys: message.keys || [] }, 8000);
    const session = await getSession();
    if (session?.status === "running") {
      session.lastActivityAt = Date.now();
      await saveSession(session);
    }
    return { seen: resp.ok ? resp.data.seen : [] };
  },

  async COLLECT_PROGRESS(message) {
    const session = await getSession();
    const idx = segmentIndexFrom(session, message.segmentId);
    if (idx < 0 || session.status !== "running") return { stop: "session ended" };
    session.lastActivityAt = Date.now();
    await saveSession(session);
    await updateState({ sessionProgress: { segIndex: idx, paused: Boolean(message.paused), stats: message.stats } });
    return { ok: true };
  },

  async COLLECT_BATCH(message) {
    const session = await getSession();
    const idx = segmentIndexFrom(session, message.segmentId);
    if (idx < 0 || session.status !== "running") return { stop: "session ended" };
    return handleBatch(session, message.posts || [], idx);
  },

  async SEGMENT_DONE(message) {
    const session = await getSession();
    const idx = segmentIndexFrom(session, message.segmentId);
    if (idx < 0) return { ok: false };
    // Respond first; the next segment starts after a short pause.
    finishSegment(idx, message.reason || "done", message.stats || {}, { checkpoint: Boolean(message.checkpoint) });
    return { ok: true };
  },

  async START_PROBE(message) {
    return startProbe(message.mode === "background" ? "background" : "window", message.screen || null);
  },

  async STOP_PROBE() {
    await finishProbe(null, "stopped by you");
    return { ok: true };
  },

  async PROBE_DONE(message) {
    await finishProbe(message.report, null);
    return { ok: true };
  },

  async RESET_CIRCUIT_BREAKER() {
    await updateState({ circuitBreakerTripped: false, statusText: "Circuit breaker reset (Idle)" });
    await chrome.action.setBadgeText({ text: "" });
    await refreshBadge();
    return { ok: true };
  },
};

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const handler = MESSAGE_HANDLERS[message?.type];
  if (!handler) return false;
  handler(message)
    .then(sendResponse)
    .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
  return true;
});
