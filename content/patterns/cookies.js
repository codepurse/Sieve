// content/patterns/cookies.js
// Sieve — Dark Pattern Blocker: cookie consent banner normalizer.
// Detects common cookie-consent banners (OneTrust, Cookiebot, Osano, etc.) and,
// when the "Accept" button is visually dominant while "Reject" is hidden or
// tiny, levels the two buttons so the choice is fair. Nothing is auto-clicked.

(() => {
  "use strict";

  const TYPE = "cookies";

  const BANNER_SELECTORS = [
    "#onetrust-banner-sdk",
    "#onetrust-consent-sdk",
    "#CybotCookiebotDialog",
    "#CybotCookiebotDialogBody",
    ".cookiebot",
    ".cc-banner",
    ".cc-window",
    ".cookie-banner",
    ".cookie-consent",
    ".cookie-notice",
    ".cookie-modal",
    ".cookie-popup",
    ".osano-cm-window",
    "[data-testid='cookie-banner']",
    "[aria-label*='cookie' i]",
    "[aria-label*='cookies' i]",
  ];

  const ACCEPT_WORDS = ["accept", "agree", "allow", "yes", "continue", "got it", "okay", "ok"];
  const REJECT_WORDS = [
    "reject", "decline", "deny", "refuse", "disable",
    "necessary only", "essential only", "required only", "only necessary",
    "manage cookies", "cookie settings", "customize",
  ];

  function findBanner(root, ctx) {
    for (const sel of BANNER_SELECTORS) {
      const el = root.matches?.(sel) ? root : root.querySelector(sel);
      if (el) return el;
    }

    // Fallback: a fixed/sticky container containing cookie-related text and
    // both accept- and reject-like buttons.
    const buttons = root.querySelectorAll("button, a, [role='button']");
    const acceptBtn = findButtonByWords(buttons, ACCEPT_WORDS, ctx);
    const rejectBtn = findButtonByWords(buttons, REJECT_WORDS, ctx, acceptBtn);
    if (acceptBtn && rejectBtn) {
      let node = acceptBtn.parentElement;
      while (node && node !== document.body) {
        const style = getComputedStyle(node);
        const isBannerLike =
          (style.position === "fixed" || style.position === "sticky") &&
          node.textContent.toLowerCase().includes("cookie");
        if (isBannerLike) return node;
        node = node.parentElement;
      }
    }

    return null;
  }

  // WHOLE WORDS, and this is the detector where it mattered most: "ok" was one
  // of the accept words, and it is inside "cookie". On a banner — the only
  // place this runs — a "Cookie settings" button therefore matched the accept
  // list, and it matches the reject list too ("cookie settings" is in it), so
  // the SAME button was returned as both Accept and Reject. The pair then
  // looked perfectly balanced, the detector stood down, and the genuinely
  // hidden Reject button was left hidden. See hasWord() in
  // content/dark-patterns.js.
  //
  // `skip` lets the caller refuse a button already claimed by the other role,
  // so Accept and Reject can never be the same element.
  function findButtonsByWords(buttons, words, ctx, skip) {
    const out = [];
    for (const btn of buttons) {
      if (skip && btn === skip) continue;
      const text = (btn.textContent || "").toLowerCase();
      const hit =
        ctx && ctx.hasAnyWord ? ctx.hasAnyWord(text, words) : words.some((w) => text.includes(w));
      if (hit) out.push(btn);
    }
    return out;
  }

  function findButtonByWords(buttons, words, ctx, skip) {
    return findButtonsByWords(buttons, words, ctx, skip)[0] || null;
  }

  function isVisuallySuppressed(el) {
    if (!el) return true;
    const style = getComputedStyle(el);
    if (style.display === "none") return true;
    if (style.visibility === "hidden") return true;
    if (style.opacity === "0" || parseFloat(style.opacity) < 0.2) return true;
    if (el.getAttribute("aria-hidden") === "true") return true;
    return false;
  }

  function isTiny(el) {
    const rect = el.getBoundingClientRect();
    return rect.width < 20 || rect.height < 10;
  }

  const isHidden = (el) => isVisuallySuppressed(el) || isTiny(el);
  const lookedAgain = new WeakSet();

  // The fix at the ladder's "defuse" step. Returns its undo, which hands both
  // buttons back exactly as the site styled them.
  function normalizeButtons(acceptBtn, rejectBtn) {
    const saved = [acceptBtn, rejectBtn].map((btn) => ({
      btn,
      css: btn.getAttribute("style"),
      ariaHidden: btn.getAttribute("aria-hidden"),
      hidden: btn.getAttribute("hidden"),
    }));

    // Make reject visible if hidden.
    rejectBtn.style.display = "";
    rejectBtn.style.visibility = "visible";
    rejectBtn.style.opacity = "1";
    rejectBtn.removeAttribute("aria-hidden");
    rejectBtn.removeAttribute("hidden");

    // Give both buttons a consistent minimum size and prominence.
    const baseStyle = `
      min-width: 100px !important;
      min-height: 36px !important;
      font-size: 14px !important;
      padding: 8px 16px !important;
      margin: 4px !important;
      opacity: 1 !important;
      visibility: visible !important;
      display: inline-flex !important;
      align-items: center !important;
      justify-content: center !important;
    `;

    acceptBtn.style.cssText += baseStyle;
    rejectBtn.style.cssText += baseStyle;

    acceptBtn.setAttribute("data-sieve-cookie", "leveled");
    rejectBtn.setAttribute("data-sieve-cookie", "leveled");

    return () => {
      for (const s of saved) {
        const put = (name, value) => (value === null ? s.btn.removeAttribute(name) : s.btn.setAttribute(name, value));
        put("style", s.css);
        put("aria-hidden", s.ariaHidden);
        put("hidden", s.hidden);
        s.btn.removeAttribute("data-sieve-cookie");
      }
    };
  }

  function scan(root, ctx) {
    const banner = findBanner(root, ctx);
    if (!banner || ctx.isMarked(banner)) return 0;

    const buttons = banner.querySelectorAll("button, a, [role='button']");
    const accepts = findButtonsByWords(buttons, ACCEPT_WORDS, ctx);
    const acceptBtn = accepts.find((b) => !isHidden(b)) || accepts[0];
    // Never the same element as Accept: a "Cookie settings" button reads as
    // both, and pairing it with itself is how this used to conclude that a
    // banner was already fair.
    const rejectCandidates = findButtonsByWords(buttons, REJECT_WORDS, ctx, acceptBtn);

    if (!acceptBtn || rejectCandidates.length === 0) return 0;

    // Accept hidden as well: the banner is not showing, so nothing about it is
    // lopsided. Most sites ship it that way and open it a moment later, which
    // no added node would tell us about, so look once more.
    if (isHidden(acceptBtn)) {
      if (!lookedAgain.has(banner)) setTimeout(() => scan(banner, ctx), 2000);
      lookedAgain.add(banner);
      return 0;
    }

    // ALL the reject-ish buttons, and prefer whichever is actually suppressed.
    //
    // The commonest manipulative layout has three: a prominent "Accept all", a
    // normal-looking "Cookie settings", and a "Reject" shrunk to a sliver.
    // Taking the first match found "Cookie settings", judged the pair balanced,
    // and left the sliver alone — standing down on precisely the shape this
    // detector exists for.
    const rejectBtn = rejectCandidates.find(isHidden);

    // Only act if the banner looks manipulative: reject is hidden or much
    // smaller/less prominent than accept.
    if (rejectBtn) {
      if (ctx.isMarked(acceptBtn) && ctx.isMarked(rejectBtn)) return 0;
      ctx.mark(acceptBtn, TYPE);
      ctx.mark(rejectBtn, TYPE);
      ctx.mark(banner, TYPE);

      // The cookie auto-reject fallback (content/cookie-autoreject.js) may call
      // this with a bare context of its own when the coordinator is missing.
      if (typeof ctx.tell !== "function") {
        normalizeButtons(acceptBtn, rejectBtn);
        ctx.report(TYPE, 1);
        return 0;
      }
      ctx.tell(banner, {
        type: TYPE,
        confidence: "medium",
        title: "A lopsided cookie banner",
        label: "Reject is hidden",
        detail: "Its Reject button was hidden or shrunk so that Accept stands out. Sieve made the two the same size.",
        defuse: () => normalizeButtons(acceptBtn, rejectBtn),
        done: "Levelled",
      });
      // ctx.tell() does the counting. Return 0 so the coordinator
      // (dark-patterns.js scanRoot) doesn't double-count this.
      return 0;
    }

    return 0;
  }

  window.SieveDarkPatterns.register(TYPE, { scan });

  // Also expose the leveling scan directly. The cookie auto-reject driver
  // (content/cookie-autoreject.js) calls this as a FALLBACK when no
  // Consent-O-Matic rule matches the site's CMP, so unsupported sites still get
  // their Accept/Reject buttons leveled. This does not change how the Dark
  // Pattern Blocker itself runs this detector; it's an additional entry point.
  window.SieveCookieLeveling = { scan };
})();
