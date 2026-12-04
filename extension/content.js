(() => {
  if (window.__getHiredExtractPosts) {
    return;
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const randomBetween = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

  function isCheckpointOrLoginPage() {
    const path = window.location.pathname.toLowerCase();
    if (
      path.includes("/login") ||
      path.includes("/uas/") ||
      path.includes("/checkpoint") ||
      path.includes("/challenge")
    ) {
      return true;
    }
    const hasPasswordInput = Boolean(document.querySelector('input[type="password"]'));
    const bodySnippet = (document.body?.innerText || "").slice(0, 1200).toLowerCase();
    if (
      hasPasswordInput ||
      bodySnippet.includes("let's do a quick security check") ||
      bodySnippet.includes("verify you're human")
    ) {
      return true;
    }
    return false;
  }

  function extractUrnFromString(str) {
    if (!str) return null;
    const activityUrn = str.match(/urn:li:activity:(\d+)/);
    if (activityUrn) return `urn:li:activity:${activityUrn[1]}`;
    const ugcUrn = str.match(/urn:li:ugcPost:(\d+)/);
    if (ugcUrn) return `urn:li:ugcPost:${ugcUrn[1]}`;
    const postsSlug = str.match(/-activity-(\d{15,})/);
    if (postsSlug) return `urn:li:activity:${postsSlug[1]}`;
    return null;
  }

  function hashFallbackUrn(text) {
    let hash = 2166136261;
    const sample = text.slice(0, 240);
    for (let i = 0; i < sample.length; i++) {
      hash ^= sample.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return `urn:li:synthetic:${(hash >>> 0).toString(16)}`;
  }

  function extractPostInfo(card) {
    const attrs = [
      card.getAttribute("data-urn"),
      card.getAttribute("data-id"),
      card.getAttribute("data-chameleon-result-urn"),
      card.getAttribute("data-entity-urn"),
    ];
    for (const val of attrs) {
      const urn = extractUrnFromString(val);
      if (urn) {
        return { urn, url: `https://www.linkedin.com/feed/update/${urn}/` };
      }
    }

    const attrNode = card.querySelector(
      '[data-urn*="activity"], [data-urn*="ugcPost"], [data-id*="activity"], [data-entity-urn*="activity"]'
    );
    if (attrNode) {
      for (const aName of ["data-urn", "data-id", "data-entity-urn"]) {
        const urn = extractUrnFromString(attrNode.getAttribute(aName));
        if (urn) {
          return { urn, url: `https://www.linkedin.com/feed/update/${urn}/` };
        }
      }
    }

    const links = card.querySelectorAll(
      'a[href*="urn:li:activity:"], a[href*="urn:li:ugcPost:"], a[href*="/feed/update/"], a[href*="/posts/"]'
    );
    for (const a of links) {
      const href = a.href || a.getAttribute("href") || "";
      const urn = extractUrnFromString(href);
      if (urn) {
        const cleanUrl = href.split("?")[0];
        return {
          urn,
          url: cleanUrl.startsWith("http") ? cleanUrl : `https://www.linkedin.com/feed/update/${urn}/`,
        };
      }
    }

    // Fallback: some SDUI cards embed URNs in outerHTML attributes or componentkeys
    const htmlUrn = extractUrnFromString((card.outerHTML || card.innerHTML || "").slice(0, 30000));
    if (htmlUrn) {
      return { urn: htmlUrn, url: `https://www.linkedin.com/feed/update/${htmlUrn}/` };
    }

    const txt = (card.innerText || "").trim();
    if (txt.length > 80) {
      const syn = hashFallbackUrn(txt);
      return { urn: syn, url: window.location.href };
    }
    return null;
  }

  function findPostCards() {
    const selectors = [
      '[data-urn*="urn:li:activity:"]',
      '[data-urn*="urn:li:ugcPost:"]',
      '[data-id*="urn:li:activity:"]',
      '[data-chameleon-result-urn*="urn:li:activity:"]',
      '[data-view-name="feed-full-update"]',
      'div.feed-shared-update-v2',
      'li.reusable-search__result-container',
      'main [role="listitem"]',
    ];
    const candidates = Array.from(document.querySelectorAll(selectors.join(", ")));

    const seen = new Set();
    const cards = [];
    for (const el of candidates) {
      const textLen = (el.innerText || "").trim().length;
      if (textLen < 50) continue;

      const info = extractPostInfo(el);
      if (!info || seen.has(info.urn)) continue;

      // Avoid picking an inner wrapper if an ancestor already represents the same card
      const parentCard = el.parentElement?.closest(
        '[data-view-name="feed-full-update"], div.feed-shared-update-v2, li.reusable-search__result-container'
      );
      if (parentCard && parentCard !== el) continue;

      seen.add(info.urn);
      cards.push({ urn: info.urn, url: info.url, el });
    }
    return cards;
  }

  async function expandSeeMore(card) {
    const buttons = card.querySelectorAll("button, span[role='button'], a[role='button']");
    for (const btn of buttons) {
      const text = (btn.innerText || "").trim().toLowerCase();
      if (/^(\.\.\.\s*)?(see\s+)?more$/.test(text)) {
        try {
          btn.click();
          await sleep(140);
        } catch (_) {
          // Ignore click failures on detached nodes
        }
      }
    }
  }

  function extractAuthor(card) {
    const selectors = [
      ".update-components-actor__title span[dir='ltr']",
      ".update-components-actor__name span[aria-hidden='true']",
      ".update-components-actor__title",
      'a[href*="/in/"] span[aria-hidden="true"]',
      'a[href*="/company/"] span[aria-hidden="true"]',
    ];
    for (const sel of selectors) {
      const node = card.querySelector(sel);
      const val = (node?.innerText || "").trim();
      if (val) return val.split("\n")[0].trim();
    }
    return "";
  }

  function extractPostedAge(card) {
    const sub = card.querySelector(".update-components-actor__sub-description");
    if (!sub) return "";
    return (sub.innerText || "").split("•")[0].trim();
  }

  function extractBodyText(card) {
    const selectors = [
      ".update-components-text",
      ".feed-shared-update-v2__description",
      ".feed-shared-inline-show-more-text",
      '[data-testid="expandable-text-box"]',
    ];
    for (const sel of selectors) {
      const node = card.querySelector(sel);
      const text = (node?.innerText || "").trim();
      if (text.length > 20) return text;
    }
    return (card.innerText || "").trim();
  }

  function isUsefulLink(href) {
    if (!href) return false;
    const lower = href.toLowerCase();
    if (lower.startsWith("mailto:")) return true;
    if (!lower.startsWith("http")) return false;
    if (lower.includes("lnkd.in/")) return true;
    if (lower.includes("docs.google.com/forms") || lower.includes("forms.gle/")) return true;
    if (
      lower.includes("linkedin.com/in/") ||
      lower.includes("linkedin.com/company/") ||
      lower.includes("linkedin.com/feed/hashtag") ||
      lower.includes("linkedin.com/search/")
    ) {
      return false;
    }
    return true;
  }

  function extractLinks(root) {
    const urls = new Set();
    const anchors = root.querySelectorAll("a[href]");
    for (const a of anchors) {
      const href = a.href || a.getAttribute("href") || "";
      if (isUsefulLink(href)) {
        urls.add(href);
      }
    }
    return Array.from(urls);
  }

  function readComments(card) {
    const commentNodes = card.querySelectorAll(
      ".comments-comment-item__main-content, .comments-comment-entity__content"
    );
    const out = [];
    for (const node of commentNodes) {
      const txt = (node.innerText || "").trim();
      if (txt) out.push(txt);
      if (out.length >= 3) break;
    }
    return out;
  }

  async function maybeFetchComments(card, bodyText, currentLinks) {
    let comments = readComments(card);
    if (comments.length > 0) return comments;

    const lower = bodyText.toLowerCase();
    const hasDirectTarget =
      /@[a-z0-9.-]+\.[a-z]{2,}/i.test(bodyText) ||
      currentLinks.some((u) => u.includes("docs.google.com/forms") || u.includes("forms.gle"));
    const hintsComment =
      lower.includes("comment") || lower.includes("below") || lower.includes("first link");

    if (!hasDirectTarget || hintsComment) {
      const commentBtn = card.querySelector(
        'button[aria-label*="Comment" i], button.comment-button'
      );
      if (commentBtn) {
        try {
          commentBtn.click();
          await sleep(1100);
          comments = readComments(card);
        } catch (_) {
          // Ignore if comments drawer doesn't open
        }
      }
    }
    return comments;
  }

  // Shared with probe.js (feed-loading test) so both use the same card detection.
  window.__getHiredHelpers = { findPostCards, isCheckpointOrLoginPage };

  window.__getHiredExtractPosts = async function (options = {}) {
    const maxPosts = options.maxPosts || 30;
    const queryTag = options.queryTag || "";
    const skipScroll = Boolean(options.skipScroll);

    // Wait briefly for LinkedIn SPA content to hydrate
    for (let i = 0; i < 18; i++) {
      if (isCheckpointOrLoginPage()) {
        return { status: "checkpoint", posts: [], debug: { url: window.location.href } };
      }
      if (findPostCards().length > 0) break;
      await sleep(600);
    }

    if (isCheckpointOrLoginPage()) {
      return { status: "checkpoint", posts: [], debug: { url: window.location.href } };
    }

    if (!skipScroll) {
      // Gentle human-like scroll to load ~maxPosts items
      let lastCount = 0;
      for (let step = 0; step < 7; step++) {
        const cards = findPostCards();
        if (cards.length >= maxPosts) break;
        if (step > 2 && cards.length === lastCount) break;
        lastCount = cards.length;
        window.scrollBy({ top: randomBetween(850, 1250), behavior: "smooth" });
        await sleep(randomBetween(1500, 2400));
        if (isCheckpointOrLoginPage()) {
          return { status: "checkpoint", posts: [], debug: { url: window.location.href } };
        }
      }
    }

    const cards = findPostCards().slice(0, maxPosts);
    const posts = [];

    for (const { urn, url, el } of cards) {
      await expandSeeMore(el);
      const bodyText = extractBodyText(el);
      if (!bodyText) continue;

      const linksBeforeComments = extractLinks(el);
      const commentsText = await maybeFetchComments(el, bodyText, linksBeforeComments);
      const allLinks = extractLinks(el);

      posts.push({
        post_urn: urn,
        post_url: url,
        author: extractAuthor(el),
        posted_age: extractPostedAge(el),
        body_text: bodyText,
        comments_text: commentsText,
        extracted_links: allLinks,
        query_tag: queryTag,
      });
    }

    const mainText = (document.querySelector("main")?.innerText || document.body?.innerText || "")
      .replace(/\s+/g, " ")
      .slice(0, 300);

    return {
      status: "ok",
      posts,
      debug: {
        queryTag,
        url: window.location.href,
        title: document.title,
        cardsFound: cards.length,
        mainTextSnippet: mainText,
      },
    };
  };
})();
