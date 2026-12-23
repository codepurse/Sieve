// content/popup-hijack-blocker.js
// Sieve — Popup & Click Hijack Blocker (MAIN-world half) — STRICT mode.
//
// Reimplements the technique used by the open-source "Popup Blocker (strict)"
// (schomery/popup-blocker, MPL-2.0) as original code: instead of guessing
// intent, it BLOCKS every script-driven attempt to open a new tab/window by
// default and lets the user recover with an on-page "Allow" prompt + a per-site
// whitelist. That's why it catches the popunders the old conservative version
// missed — and it's the deliberate trade-off the user chose (a real login/
// payment popup will occasionally need one "Allow" click).
//
// Runs in the page's MAIN world at document_start so it can replace the real
// open paths before page scripts capture them. It uses NO chrome.* APIs; the
// toggle, the per-site whitelist, the blocked-popup log and storage live in the
// isolated companion (popup-hijack-bridge.js):
//   bridge -> main : on or off, as an event whose NAME only the two know
//   main   -> bridge: postMessage { dir:'to-bridge', kind:'blocked', entry }
//
// "On or off" used to be a postMessage too, and any page could send { enabled:
// false } and have its popups back. See "On and off" below for how that closed.
//
// THE OTHER DIRECTION IS STILL FORGEABLE. Both halves share a window, so the
// page can send and read that message. Nothing crossing it may change stored
// state -- there used to be a 'whitelist-add' here, and any site could post it
// to exempt itself permanently. Allowing a site is done from the toolbar popup.
//
// The interceptors that hook page JS (window.open / .click / .submit /
// dispatchEvent) MUST live here in the MAIN world. The DOM-cleanup pieces
// (overlay-detector.js, link-hijack-detector.js) stay in the isolated world.

(() => {
  "use strict";

  if (window.__sievePopupHijackActive) return;
  window.__sievePopupHijackActive = true;

  const TAG = "__sievePopupHijack";
  const TOP_FRAME = window.top === window;
  const COVER_FRACTION = 0.7;

  // Blocking on this page? Said by the bridge; off for a whitelisted site.
  let active = false;

  // Captured native implementations (grabbed before we replace anything).
  //
  // TWO handles on window.open, and the difference matters. `nativeOpen` is
  // BOUND, because we call it as a bare function from inside the replacement.
  // `nativeOpenRaw` is the original object, because uninstalling has to put
  // back what was actually there — assigning the bound copy would leave the
  // page with a wrapper of ours forever, which is not what "restored" means.
  const nativeOpenRaw = typeof window.open === "function" ? window.open : null;
  const nativeOpen = nativeOpenRaw ? nativeOpenRaw.bind(window) : null;
  const AProto = window.HTMLAnchorElement && HTMLAnchorElement.prototype;
  const FProto = window.HTMLFormElement && HTMLFormElement.prototype;
  const nativeAnchorClick = AProto && AProto.click;
  const nativeFormSubmit = FProto && FProto.submit;
  const nativeDispatch = EventTarget.prototype.dispatchEvent;

  // ---------------------------------------------------------------------------
  // On and off.
  //
  // Both halves run at document_start, before any script of the page's own, and
  // events are delivered on the spot. So the bridge can hand over a random key
  // while nobody else is there to hear it, and from then on "<key>1" means on
  // and "<key>0" off. The page cannot listen for a name it does not know, or
  // send one, and nothing is read off the event that a page could tamper with.
  //
  // Either half may come first. Each speaks as it loads, and the key is taken
  // once, so a page that offers one of its own later is not heard. (If a
  // browser ever let the page run first it could claim the key, and we would be
  // back to a channel it can forge: no worse than before.)
  // ---------------------------------------------------------------------------
  const hello = () => window.dispatchEvent(new Event(TAG + "?"));
  window.addEventListener(
    TAG,
    (e) => {
      window.addEventListener(e.detail + "1", installPatches);
      window.addEventListener(e.detail + "0", uninstallPatches);
      hello(); // got it: the bridge stops answering
    },
    { once: true }
  );

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------
  function resolveUrl(href) {
    if (href === undefined || href === null || String(href).trim() === "") return null;
    try {
      return new URL(String(href), location.href);
    } catch {
      return null;
    }
  }

  // target that opens a separate context: _blank or any named window (not self).
  function opensNewWindow(targetAttr) {
    const t = (targetAttr || "").trim().toLowerCase();
    return !!t && t !== "_self" && t !== "_top" && t !== "_parent";
  }

  // Downloads & special schemes are never blocked (file-save libraries use
  // a.click() with download/blob exactly like this).
  function isDownloadOrSpecial(el, dest) {
    if (el && el.hasAttribute && el.hasAttribute("download")) return true;
    if (!dest) return false;
    const p = dest.protocol;
    return p === "blob:" || p === "data:" || p === "mailto:" || p === "tel:" || p === "javascript:";
  }

  function safeStyle(el) {
    try {
      return window.getComputedStyle(el);
    } catch {
      return null;
    }
  }

  function isSeeThroughCover(el) {
    let r;
    try {
      r = el.getBoundingClientRect();
    } catch {
      return false;
    }
    const vw = window.innerWidth, vh = window.innerHeight;
    if (vw < 1 || vh < 1) return false;
    if (r.width < vw * COVER_FRACTION || r.height < vh * COVER_FRACTION) return false;
    const cs = safeStyle(el);
    if (!cs) return false;
    const bg = cs.backgroundColor;
    const transparent =
      parseFloat(cs.opacity) < 0.1 ||
      ((bg === "transparent" || bg === "rgba(0, 0, 0, 0)" || /rgba\([^)]*,\s*0\s*\)$/.test(bg)) &&
        (!cs.backgroundImage || cs.backgroundImage === "none"));
    const noText = !(el.textContent && el.textContent.trim().length > 0);
    return transparent && noText;
  }

  // ---------------------------------------------------------------------------
  // Simulated window — a recursive no-op Proxy returned from a blocked
  // window.open, so page scripts that chain .focus()/.location=.../.document…
  // keep running instead of throwing on a null.
  //
  // One assignment is listened to. `w = window.open(); w.location = address` is
  // how a sign-in or payment page often opens its tab, and "Allow" would give
  // the user an empty one. So the address is kept, or, if they were quicker
  // than the page, sent to the tab they already allowed.
  // ---------------------------------------------------------------------------
  function makeFakeWindow(info) {
    const noop = function () {};
    const go = (address) => {
      const dest = resolveUrl(address);
      if (!dest || !/^(https?|blob):$/.test(dest.protocol)) return;
      info.dest = info.url = dest.href;
      if (info.win) info.win.location = dest.href;
      renderPrompt();
    };
    const handler = {
      get(target, prop) {
        if (prop === "closed") return false;
        if (prop === "opener") return null;
        if (prop === "then") return undefined; // never look like a thenable (avoid hanging an await)
        if (prop === Symbol.toPrimitive || prop === "toString" || prop === "valueOf") {
          return () => "";
        }
        if (prop === "location") return place;
        return new Proxy(noop, handler);
      },
      set(target, prop, value) {
        if (prop === "location") go(value);
        return true; // swallow every other assignment
      },
      apply() {
        return new Proxy(noop, handler);
      },
    };
    const place = new Proxy(noop, {
      get: (target, prop) => (prop === "assign" || prop === "replace" ? go : handler.get(target, prop)),
      set(target, prop, value) {
        if (prop === "href") go(value);
        return true;
      },
    });
    return new Proxy(noop, handler);
  }

  // ---------------------------------------------------------------------------
  // Blocking + the Allow prompt
  // ---------------------------------------------------------------------------
  let seq = 0;
  const pending = new Map(); // id -> { url, kind, perform }

  function block(info) {
    const id = ++seq;
    pending.set(id, info);
    // Log to the bridge so the popup's per-page list + count see it.
    const entry = {
      url: info.url || "",
      reason: info.kind,
      target: info.label || "",
      pageUrl: location.href,
      time: Date.now(),
    };
    // Whatever goes wrong here must not come out of the page's own call: it
    // asked to open a window, and has no idea any of this is happening.
    try {
      window.postMessage({ [TAG]: true, dir: "to-bridge", kind: "blocked", entry }, "*");
      console.warn("[Sieve] Blocked a popup (" + info.kind + "): " + (info.url || "(empty)"));
      // Only the top frame shows UI (a prompt inside a hidden ad iframe is useless).
      if (TOP_FRAME) showPrompt();
    } catch {
      /* ignore */
    }
  }

  function performPending(id) {
    const info = pending.get(id);
    if (!info) return;
    pending.delete(id);
    try {
      info.win = info.perform();
    } catch {
      /* ignore */
    }
  }

  // --- on-page prompt (Shadow DOM so page CSS can't touch it) ---
  let promptHost = null;
  let promptShadow = null;

  function ensurePrompt() {
    if (promptHost && document.documentElement.contains(promptHost)) return;
    promptHost = document.createElement("div");
    promptHost.id = "sieve-ph-prompt-host";
    promptHost.style.cssText = "all:initial;position:fixed;z-index:2147483647;bottom:16px;right:16px;";
    promptShadow = promptHost.attachShadow ? promptHost.attachShadow({ mode: "closed" }) : promptHost;
    // Built piece by piece. This is the page's own world, so its rules apply,
    // and one that asks for Trusted Types makes innerHTML throw — which used to
    // come out of the page's window.open() and leave no prompt behind it.
    const add = (parent, tag, className, text) => {
      const el = document.createElement(tag);
      el.className = className;
      el.textContent = text;
      return parent.appendChild(el);
    };
    add(
      promptShadow,
      "style",
      "",
      // Sieve's ink-and-paper notice, one variant for every host page.
      ".box{font:13px/1.45 system-ui,-apple-system,'Segoe UI',sans-serif;color:#f2efe7;background:#1a1916;" +
      "border-radius:6px;padding:12px 14px;width:300px;box-shadow:0 0 0 1px #3a3833,0 16px 36px -12px rgba(0,0,0,.5)}" +
      ".t{font-weight:600;margin-bottom:4px}.u{color:#a8a397;font:11px/1.4 Consolas,monospace;word-break:break-all;margin-bottom:10px;max-height:46px;overflow:hidden}" +
      ".row{display:flex;gap:8px;flex-wrap:wrap}button{font:inherit;border-radius:3px;padding:5px 11px;cursor:pointer;border:1px solid #57544c;background:none;color:inherit}" +
      ".allow{background:#f2efe7;color:#1a1916;border-color:#f2efe7;font-weight:600}" +
      ".x{color:#a8a397;margin-left:auto}" +
      ".hint{color:#a8a397;font-size:11px;margin-top:8px}"
    );
    const box = add(promptShadow, "div", "box", "");
    // No "Always allow this site" button here any more.
    //
    // It posted "whitelist-add" to the isolated half, which wrote the host into
    // storage — and the isolated half cannot tell that message from one the PAGE
    // sent, because both halves share a window. Any site could post that single
    // line and permanently exempt itself from this blocker. The sites this
    // module exists to stop are exactly the ones that would.
    //
    // Allowing a site permanently now happens in the toolbar popup, which
    // already has the control ("Allow popups on <host>") and which a page cannot
    // reach. "Allow" below stays: it is a one-off, it performs an action the
    // user just asked for, and it changes nothing that outlives the page.
    add(box, "div", "t", "");
    add(box, "div", "u", "");
    const row = add(box, "div", "row", "");
    add(row, "button", "allow", "").addEventListener("click", () => {
      // Clicking is a real user gesture, so the native open succeeds here.
      const id = latestId();
      if (id != null) performPending(id);
      renderPrompt();
    });
    add(row, "button", "x", "✕").addEventListener("click", hidePrompt);
    add(box, "div", "hint", "To always allow this site, open Sieve from the toolbar.");
  }

  function latestId() {
    let max = null;
    for (const id of pending.keys()) max = id;
    return max;
  }

  function showPrompt() {
    ensurePrompt();
    if (!document.documentElement.contains(promptHost)) {
      document.documentElement.appendChild(promptHost);
    }
    renderPrompt();
  }

  function renderPrompt() {
    if (!promptShadow) return;
    const box = promptShadow.querySelector(".box");
    if (!box) return;
    const n = pending.size;
    if (n === 0) {
      hidePrompt();
      return;
    }
    const id = latestId();
    const info = pending.get(id);
    box.querySelector(".t").textContent =
      n === 1 ? "Sieve blocked a popup" : "Sieve blocked " + n + " popups";
    box.querySelector(".u").textContent = (info && info.url) || "";
    box.querySelector(".allow").textContent = n === 1 ? "Allow" : "Allow latest";
    promptHost.style.display = "";
  }

  function hidePrompt() {
    pending.clear();
    if (promptHost) promptHost.style.display = "none";
  }

  // ---------------------------------------------------------------------------
  // 1) window.open
  // ---------------------------------------------------------------------------
  function sieveOpen(url, target, features) {
    // "_self" and its like open nothing: the page is navigating itself, or the
    // frames around it, and blocking that breaks an ordinary link.
    if (!active || !nativeOpen || (target && !opensNewWindow(String(target)))) {
      return nativeOpen ? nativeOpen(url, target, features) : null;
    }
    const dest = resolveUrl(url);
    const info = {
      url: dest ? dest.href : String(url || "(blank)"),
      kind: "window-open",
      label: "window.open",
      perform: () => nativeOpen(info.dest || url, target, features),
    };
    block(info);
    return makeFakeWindow(info);
  }
  try {
    Object.defineProperty(sieveOpen, "name", { value: "open" });
    sieveOpen.toString = () => "function open() { [native code] }";
  } catch {
    /* cosmetic */
  }

  // ---------------------------------------------------------------------------
  // 2) Programmatic anchor.click()
  // ---------------------------------------------------------------------------
  const sieveAnchorClick =
    AProto && nativeAnchorClick
      ? function () {
      try {
        if (active && this && opensNewWindow(this.getAttribute("target"))) {
          const dest = resolveUrl(this.getAttribute("href"));
          if (dest && !isDownloadOrSpecial(this, dest)) {
            const el = this;
            block({
              url: dest.href,
              kind: "anchor-click",
              label: "scripted link click",
              perform: () => nativeAnchorClick.call(el),
            });
            return undefined;
          }
        }
      } catch {
        /* fall through to native */
      }
      return nativeAnchorClick.apply(this, arguments);
        }
      : null;
  if (sieveAnchorClick) {
    try {
      sieveAnchorClick.toString = () => "function click() { [native code] }";
    } catch {
      /* cosmetic */
    }
  }

  // ---------------------------------------------------------------------------
  // 3) Programmatic form.submit() to a new window
  // ---------------------------------------------------------------------------
  const sieveFormSubmit =
    FProto && nativeFormSubmit
      ? function () {
      try {
        if (active && this && opensNewWindow(this.getAttribute("target"))) {
          const dest = resolveUrl(this.getAttribute("action") || location.href);
          const form = this;
          block({
            url: dest ? dest.href : "",
            kind: "form-submit",
            label: "scripted form submit",
            perform: () => nativeFormSubmit.call(form),
          });
          return undefined;
        }
      } catch {
        /* fall through */
      }
      return nativeFormSubmit.apply(this, arguments);
        }
      : null;

  // ---------------------------------------------------------------------------
  // 4) Synthetic events: el.dispatchEvent(new MouseEvent('click')) etc.
  // ---------------------------------------------------------------------------
  const sieveDispatch = function (evt) {
    try {
      if (
        active &&
        evt &&
        this &&
        this.nodeType === 1 &&
        (evt.type === "click" || evt.type === "submit")
      ) {
        const el = this;
        if (el.tagName === "A" && evt.type === "click" && opensNewWindow(el.getAttribute("target"))) {
          const dest = resolveUrl(el.getAttribute("href"));
          if (dest && !isDownloadOrSpecial(el, dest)) {
            block({
              url: dest.href,
              kind: "anchor-dispatch",
              label: "dispatched link click",
              perform: () => nativeDispatch.call(el, evt),
            });
            return false;
          }
        }
        if (el.tagName === "FORM" && evt.type === "submit" && opensNewWindow(el.getAttribute("target"))) {
          const dest = resolveUrl(el.getAttribute("action") || location.href);
          block({
            url: dest ? dest.href : "",
            kind: "form-dispatch",
            label: "dispatched form submit",
            perform: () => nativeDispatch.call(el, evt),
          });
          return false;
        }
      }
    } catch {
      /* fall through */
    }
    // .call(this, evt), not .apply(this, arguments): dispatchEvent takes exactly
    // one argument, and `arguments` forces an arguments object to be
    // materialised on a function that a busy page calls thousands of times a
    // second.
    return nativeDispatch.call(this, evt);
  };

  // ---------------------------------------------------------------------------
  // INSTALLING THE PATCHES — only while the module is actually on.
  //
  // All four used to be installed unconditionally at document_start, in the MAIN
  // world, in every frame, with the `active` flag checked INSIDE each
  // replacement. Popup Hijack is off by default, so every user was paying for a
  // feature they had not turned on — and dispatchEvent in particular is on the
  // hot path of every React app and every custom event bus (+16% per call,
  // measured). Now nothing is touched until the bridge says the module is on
  // for this host, and turning it off puts the natives back.
  // ---------------------------------------------------------------------------
  function installPatches() {
    if (active) return;
    active = true;
    try {
      window.open = sieveOpen;
    } catch {
      /* locked */
    }
    if (sieveAnchorClick) AProto.click = sieveAnchorClick;
    if (sieveFormSubmit) FProto.submit = sieveFormSubmit;
    EventTarget.prototype.dispatchEvent = sieveDispatch;
  }

  function uninstallPatches() {
    if (!active) return;
    active = false;
    try {
      if (nativeOpenRaw && window.open === sieveOpen) window.open = nativeOpenRaw;
    } catch {
      /* locked */
    }
    // Only restore what is still OURS. Another extension may have patched over
    // us in the meantime, and clobbering its wrapper would break it.
    if (sieveAnchorClick && AProto.click === sieveAnchorClick) AProto.click = nativeAnchorClick;
    if (sieveFormSubmit && FProto.submit === sieveFormSubmit) FProto.submit = nativeFormSubmit;
    if (EventTarget.prototype.dispatchEvent === sieveDispatch) {
      EventTarget.prototype.dispatchEvent = nativeDispatch;
    }
  }

  // ---------------------------------------------------------------------------
  // 5) Real user click on a big, see-through covering link (overlay-link the
  //    DOM cleanup didn't catch). Genuine clicks on normal visible links are
  //    left alone — we don't prompt on every "open in new tab".
  // ---------------------------------------------------------------------------
  function onClickCapture(e) {
    if (!active) return;
    let a = null;
    try {
      const el = e.target && e.target.nodeType === 1 ? e.target : e.target && e.target.parentElement;
      a = el && el.closest ? el.closest("a[href]") : null;
    } catch {
      return;
    }
    if (!a || !opensNewWindow(a.getAttribute("target"))) return;
    const dest = resolveUrl(a.getAttribute("href"));
    if (!dest || isDownloadOrSpecial(a, dest)) return;
    if (dest.origin === location.origin) return;
    if (!isSeeThroughCover(a)) return; // only the invisible covering-link case
    try {
      e.preventDefault();
      e.stopImmediatePropagation();
    } catch {
      /* ignore */
    }
    block({ url: dest.href, kind: "covering-link", label: "full-page invisible link", perform: () => {} });
  }
  window.addEventListener("click", onClickCapture, true);
  window.addEventListener("auxclick", onClickCapture, true);

  hello(); // for a bridge that loaded first
})();
