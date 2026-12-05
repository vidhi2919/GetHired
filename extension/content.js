// Shared DOM helpers for LinkedIn pages, injected before collector.js / probe.js.
// Exposes window.__getHiredHelpers.
(() => {
  if (window.__getHiredHelpers) {
    return;
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function isCheckpointOrLoginPage() {
    const path = window.location.pathname.toLowerCase();
    if (
      path.includes("/login") ||
      path.includes("/uas/") ||
      path.includes("/checkpoint") ||
      path.includes("/challenge") ||
      path.includes("/authwall")
    ) {
      return true;
    }
    const hasPasswordInput = Boolean(document.querySelector('input[type="password"]'));
    const bodySnippet = (document.body?.innerText || "").slice(0, 1200).toLowerCase();
    return (
      hasPasswordInput ||
      bodySnippet.includes("let's do a quick security check") ||
      bodySnippet.includes("verify you're human")
    );
  }

  // ---------------------------------------------------------------------------
  // Card detection
  // ---------------------------------------------------------------------------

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

  function findRealUrn(card) {
    for (const name of ["data-urn", "data-id", "data-chameleon-result-urn", "data-entity-urn"]) {
      const urn = extractUrnFromString(card.getAttribute(name));
      if (urn) return urn;
    }
    const attrNode = card.querySelector(
      '[data-urn*="activity"], [data-urn*="ugcPost"], [data-id*="activity"], [data-entity-urn*="activity"]'
    );
    if (attrNode) {
      for (const name of ["data-urn", "data-id", "data-entity-urn"]) {
        const urn = extractUrnFromString(attrNode.getAttribute(name));
        if (urn) return urn;
      }
    }
    for (const a of card.querySelectorAll('a[href*="activity"], a[href*="ugcPost"], a[href*="/feed/update/"]')) {
      const urn = extractUrnFromString(a.href || a.getAttribute("href") || "");
      if (urn) return urn;
    }
    return null;
  }

  // 64-bit FNV-1a (two 32-bit lanes) over a string, hex encoded.
  function hash64(text) {
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193 ^ 0x5bd1e995;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 16777619);
      h2 = Math.imul(h2 ^ c, 2246822519);
    }
    return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
  }

  const CARD_SELECTORS = [
    '[data-urn*="urn:li:activity:"]',
    '[data-urn*="urn:li:ugcPost:"]',
    '[data-id*="urn:li:activity:"]',
    '[data-chameleon-result-urn*="urn:li:activity:"]',
    '[data-view-name="feed-full-update"]',
    "div.feed-shared-update-v2",
    "li.reusable-search__result-container",
    'main [role="listitem"]',
    '[componentkey^="update-card"]',
  ];
  const OUTER_CARD_SELECTOR = CARD_SELECTORS.join(", ");

  // Returns [{ el }] for each top-level post card currently in the DOM.
  function findPostCards() {
    const cards = [];
    for (const el of document.querySelectorAll(OUTER_CARD_SELECTOR)) {
      if ((el.innerText || "").trim().length < 50) continue;
      // Skip nested matches (e.g. comment list items inside a post).
      const parentCard = el.parentElement?.closest(OUTER_CARD_SELECTOR);
      if (parentCard) continue;
      cards.push({ el, urn: findRealUrn(el) });
    }
    return cards;
  }

  // ---------------------------------------------------------------------------
  // Post extraction
  // ---------------------------------------------------------------------------

  const SEE_MORE_RE = /^(?:…|\.{3})?\s*(?:see\s+)?more$/i;
  const TIME_RE = /^(\d+\s?(s|m|h|d|w|mo|y|yr|min|mins|hr|hrs|minutes?|hours?|days?|weeks?|months?|years?))(\s+ago)?\b/i;
  const NOISE_LINE_RE =
    /^(like|comment|comments|repost|reposts|send|share|follow|\+ ?follow|following|connect|message|save|more|see more|…more|… more|show translation|see translation|edited|promoted|verified|book an appointment|visit my website|view my newsletter|view profile|reply|load more|show more|•|·|\d+|\d+(\.\d+)?k?|[\d,]+ (reactions?|comments?|reposts?|likes?|followers?|impressions?)|(1st|2nd|3rd\+?)|• (1st|2nd|3rd\+?)|feed post|.*\b(likes|loves|celebrates|supports|finds this|reposted|commented on) this.*)$/i;
  const SOCIAL_CONTEXT_RE = /(likes|loves|celebrates|supports|finds this|reposted|commented on|follows|is hiring)\b/i;

  function cardLines(card) {
    return (card.innerText || "")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
  }

  function isPromoted(lines) {
    return lines.slice(0, 8).some((l) => /^promoted\b/i.test(l));
  }

  function extractPostedAge(lines) {
    for (const l of lines.slice(0, 10)) {
      const m = l.replace(/^•\s*/, "").match(TIME_RE);
      if (m) return m[1];
    }
    return "";
  }

  function extractBodyText(card, lines) {
    const selectors = [
      '[data-testid="expandable-text-box"]',
      ".update-components-text",
      ".feed-shared-update-v2__description",
      ".feed-shared-inline-show-more-text",
      '[data-view-name="feed-commentary"]',
    ];
    for (const sel of selectors) {
      const text = (card.querySelector(sel)?.innerText || "").trim();
      if (text.length > 20) return { text, fromSelector: true };
    }
    // New layout: no stable body element; keep the card text minus UI chrome.
    const kept = lines.filter((l) => !NOISE_LINE_RE.test(l) && !TIME_RE.test(l.replace(/^•\s*/, "")));
    return { text: kept.join("\n"), fromSelector: false };
  }

  // Stable key: author + the first 150 characters of the post text. The start
  // of a post is the same whether or not "…more" was expanded, and it does not
  // change when "3h" becomes "9h" (time lines are removed from the body).
  function contentKey(bodyText, authorUrl = "") {
    const normalized = bodyText
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !SOCIAL_CONTEXT_RE.test(l) && !NOISE_LINE_RE.test(l))
      .join(" ")
      .replace(/(…|\.{3})\s*(see\s+)?more\b/gi, " ")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
    return `key:${hash64(`${authorUrl}|${normalized.slice(0, 150)}`)}`;
  }

  function cleanProfileUrl(href) {
    const m = (href || "").match(/^https:\/\/www\.linkedin\.com\/(in|company|school)\/([^/?#]+)/i);
    return m ? `https://www.linkedin.com/${m[1].toLowerCase()}/${m[2]}/` : null;
  }

  function authorActivityUrl(profileUrl) {
    if (!profileUrl) return null;
    if (profileUrl.includes("/in/")) return `${profileUrl}recent-activity/all/`;
    return `${profileUrl}posts/`;
  }

  function extractAuthor(card, lines) {
    const seen = new Map();
    for (const a of card.querySelectorAll('a[href*="linkedin.com/in/"], a[href*="linkedin.com/company/"], a[href^="/in/"], a[href^="/company/"]')) {
      const url = cleanProfileUrl(a.href || "");
      if (!url || seen.has(url)) continue;
      const label = (a.innerText || a.getAttribute("aria-label") || "")
        .split("\n")[0]
        .replace(/^view\s+/i, "")
        .replace(/[’']s\s+(profile|graphic link).*$/i, "")
        .replace(/\s*[•·].*$/, "")
        .trim();
      seen.set(url, label);
      if (seen.size >= 3) break;
    }
    const entries = [...seen.entries()];
    if (!entries.length) return { author: "", authorUrl: "" };
    // "X likes this" / "X reposted this" headers name someone other than the author.
    const hasSocialContext = lines.slice(0, 2).some((l) => SOCIAL_CONTEXT_RE.test(l));
    const [url, label] = hasSocialContext && entries.length > 1 ? entries[1] : entries[0];
    return { author: label || "", authorUrl: url };
  }

  function findPostLink(card) {
    for (const a of card.querySelectorAll('a[href*="/feed/update/"], a[href*="/posts/"]')) {
      const href = (a.href || "").split("?")[0];
      if (/linkedin\.com\/(feed\/update\/urn:li:|posts\/)/.test(href)) return href;
    }
    return null;
  }

  function isUsefulLink(href) {
    if (!href) return false;
    const lower = href.toLowerCase();
    if (lower.startsWith("mailto:")) return true;
    if (!lower.startsWith("http")) return false;
    if (lower.includes("lnkd.in/")) return true;
    if (lower.includes("docs.google.com/forms") || lower.includes("forms.gle/")) return true;
    if (lower.includes("linkedin.com/")) return false;
    return true;
  }

  function extractLinks(card) {
    const urls = new Set();
    for (const a of card.querySelectorAll("a[href]")) {
      const href = a.href || a.getAttribute("href") || "";
      if (isUsefulLink(href)) urls.add(href);
    }
    return Array.from(urls).slice(0, 15);
  }

  function readVisibleComments(card) {
    const nodes = card.querySelectorAll(
      ".comments-comment-item__main-content, .comments-comment-entity__content, [data-testid*='comment'] [dir='ltr']"
    );
    const out = [];
    for (const node of nodes) {
      const txt = (node.innerText || "").trim();
      if (txt) out.push(txt.slice(0, 800));
      if (out.length >= 3) break;
    }
    return out;
  }

  // Click the post's own "…more" so the full text (stipend, email, form) is in the DOM.
  async function expandSeeMore(card) {
    let clicked = 0;
    for (const btn of card.querySelectorAll("button, span[role='button'], a[role='button']")) {
      const text = (btn.innerText || "").trim();
      const label = btn.getAttribute("aria-label") || "";
      if (SEE_MORE_RE.test(text) || /^see more/i.test(label)) {
        try {
          btn.click();
          clicked += 1;
          await sleep(160 + Math.floor(Math.random() * 200));
        } catch (_) {
          // Detached node
        }
      }
      if (clicked >= 2) break;
    }
    return clicked;
  }

  // Key for a card as it is right now. Call this BEFORE expanding "…more":
  // posts always arrive collapsed, so the collapsed text gives the same key
  // every time the post is seen.
  function keyForCard(card) {
    const realUrn = findRealUrn(card);
    if (realUrn) return realUrn;
    const lines = cardLines(card);
    const { authorUrl } = extractAuthor(card, lines);
    return contentKey(extractBodyText(card, lines).text, authorUrl || "");
  }

  // Returns a RawPost-shaped object for the backend, or { skip: reason }.
  // Pass the key from keyForCard() taken before expanding the post.
  function extractPost(card, queryTag, precomputedKey = null) {
    const lines = cardLines(card);
    if (isPromoted(lines)) return { skip: "promoted" };

    const { text: bodyText } = extractBodyText(card, lines);
    if (!bodyText || bodyText.length < 30) return { skip: "empty" };

    const realUrn = findRealUrn(card);
    const postLink = findPostLink(card);
    const { author, authorUrl } = extractAuthor(card, lines);

    let postUrl;
    let linkKind;
    if (postLink) {
      postUrl = postLink;
      linkKind = "post";
    } else if (realUrn) {
      postUrl = `https://www.linkedin.com/feed/update/${realUrn}/`;
      linkKind = "post";
    } else if (authorUrl) {
      postUrl = authorActivityUrl(authorUrl);
      linkKind = "author_activity";
    } else {
      postUrl = window.location.href.split("?")[0];
      linkKind = "page";
    }

    return {
      post_urn: realUrn || precomputedKey || contentKey(bodyText, authorUrl || ""),
      post_url: postUrl,
      post_link_kind: linkKind,
      author,
      author_url: authorUrl || "",
      posted_age: extractPostedAge(lines),
      body_text: bodyText.slice(0, 6000),
      comments_text: readVisibleComments(card),
      extracted_links: extractLinks(card),
      query_tag: queryTag || "",
    };
  }

  window.__getHiredHelpers = {
    findPostCards,
    isCheckpointOrLoginPage,
    expandSeeMore,
    extractPost,
    keyForCard,
    contentKey,
  };
})();
