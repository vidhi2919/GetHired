const BACKEND_URL = "http://127.0.0.1:8765";
const ALARM_NAME = "gethired-scheduled-scan";
const BASE_INTERVAL_MIN = 360; // 6 hours
const JITTER_RANGE_MIN = 30; // +/- 30 min
const WAKING_START_HOUR = 8; // 08:00 local
const WAKING_END_HOUR = 23.5; // 23:30 local
const MIN_GAP_MS = 5.25 * 60 * 60 * 1000;

const SEARCH_QUERIES = [
  {
    tag: "hashtag_intern",
    keywords: "#hiring (#intern OR #internship)",
  },
  {
    tag: "ai_ml_fde_intern",
    keywords: '"hiring" AND ("intern" OR "internship") AND (GenAI OR ML OR AI OR SWE)',
  },
  {
    tag: "startup_india_remote",
    keywords: '"looking for" AND ("intern" OR "internship") AND (remote OR India OR stipend)',
  },
];

let isRunningMemoryLock = false;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const randomInt = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

function isWithinWakingHours(tsMs) {
  const d = new Date(tsMs);
  const hourDecimal = d.getHours() + d.getMinutes() / 60;
  return hourDecimal >= WAKING_START_HOUR && hourDecimal < WAKING_END_HOUR;
}

function computeNextRunTimestamp(fromMs = Date.now()) {
  const jitterMin = randomInt(-JITTER_RANGE_MIN, JITTER_RANGE_MIN);
  let target = fromMs + (BASE_INTERVAL_MIN + jitterMin) * 60 * 1000;

  if (!isWithinWakingHours(target)) {
    const d = new Date(target);
    const hourDecimal = d.getHours() + d.getMinutes() / 60;
    if (hourDecimal >= WAKING_END_HOUR) {
      d.setDate(d.getDate() + 1);
    }
    d.setHours(WAKING_START_HOUR, randomInt(5, 35), 0, 0);
    target = d.getTime();
  }
  return target;
}

async function getState() {
  const defaults = {
    autoEnabled: false,
    circuitBreakerTripped: false,
    isRunning: false,
    statusText: "Idle",
    lastRunAt: null,
    nextRunAt: null,
    lastSummary: null,
  };
  return chrome.storage.local.get(defaults);
}

async function updateState(patch) {
  await chrome.storage.local.set(patch);
}

async function scheduleNextAlarm(fromMs = Date.now()) {
  const state = await getState();
  if (!state.autoEnabled || state.circuitBreakerTripped) {
    await chrome.alarms.clear(ALARM_NAME);
    await updateState({ nextRunAt: null });
    return null;
  }

  const nextRunAt = computeNextRunTimestamp(fromMs);
  await chrome.alarms.create(ALARM_NAME, { when: nextRunAt });
  await updateState({ nextRunAt });
  return nextRunAt;
}

async function checkBackendHealth() {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4000);
  try {
    const resp = await fetch(`${BACKEND_URL}/health`, { signal: controller.signal });
    if (!resp.ok) return { ok: false, error: `HTTP ${resp.status}` };
    const data = await resp.json();
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: err?.message || "Backend unreachable" };
  } finally {
    clearTimeout(timeout);
  }
}

function buildSearchUrl(keywords) {
  const params = new URLSearchParams({
    keywords,
    sortBy: '"date_posted"',
    datePosted: '"past-week"',
  });
  return `https://www.linkedin.com/search/results/content/?${params.toString()}`;
}

function isCheckpointUrl(url = "") {
  const lower = url.toLowerCase();
  return (
    lower.includes("/login") ||
    lower.includes("/uas/") ||
    lower.includes("/checkpoint") ||
    lower.includes("/challenge")
  );
}

function openTabAndWait(url, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let createdTabId = null;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve({ tabId: createdTabId, timedOut: true, url: "" });
    }, timeoutMs);

    function onUpdated(tabId, changeInfo, tab) {
      if (tabId !== createdTabId) return;
      if (isCheckpointUrl(tab.url || "")) {
        settled = true;
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(onUpdated);
        resolve({ tabId, timedOut: false, url: tab.url || "" });
        return;
      }
      if (changeInfo.status === "complete") {
        settled = true;
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(onUpdated);
        resolve({ tabId, timedOut: false, url: tab.url || "" });
      }
    }

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.create({ url, active: false }, (tab) => {
      if (chrome.runtime.lastError || !tab) {
        settled = true;
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(onUpdated);
        reject(new Error(chrome.runtime.lastError?.message || "Failed to open tab"));
        return;
      }
      createdTabId = tab.id;
    });
  });
}

async function tripCircuitBreaker(reason) {
  await chrome.alarms.clear(ALARM_NAME);
  await chrome.action.setBadgeText({ text: "!" });
  await chrome.action.setBadgeBackgroundColor({ color: "#dc2626" });
  await updateState({
    autoEnabled: false,
    circuitBreakerTripped: true,
    isRunning: false,
    nextRunAt: null,
    statusText: `Paused: ${reason}`,
  });
}

async function scrapeSingleQuery(queryObj) {
  const url = buildSearchUrl(queryObj.keywords);
  const { tabId, timedOut, url: loadedUrl } = await openTabAndWait(url);

  try {
    if (isCheckpointUrl(loadedUrl)) {
      return { checkpoint: true, posts: [] };
    }
    if (timedOut || !tabId) {
      return { checkpoint: false, posts: [] };
    }

    await sleep(randomInt(1500, 2400));

    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["content.js"],
    });

    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId },
      func: (opts) => window.__getHiredExtractPosts(opts),
      args: [{ maxPosts: 30, queryTag: queryObj.tag }],
    });

    if (!result || result.status === "checkpoint") {
      return { checkpoint: true, posts: [], debug: result?.debug || null };
    }
    return { checkpoint: false, posts: result.posts || [], debug: result?.debug || null };
  } finally {
    if (tabId) {
      try {
        await chrome.tabs.remove(tabId);
      } catch (_) {
        // Tab may already be closed
      }
    }
  }
}

async function healStaleRunningState(state) {
  if (!state.isRunning || isRunningMemoryLock) {
    return state;
  }
  const patch = {
    isRunning: false,
    statusText: "Recovered from Chrome worker sleep (ready)",
  };
  try {
    const resp = await fetch(`${BACKEND_URL}/stats`);
    if (resp.ok) {
      const stats = await resp.json();
      const latest = stats.recent_runs?.[0];
      if (latest) {
        patch.lastSummary = {
          received: latest.received_count,
          new_posts: latest.new_count,
          matched_40k: latest.matched_count,
          review_unlisted: latest.review_count,
          filtered_out: latest.filtered_count,
          parse_errors: latest.parse_error_count,
          synced_to_sheets: latest.synced_count,
        };
        patch.statusText = `Done: ${latest.matched_count} matched, ${latest.review_count} review, ${latest.synced_count} synced`;
      }
    }
  } catch (_) {
    // Backend may be offline
  }
  await updateState(patch);
  return { ...state, ...patch };
}

async function ingestCollectedPosts(posts, source, debugTraces = []) {
  await updateState({
    statusText: `Sending ${posts.length} posts to Gemini + Sheets...`,
  });

  const ingestResp = await fetch(`${BACKEND_URL}/ingest/posts`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      posts,
      source,
      debug_info: debugTraces,
    }),
  });

  if (!ingestResp.ok) {
    const errBody = await ingestResp.text();
    throw new Error(`Backend ingest failed (${ingestResp.status}): ${errBody}`);
  }

  const summary = await ingestResp.json();
  const now = Date.now();
  await updateState({
    isRunning: false,
    lastRunAt: now,
    lastSummary: summary,
    statusText: summary.sync_error
      ? `Parsed ${summary.new_posts} new (Sheets warning: ${summary.sync_error})`
      : `Done: ${summary.matched_40k} matched, ${summary.review_unlisted} review, ${summary.synced_to_sheets} synced`,
  });
  return { summary, now };
}

async function scanCurrentTab() {
  if (isRunningMemoryLock) {
    return { ok: false, error: "Scan already in progress." };
  }

  let state = await getState();
  state = await healStaleRunningState(state);
  if (state.isRunning) {
    return { ok: false, error: "Scan already in progress." };
  }

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !(tab.url || "").startsWith("https://www.linkedin.com/")) {
    const msg = "Open a LinkedIn tab first to scan it.";
    await updateState({ statusText: msg });
    return { ok: false, error: msg };
  }

  const health = await checkBackendHealth();
  if (!health.ok) {
    const msg = `Backend offline (${BACKEND_URL}). Start local server first.`;
    await updateState({ statusText: msg });
    return { ok: false, error: msg };
  }

  isRunningMemoryLock = true;
  const keepAliveTimer = setInterval(() => {
    chrome.runtime.getPlatformInfo(() => {});
  }, 15000);
  await updateState({ isRunning: true, runStartedAt: Date.now(), statusText: "Scanning active LinkedIn tab..." });

  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ["content.js"],
    });
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: (opts) => window.__getHiredExtractPosts(opts),
      args: [{ maxPosts: 60, queryTag: "current_tab", skipScroll: true }],
    });

    if (!result || result.status === "checkpoint") {
      await tripCircuitBreaker("LinkedIn login/security check detected.");
      return { ok: false, error: "LinkedIn checkpoint detected." };
    }

    const { summary } = await ingestCollectedPosts(
      result.posts || [],
      "chrome_current_tab",
      result.debug ? [result.debug] : []
    );
    return { ok: true, summary };
  } catch (err) {
    await updateState({
      isRunning: false,
      statusText: `Error: ${err?.message || "Unknown failure"}`,
    });
    return { ok: false, error: err?.message || "Unknown failure" };
  } finally {
    clearInterval(keepAliveTimer);
    isRunningMemoryLock = false;
  }
}

async function runScan({ manual = false } = {}) {
  if (isRunningMemoryLock) {
    return { ok: false, error: "Scan already in progress." };
  }

  let state = await getState();
  state = await healStaleRunningState(state);
  if (state.isRunning) {
    return { ok: false, error: "Scan already in progress." };
  }
  if (!manual && state.circuitBreakerTripped) {
    return { ok: false, error: "Circuit breaker tripped." };
  }
  const activeProbe = await getProbe();
  if (activeProbe?.status === "running") {
    return { ok: false, error: "Feed test is running. Wait for it to finish." };
  }

  const health = await checkBackendHealth();
  if (!health.ok) {
    const msg = `Backend offline (${BACKEND_URL}). Start local server first.`;
    await updateState({ statusText: msg });
    if (!manual) await scheduleNextAlarm();
    return { ok: false, error: msg };
  }

  isRunningMemoryLock = true;
  const keepAliveTimer = setInterval(() => {
    chrome.runtime.getPlatformInfo(() => {});
  }, 15000);
  await updateState({ isRunning: true, runStartedAt: Date.now(), statusText: "Starting scan..." });

  try {
    const collectedByUrn = new Map();
    const debugTraces = [];

    for (let i = 0; i < SEARCH_QUERIES.length; i++) {
      const q = SEARCH_QUERIES[i];
      await updateState({
        statusText: `Scanning query ${i + 1}/${SEARCH_QUERIES.length} (${q.tag})...`,
      });

      const res = await scrapeSingleQuery(q);
      if (res.debug) debugTraces.push(res.debug);
      if (res.checkpoint) {
        await tripCircuitBreaker("LinkedIn login/security check detected. Please verify manually.");
        return { ok: false, error: "LinkedIn checkpoint detected." };
      }

      for (const post of res.posts) {
        if (!collectedByUrn.has(post.post_urn)) {
          collectedByUrn.set(post.post_urn, post);
        }
      }

      if (i < SEARCH_QUERIES.length - 1) {
        await sleep(randomInt(2500, 4200));
      }
    }

    const uniquePosts = Array.from(collectedByUrn.values());
    const { summary, now } = await ingestCollectedPosts(
      uniquePosts,
      manual ? "chrome_manual" : "chrome_scheduled",
      debugTraces
    );

    await scheduleNextAlarm(now);
    return { ok: true, summary };
  } catch (err) {
    await updateState({
      isRunning: false,
      statusText: `Error: ${err?.message || "Unknown failure"}`,
    });
    if (!manual) await scheduleNextAlarm();
    return { ok: false, error: err?.message || "Unknown failure" };
  } finally {
    clearInterval(keepAliveTimer);
    isRunningMemoryLock = false;
  }
}

// ---------------------------------------------------------------------------
// Feed probe: a 5-minute test of whether the home feed keeps loading posts
// while auto-scrolled in a background tab or a small unfocused window.
// ---------------------------------------------------------------------------

const PROBE_FEED_URL = "https://www.linkedin.com/feed/";
const PROBE_DEFAULT_MS = 5 * 60 * 1000;
const PROBE_WINDOW_WIDTH = 420;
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

async function startProbe(mode, screenInfo = null, durationMs = PROBE_DEFAULT_MS) {
  const state = await getState();
  if (isRunningMemoryLock || state.isRunning) {
    return { ok: false, error: "A scan is running. Try again when it finishes." };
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
    const desired = await computeProbeWindowBounds(screenInfo);
    const win = await chrome.windows.create({ url: PROBE_FEED_URL, type: "normal", focused: false, ...desired });
    windowId = win.id;
    tabId = win.tabs[0].id;
    windowInfo = await enforceProbeWindowBounds(windowId, desired);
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

// Remember where you put the test window so the next session opens there.
chrome.windows.onBoundsChanged.addListener(async (win) => {
  const probe = await getProbe();
  if (probe?.status !== "running" || probe.windowId !== win.id) return;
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
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== ALARM_NAME) return;
  const state = await getState();
  if (!state.autoEnabled || state.circuitBreakerTripped) return;

  if (!isWithinWakingHours(Date.now())) {
    await scheduleNextAlarm();
    return;
  }
  if (state.lastRunAt && Date.now() - state.lastRunAt < MIN_GAP_MS) {
    await scheduleNextAlarm(state.lastRunAt);
    return;
  }
  await runScan({ manual: false });
});

chrome.runtime.onStartup.addListener(async () => {
  await updateState({ isRunning: false });
  const state = await getState();
  if (!state.autoEnabled || state.circuitBreakerTripped) return;

  const now = Date.now();
  const overdue = !state.nextRunAt || now >= state.nextRunAt;
  const enoughGap = !state.lastRunAt || now - state.lastRunAt >= MIN_GAP_MS;

  if (overdue && enoughGap && isWithinWakingHours(now)) {
    await runScan({ manual: false });
  } else {
    await scheduleNextAlarm(state.lastRunAt || now);
  }
});

chrome.runtime.onInstalled.addListener(async () => {
  const state = await getState();
  await updateState({ isRunning: false });
  if (state.autoEnabled && !state.circuitBreakerTripped) {
    await scheduleNextAlarm();
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    if (message.type === "GET_STATE") {
      let state = await getState();
      state = await healStaleRunningState(state);
      const health = await checkBackendHealth();
      sendResponse({ state, health });
    } else if (message.type === "TOGGLE_AUTO") {
      const enabled = Boolean(message.enabled);
      if (enabled) {
        const state = await getState();
        if (state.circuitBreakerTripped) {
          sendResponse({ ok: false, error: "Reset circuit breaker first." });
          return;
        }
        await updateState({ autoEnabled: true, statusText: "Auto-schedule enabled" });
        const nextRunAt = await scheduleNextAlarm();
        sendResponse({ ok: true, nextRunAt });
      } else {
        await chrome.alarms.clear(ALARM_NAME);
        await updateState({ autoEnabled: false, nextRunAt: null, statusText: "Auto-schedule paused" });
        sendResponse({ ok: true });
      }
    } else if (message.type === "RUN_NOW") {
      const res = await runScan({ manual: true });
      sendResponse(res);
    } else if (message.type === "SCAN_CURRENT_TAB") {
      const res = await scanCurrentTab();
      sendResponse(res);
    } else if (message.type === "START_PROBE") {
      const res = await startProbe(message.mode === "background" ? "background" : "window", message.screen || null);
      sendResponse(res);
    } else if (message.type === "STOP_PROBE") {
      await finishProbe(null, "stopped by you");
      sendResponse({ ok: true });
    } else if (message.type === "PROBE_DONE") {
      await finishProbe(message.report, null);
      sendResponse({ ok: true });
    } else if (message.type === "RESET_CIRCUIT_BREAKER") {
      await chrome.action.setBadgeText({ text: "" });
      await updateState({ circuitBreakerTripped: false, statusText: "Circuit breaker reset (Idle)" });
      sendResponse({ ok: true });
    }
  })();
  return true;
});
