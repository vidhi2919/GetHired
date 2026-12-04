// Feed-loading probe: auto-scrolls the LinkedIn home feed for a fixed time and
// measures whether new posts keep loading. It only counts posts: it clicks no
// posts or comments, and sends nothing to the backend, Gemini or Sheets.
// Requires content.js to be injected first (window.__getHiredHelpers).
(() => {
  if (window.__getHiredStartProbe) {
    return;
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const randomBetween = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

  const MAX_UNIQUE_POSTS = 300;
  const LOAD_MORE_RE = /^(show more (feed updates|results|posts)|load more( posts)?|see more posts)$/i;

  function getScroller() {
    const root = document.scrollingElement || document.documentElement;
    if (root.scrollHeight > window.innerHeight + 200) {
      return { el: null, kind: "window" };
    }
    // Some LinkedIn layouts scroll inside a container instead of the window.
    const candidates = document.querySelectorAll("main, main *, [role='main']");
    for (const el of candidates) {
      const style = getComputedStyle(el);
      if (/(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 200) {
        return { el, kind: "container" };
      }
    }
    return { el: null, kind: "window" };
  }

  function scrollByAmount(scroller, dy) {
    if (scroller.el) {
      scroller.el.scrollTop += dy;
    } else {
      window.scrollBy({ top: dy, behavior: "auto" });
    }
  }

  function scrollMetrics(scroller) {
    if (scroller.el) {
      return { y: Math.round(scroller.el.scrollTop), h: scroller.el.scrollHeight };
    }
    const root = document.scrollingElement || document.documentElement;
    return { y: Math.round(window.scrollY), h: root.scrollHeight };
  }

  function clickLoadMoreButton() {
    const buttons = document.querySelectorAll("main button, button");
    for (const btn of buttons) {
      const text = (btn.innerText || "").trim();
      if (text && LOAD_MORE_RE.test(text)) {
        try {
          btn.click();
          return text;
        } catch (_) {
          return null;
        }
      }
    }
    return null;
  }

  function summarize(report) {
    const steps = report.steps;
    const last = steps[steps.length - 1];
    const totalUnique = last ? last.uniq : 0;
    const uniqueAt = (sec) => {
      let val = 0;
      for (const s of steps) {
        if (s.t <= sec) val = s.uniq;
      }
      return val;
    };
    const elapsedSec = last ? last.t : 0;
    const lastTwoMinStart = Math.max(0, elapsedSec - 120);
    const newInLastTwoMin = totalUnique - uniqueAt(lastTwoMinStart);

    let longestStall = 0;
    let run = 0;
    for (const s of steps) {
      run = s.new === 0 ? run + 1 : 0;
      longestStall = Math.max(longestStall, run);
    }

    const ratios = steps.filter((s) => s.planned > 0).map((s) => s.gap / s.planned);
    const avgTimerRatio = ratios.length
      ? Math.round((ratios.reduce((a, b) => a + b, 0) / ratios.length) * 100) / 100
      : null;
    const maxGapSec = steps.length ? Math.round(Math.max(...steps.map((s) => s.gap)) / 1000) : 0;

    let verdict;
    if (report.checkpoint) {
      verdict = "STOPPED: LinkedIn login/security check detected";
    } else if (totalUnique >= 60 && newInLastTwoMin >= 10) {
      verdict = "WORKS: posts kept loading for the whole test";
    } else if (totalUnique <= 25 || (elapsedSec >= 150 && newInLastTwoMin === 0)) {
      verdict = "STALLED: feed stopped loading new posts";
    } else {
      verdict = "PARTIAL: posts loaded slowly or unevenly";
    }

    return {
      verdict,
      totalUnique,
      realUrns: report.realUrns,
      syntheticUrns: report.syntheticUrns,
      uniqueAt1Min: uniqueAt(60),
      uniqueAt3Min: uniqueAt(180),
      newInLastTwoMin,
      longestStallSteps: longestStall,
      steps: steps.length,
      elapsedSec,
      avgTimerRatio,
      maxGapSec,
      docHeightStart: steps.length ? steps[0].h : 0,
      docHeightEnd: last ? last.h : 0,
      visibilityStates: Array.from(new Set(steps.map((s) => s.vis))),
      loadMoreClicks: steps.filter((s) => s.btn).length,
    };
  }

  async function publish(report, final) {
    report.summary = summarize(report);
    report.final = final;
    try {
      await chrome.storage.local.set({ probeProgress: report });
    } catch (_) {
      // Extension reloaded mid-probe; nothing to report to.
    }
    if (final) {
      try {
        await chrome.runtime.sendMessage({ type: "PROBE_DONE", report });
      } catch (_) {
        // Background is notified via storage as a fallback.
      }
    }
  }

  async function runProbe(options) {
    const durationMs = options.durationMs || 5 * 60 * 1000;
    const helpers = window.__getHiredHelpers;
    const report = {
      mode: options.mode || "unknown",
      url: window.location.href,
      startedAt: Date.now(),
      durationMs,
      scroller: null,
      checkpoint: false,
      endReason: "",
      realUrns: 0,
      syntheticUrns: 0,
      steps: [],
    };

    if (!helpers) {
      report.endReason = "content.js helpers missing";
      await publish(report, true);
      return;
    }

    // Wait up to ~15s for the feed to render its first posts.
    for (let i = 0; i < 25; i++) {
      if (helpers.isCheckpointOrLoginPage()) break;
      if (helpers.findPostCards().length > 0) break;
      await sleep(600);
    }
    if (helpers.isCheckpointOrLoginPage()) {
      report.checkpoint = true;
      report.endReason = "checkpoint";
      await publish(report, true);
      return;
    }

    const seen = new Set();
    const start = Date.now();
    let stepNo = 0;
    let planned = 0;
    let lastTick = Date.now();

    while (true) {
      const now = Date.now();
      const gap = now - lastTick;
      lastTick = now;

      if (helpers.isCheckpointOrLoginPage()) {
        report.checkpoint = true;
        report.endReason = "checkpoint";
        break;
      }

      const cards = helpers.findPostCards();
      let newCount = 0;
      for (const c of cards) {
        if (!seen.has(c.urn)) {
          seen.add(c.urn);
          newCount += 1;
          if (c.urn.startsWith("urn:li:synthetic:")) report.syntheticUrns += 1;
          else report.realUrns += 1;
        }
      }

      const scroller = getScroller();
      report.scroller = scroller.kind;
      const clicked = newCount === 0 ? clickLoadMoreButton() : null;
      const metrics = scrollMetrics(scroller);

      report.steps.push({
        s: stepNo,
        t: Math.round((now - start) / 1000),
        gap,
        planned,
        dom: cards.length,
        uniq: seen.size,
        new: newCount,
        h: metrics.h,
        y: metrics.y,
        vis: document.visibilityState,
        btn: clicked,
      });
      await publish(report, false);

      if (now - start >= durationMs) {
        report.endReason = "duration reached";
        break;
      }
      if (seen.size >= MAX_UNIQUE_POSTS) {
        report.endReason = "post cap reached";
        break;
      }

      // Human-like pacing: mostly 2.5–5s reads, sometimes a longer pause,
      // occasionally a small scroll back up.
      if (Math.random() < 0.08) {
        scrollByAmount(scroller, -randomBetween(200, 400));
      } else {
        scrollByAmount(scroller, randomBetween(600, 1100));
      }
      planned = Math.random() < 0.12 ? randomBetween(6000, 12000) : randomBetween(2500, 5000);
      await sleep(planned);
      stepNo += 1;
    }

    await publish(report, true);
  }

  window.__getHiredStartProbe = function (options = {}) {
    runProbe(options).catch(async (err) => {
      try {
        await chrome.runtime.sendMessage({
          type: "PROBE_DONE",
          report: { error: err?.message || String(err), final: true },
        });
      } catch (_) {
        // ignore
      }
    });
    return { started: true };
  };
})();
