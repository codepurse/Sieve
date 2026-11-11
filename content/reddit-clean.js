// content/reddit-clean.js
// Sieve — Site Cleanup driver for Reddit (www.reddit.com).
//
// Like content/google-clean.js, this reads the user's switches and puts one
// class per enabled switch on <html>; content/reddit-clean.css, injected
// alongside it at document_start, does the hiding.
//
// The part Google does not need: Reddit draws some of its page inside shadow
// roots, which a page stylesheet cannot reach. The score between the vote
// arrows lives in the shadow root of each <shreddit-post> and
// <shreddit-comment-action-row>; the search box's dropdown (trending searches,
// the Answers "Ask" row) lives in <reddit-search-large>'s. For those, this
// script keeps ONE constructed stylesheet holding the rules of the switches
// that are on, and adopts it into each of those components as it appears.
// Changing a switch rewrites that one sheet, and every component follows.
// Adopting a sheet adds no nodes, so it cannot disturb how Reddit renders.
//
// Reddit changes page without reloading. The stylesheet follows by itself (it
// keys off the route Reddit stamps on <shreddit-app>), and new components are
// found by a MutationObserver, which only runs while a shadow switch is on.
//
// Settings shape (chrome.storage.local), shared with the other cards:
//   siteCleanup: { reddit: { enabled, hideHomeFeed, … }, youtube: { … }, … }
// A missing key means "off": with no settings this script does nothing and
// Reddit looks untouched. If it ever throws, the user gets a normal Reddit.

(() => {
  "use strict";

  if (window.__sieveRedditClean) return;
  window.__sieveRedditClean = true;

  const STORAGE_KEY = "siteCleanup";
  const SITE = "reddit";

  // toggle key -> the <html> class that content/reddit-clean.css keys off
  const CLASSES = {
    hideHomeFeed: "sv-r-hide-home",
    hideTrending: "sv-r-hide-trending",
    hideCommunitySuggestions: "sv-r-hide-communities",
    hideRelatedPosts: "sv-r-hide-related",
    hideAnswers: "sv-r-hide-answers",
    hideVoteCounts: "sv-r-hide-votes",
    hideSignupPrompts: "sv-r-hide-signup",
  };

  // The components whose shadow roots get the sheet, and what each switch
  // hides in there. Verified on www.reddit.com, November 2026:
  //   score    [data-post-click-location=vote] / .rpl-vote-button-group, each
  //            holding the upvote button, a <faceplate-number>, the downvote
  //   trending ul#reddit-trending-searches-partial-container is the dropdown
  //            of an EMPTY search box; once you type, Reddit swaps in
  //            ul#reddit-typeahead-results-partial-container, which stays
  //   Ask      faceplate-search-input > [slot=footer], the Answers row
  const SHADOW_HOSTS = "shreddit-post, shreddit-comment-action-row, reddit-search-large";
  const SHADOW_RULES = {
    hideVoteCounts:
      '[data-post-click-location="vote"] faceplate-number, .rpl-vote-button-group faceplate-number',
    hideTrending: "#reddit-trending-searches-partial-container",
    hideAnswers: 'faceplate-search-input > [slot="footer"]',
  };

  function read(bag) {
    return (bag && bag[SITE]) || {};
  }

  // --- the shadow-root sheet ------------------------------------------------

  let sheet = null; // created on first need; null if this browser can't
  let unsupported = false;
  const adopted = new WeakSet(); // shadow roots already carrying the sheet
  const pending = new Map(); // host -> tries, for hosts not upgraded yet
  let observer = null;
  let retryTimer = 0;

  const MAX_TRIES = 60; // ~18 s at RETRY_MS: Reddit upgrades its components late
  const RETRY_MS = 300;

  function shadowText(settings) {
    if (!settings.enabled) return "";
    const selectors = Object.keys(SHADOW_RULES)
      .filter((key) => settings[key])
      .map((key) => SHADOW_RULES[key]);
    return selectors.length ? `${selectors.join(",\n")} { display: none !important; }` : "";
  }

  function adopt(host) {
    const root = host.shadowRoot;
    if (!root) return false;
    if (adopted.has(root)) return true;
    try {
      root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
      adopted.add(root);
    } catch {
      // Not on this browser (or Reddit froze the list): stop trying anywhere.
      unsupported = true;
      stopWatching();
    }
    return true;
  }

  function consider(host) {
    if (!adopt(host) && !unsupported) {
      // The component exists but Reddit hasn't drawn it yet.
      if (!pending.has(host)) pending.set(host, 0);
      scheduleRetry();
    }
  }

  function scan(node) {
    if (node.nodeType !== 1) return;
    if (node.matches(SHADOW_HOSTS)) consider(node);
    if (node.firstElementChild) for (const host of node.querySelectorAll(SHADOW_HOSTS)) consider(host);
  }

  function scheduleRetry() {
    if (retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = 0;
      for (const [host, tries] of pending) {
        if (adopt(host) || !host.isConnected || tries + 1 >= MAX_TRIES) pending.delete(host);
        else pending.set(host, tries + 1);
      }
      if (pending.size && observer) scheduleRetry();
    }, RETRY_MS);
  }

  function startWatching() {
    if (observer || unsupported) return;
    observer = new MutationObserver((records) => {
      for (const r of records) for (const n of r.addedNodes) scan(n);
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
    scan(document.documentElement);
  }

  function stopWatching() {
    if (observer) observer.disconnect();
    observer = null;
    pending.clear();
    clearTimeout(retryTimer);
    retryTimer = 0;
  }

  function applyShadow(settings) {
    const text = shadowText(settings);
    if (!sheet) {
      if (!text) return; // nothing to put in there yet
      try {
        sheet = new CSSStyleSheet();
      } catch {
        unsupported = true; // no constructable sheets: the page switches still work
        return;
      }
    }
    sheet.replaceSync(text);
    // Roots that already carry the sheet follow the rewrite. Only watch for new
    // components while there is something in it.
    if (text) startWatching();
    else stopWatching();
  }

  // --- apply ----------------------------------------------------------------

  function apply(settings) {
    const root = document.documentElement;
    for (const [key, cls] of Object.entries(CLASSES)) {
      root.classList.toggle(cls, !!settings.enabled && !!settings[key]);
    }
    try {
      applyShadow(settings);
    } catch {
      // A shadow-root failure must never take the page switches with it.
    }
  }

  chrome.storage.local
    .get({ [STORAGE_KEY]: {} })
    .then((stored) => apply(read(stored[STORAGE_KEY])))
    .catch(() => {}); // no settings readable = leave Reddit alone

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes[STORAGE_KEY]) return;
    apply(read(changes[STORAGE_KEY].newValue));
  });
})();
