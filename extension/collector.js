// Session collector: runs one segment (home feed or one keyword search) inside
// the session window. Scrolls at human pace, clicks LinkedIn's own "Load more",
// pauses while the window is covered, and sends new posts to the background
// worker in small batches. Requires content.js (window.__getHiredHelpers).
(() => {
  if (window.__getHiredStartCollector) {
    return;
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const rand = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

  const LOAD_MORE_RE = /^(load more|show more (feed updates|results|posts)|see more posts|show more)$/i;
  const RELEVANT_HINT_RE =
    /(hiring|intern|stipend|looking for|opening|opportunit|apply|join (us|our)|role|position|vacanc|recruit)/i;
  const BATCH_SIZE = 8;

  async function send(message) {
    try {
      return await chrome.runtime.sendMessage(message);
    } catch (_) {
      return null;
    }
  }

  function getScroller() {
    const root = document.scrollingElement || document.documentElement;
    if (root.scrollHeight > window.innerHeight + 200) return null;
    for (const el of document.querySelectorAll("main, main *, [role='main']")) {
      const style = getComputedStyle(el);
      if (/(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 200) return el;
    }
    return null;
  }

  function scrollByAmount(dy) {
    const el = getScroller();
    if (el) el.scrollTop += dy;
    else window.scrollBy({ top: dy, behavior: "auto" });
  }

  function clickLoadMore() {
    for (const btn of document.querySelectorAll("main button, button")) {
      const text = (btn.innerText || "").trim();
      if (text && LOAD_MORE_RE.test(text)) {
        try {
          btn.click();
          return true;
        } catch (_) {
          return false;
        }
      }
    }
    return false;
  }

  async function run(opts) {
    const helpers = window.__getHiredHelpers;
    const stats = {
      segmentId: opts.segmentId,
      cards: 0,
      extracted: 0,
      sent: 0,
      alreadySeen: 0,
      promoted: 0,
      expanded: 0,
      loadMoreClicks: 0,
      hiddenMs: 0,
      steps: 0,
    };
    const done = async (reason, extra = {}) => {
      await send({ type: "SEGMENT_DONE", segmentId: opts.segmentId, reason, stats, ...extra });
    };

    if (!helpers) return done("helpers missing");

    // Wait up to ~15s for the first posts.
    for (let i = 0; i < 25; i++) {
      if (helpers.isCheckpointOrLoginPage()) break;
      if (helpers.findPostCards().length > 0) break;
      await sleep(600);
    }
    if (helpers.isCheckpointOrLoginPage()) return done("checkpoint", { checkpoint: true });
    if (helpers.findPostCards().length === 0) return done("no posts found on page (layout not recognised)");

    const processed = new WeakSet();
    const sessionKeys = new Set();
    const queue = [];
    let consecutiveSeen = 0;
    let hiddenStreakMs = 0;
    let stopRequested = null;
    const start = Date.now();
    let lastTick = start;

    const flush = async () => {
      if (!queue.length) return;
      const batch = queue.splice(0, queue.length);
      const resp = await send({ type: "COLLECT_BATCH", segmentId: opts.segmentId, posts: batch });
      stats.sent += batch.length;
      if (resp?.stop) stopRequested = resp.stop;
    };

    while (true) {
      const now = Date.now();
      const gap = now - lastTick;
      lastTick = now;
      stats.steps += 1;

      if (helpers.isCheckpointOrLoginPage()) {
        await flush();
        return done("checkpoint", { checkpoint: true });
      }
      if (now - start >= opts.maxMs) {
        await flush();
        return done("time limit");
      }
      if (stopRequested) {
        await flush();
        return done(stopRequested);
      }

      if (document.visibilityState === "hidden") {
        hiddenStreakMs += gap;
        stats.hiddenMs += gap;
        await send({ type: "COLLECT_PROGRESS", segmentId: opts.segmentId, stats, paused: true });
        if (hiddenStreakMs >= opts.maxHiddenMs) {
          await flush();
          return done("window covered");
        }
        await sleep(3000);
        continue;
      }
      hiddenStreakMs = 0;

      // Read every card that appeared since the last step.
      const fresh = helpers.findPostCards().filter((c) => !processed.has(c.el));
      const extracted = [];
      for (const { el } of fresh) {
        processed.add(el);
        stats.cards += 1;
        const key = helpers.keyForCard(el);
        if (RELEVANT_HINT_RE.test(el.innerText || "")) {
          stats.expanded += await helpers.expandSeeMore(el);
        }
        const post = helpers.extractPost(el, opts.queryTag, key);
        if (post.skip) {
          if (post.skip === "promoted") stats.promoted += 1;
          continue;
        }
        if (sessionKeys.has(post.post_urn)) continue;
        sessionKeys.add(post.post_urn);
        extracted.push(post);
      }

      if (extracted.length) {
        stats.extracted += extracted.length;
        const resp = await send({ type: "COLLECT_SEEN_CHECK", keys: extracted.map((p) => p.post_urn) });
        const seen = new Set(resp?.seen || []);
        for (const post of extracted) {
          if (seen.has(post.post_urn)) {
            stats.alreadySeen += 1;
            consecutiveSeen += 1;
          } else {
            consecutiveSeen = 0;
            queue.push(post);
          }
        }
        if (queue.length >= BATCH_SIZE) await flush();
      }

      await send({ type: "COLLECT_PROGRESS", segmentId: opts.segmentId, stats, paused: false });

      if (stats.sent + queue.length >= opts.maxPosts) {
        await flush();
        return done("post limit");
      }
      if (consecutiveSeen >= opts.stopAfterSeen) {
        await flush();
        return done("reached posts already processed");
      }

      if (fresh.length === 0 && clickLoadMore()) {
        stats.loadMoreClicks += 1;
      }

      // Human-like pacing: mostly 2.5–5s, sometimes longer, occasionally a small scroll back.
      if (Math.random() < 0.08) scrollByAmount(-rand(200, 400));
      else scrollByAmount(rand(600, 1100));
      await sleep(Math.random() < 0.12 ? rand(6000, 12000) : rand(2500, 5000));
    }
  }

  window.__getHiredStartCollector = function (opts = {}) {
    run(opts).catch((err) =>
      send({ type: "SEGMENT_DONE", segmentId: opts.segmentId, reason: `error: ${err?.message || err}`, stats: {} })
    );
    return { started: true };
  };
})();
