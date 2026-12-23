// content/popup-hijack-bridge.js
// Sieve — Popup & Click Hijack Blocker (isolated-world half) — STRICT mode.
//
// The MAIN-world half (popup-hijack-blocker.js) does the actual blocking but
// can't use chrome.* APIs. This isolated companion owns what needs them:
//   - reads the popupHijackEnabled toggle, the per-site whitelist and the shared
//     allowlist, and tells the MAIN half whether to act on THIS page
//   - forwards each blocked popup to the background relay (chrome.storage.session)
//
// It does NOT write the whitelist. It used to, on a message from the MAIN half —
// see the note on the message listener for why that had to go.
//
// It SPEAKS to the MAIN half through events whose names the page cannot know
// ("On and off" in the other file). It LISTENS over window.postMessage on the
// shared window, which is READABLE AND FORGEABLE BY THE PAGE, because both
// halves live in the same window; treat everything arriving as untrusted input.

(() => {
  "use strict";

  if (window.__sievePopupHijackBridgeActive) return;
  window.__sievePopupHijackBridgeActive = true;

  const TAG = "__sievePopupHijack";
  const ENABLED_KEY = "popupHijackEnabled"; // chrome.storage.local, OFF by default
  const WHITELIST_KEY = "popupHijackWhitelist"; // array of hostnames allowed to open popups
  const DEFAULTS = { [ENABLED_KEY]: false, [WHITELIST_KEY]: [], allowlist: [] };

  // The site in the address bar, which is what both lists are about: a player
  // or a payment form in a frame of an allowed site is part of that site. A
  // frame from elsewhere cannot read the top address, but Chrome tells it which
  // site that is. Where the browser does not, the frame goes by its own.
  let host = location.hostname;
  try {
    host = window.top.location.hostname;
  } catch {
    try {
      host = new URL([...location.ancestorOrigins].pop()).hostname;
    } catch {
      /* no ancestorOrigins, or a top page without a site of its own */
    }
  }

  let on = null; // blocking on this page? null until storage has answered

  // ---------------------------------------------------------------------------
  // Talk to the MAIN half
  // ---------------------------------------------------------------------------
  const key = crypto.getRandomValues(new Uint32Array(4)).join("-");
  function pushConfig() {
    if (on !== null) window.dispatchEvent(new Event(key + (on ? "1" : "0")));
  }
  function offerKey() {
    window.dispatchEvent(new CustomEvent(TAG, { detail: key }));
    pushConfig();
  }
  // Answered once: after that the MAIN half has the key and nobody else may ask.
  window.addEventListener(TAG + "?", offerKey, { once: true });
  offerKey();

  window.addEventListener(
    "message",
    (event) => {
      if (event.source !== window) return;
      const d = event.data;
      if (!d || d[TAG] !== true || d.dir !== "to-bridge") return;

      // NOTHING HERE MAY CHANGE STORED STATE.
      //
      // This listener cannot tell a message from the MAIN-world half apart from
      // one the page sent itself: the two halves share a window, so
      // `event.source === window` is true for both, and any token they exchange
      // is readable by a page listening on that same window. There is no fix
      // for that at this layer — so the rule is that this channel may only
      // carry things it is safe for a hostile page to say.
      //
      // It used to carry "whitelist-add", which wrote the current host into
      // popupHijackWhitelist. Any page could post that one line and permanently
      // exempt itself from the Popup & Click Hijack Blocker — the sites this
      // module exists to stop being the obvious ones to do it. That case is
      // gone; the whitelist is now only written from the toolbar popup, which a
      // page cannot reach. See the note in content/popup-hijack-blocker.js.
      if (d.kind === "blocked" && d.entry) {
        // Safe to forge: the worst a page achieves is putting a line in its own
        // tab's blocked-popup list, which is per-tab, capped, and rendered as
        // text. It cannot change a setting.
        forwardBlocked(d.entry);
      }
    },
    false
  );

  // ---------------------------------------------------------------------------
  // Persist a blocked popup to the background relay (session storage).
  // ---------------------------------------------------------------------------
  function forwardBlocked(entry) {
    const rec = {
      url: String(entry.url || ""),
      reason: String(entry.reason || ""),
      target: String(entry.target || ""),
      pageUrl: String(entry.pageUrl || location.href),
      time: Number(entry.time) || Date.now(),
    };
    try {
      const p = chrome.runtime.sendMessage({ type: "POPUP_HIJACK_BLOCKED", entry: rec });
      if (p && typeof p.catch === "function") p.catch(() => {});
    } catch {
      /* service worker asleep / context invalidated */
    }
  }

  // ---------------------------------------------------------------------------
  // Whitelist
  // ---------------------------------------------------------------------------
  //
  // READ ONLY, deliberately. This file used to have addCurrentHostToWhitelist(),
  // reachable from a postMessage, which meant any page could permanently exempt
  // itself. There is no writer here now and there should not be one: the only
  // place the whitelist is written is the toolbar popup ("Allow popups on
  // <host>" in popup/popup.js), which the page cannot reach.

  // ---------------------------------------------------------------------------
  // Load config
  // ---------------------------------------------------------------------------
  // ---------------------------------------------------------------------------
  // The shared read.
  //
  // This file, overlay-detector.js and link-hijack-detector.js are one manifest
  // entry, share one isolated world, and all three want popupHijackEnabled. They
  // each used to fetch it themselves, which on a page with forty iframes is a
  // hundred and twenty IPC round-trips at document_start — the most
  // latency-sensitive moment there is — plus a hundred and twenty
  // storage.onChanged listeners left registered afterwards.
  //
  // So the bridge does the one read and publishes it. The other two await this
  // promise instead of asking the browser. Published on `window` rather than
  // passed around because the three are separate IIFEs with no shared scope; the
  // world is isolated, so the page cannot see or forge it.
  const SHARED = (window.__sieveHijackConfig = window.__sieveHijackConfig || {});
  SHARED.subscribers = SHARED.subscribers || new Set();

  function publish() {
    SHARED.enabled = on; // off for an allowed site too, so they stand down there
    for (const fn of SHARED.subscribers) {
      try {
        fn(SHARED.enabled);
      } catch {
        /* one bad subscriber must not stop the others */
      }
    }
  }

  let resolveReady;
  SHARED.ready = new Promise((resolve) => {
    resolveReady = resolve;
  });
  // Subscribe to later changes. Returns the value at the time of subscribing so
  // a caller does not need to await separately.
  SHARED.subscribe = (fn) => {
    SHARED.subscribers.add(fn);
    return SHARED.ready.then(() => SHARED.enabled);
  };

  // The whitelist holds exact hosts; the shared allowlist covers subdomains.
  const bare = (value) => String(value).trim().toLowerCase().replace(/^www\./, "");

  async function loadConfig() {
    let next = false;
    try {
      const stored = await chrome.storage.local.get(DEFAULTS);
      next =
        !!stored[ENABLED_KEY] &&
        ![].concat(stored[WHITELIST_KEY]).includes(host) &&
        ![].concat(stored.allowlist).some((site) => ("." + bare(host)).endsWith("." + bare(site)));
    } catch {
      /* off */
    }
    on = next;
    publish(); // the two detectors listen here instead of registering their own
    if (resolveReady) {
      resolveReady();
      resolveReady = null;
    }
    pushConfig();
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && Object.keys(DEFAULTS).some((k) => k in changes)) loadConfig();
  });

  loadConfig();
})();
