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
    } else if (message.type === "RESET_CIRCUIT_BREAKER") {
      await chrome.action.setBadgeText({ text: "" });
      await updateState({ circuitBreakerTripped: false, statusText: "Circuit breaker reset (Idle)" });
      sendResponse({ ok: true });
    }
  })();
  return true;
});
