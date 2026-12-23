// content/patterns/guilt-copy.js
// Sieve — Dark Pattern Blocker: guilt-trip dismiss buttons.
// Detects close/dismiss buttons that use manipulative negative framing
// ("No thanks, I don't want to save money") and rewrites them to a neutral
// label like "No thanks" or "Close". The button itself is never removed.

(() => {
  "use strict";

  const TYPE = "guiltCopy";

  // Positive thing being rejected — the source of the guilt trip.
  const POSITIVE_THINGS = [
    "save", "savings", "saving", "money", "discount", "discounts",
    "deal", "deals", "offer", "offers", "coupon", "coupons",
    "free", "bonus", "reward", "rewards", "gift", "gifts",
    "upgrade", "benefit", "benefits", "opportunity", "member", "membership",
  ];

  // Negative framing words.
  const NEGATIVE_WORDS = [
    "no", "not", "don't", "dont", "hate", "dislike", "refuse",
    "reject", "miss", "miss out", "rather not", "prefer not",
    "give up", "pass", "skip", "decline", "opt out",
  ];

  // A guilt trip is you, refusing: it opens with "No," or "Not now" or "I". A
  // "no" further along is the offer itself — "Start free, no credit card
  // required", "Don't miss this deal" — and so is "No hidden fees". "I have a
  // discount code" and "I'm not a member" are plain statements, not refusals.
  // (An icon's own title, "Close", can come first.)
  const REFUSAL_RE =
    /^\W*(?:close|dismiss|x)?\W*(no\b(?=\s*[,.!;:—–]| [-–—]| (th|i\b|way))|nope|nah|not (now|today|interested|for me)|i\b(?!.*\b(have|a member)\b))/i;

  // Rewritten label depends on the original wording.
  function neutralLabel(text) {
    return /close|dismiss|×/i.test(text) && !/no,? thanks/i.test(text) ? "Close" : "No thanks";
  }

  function looksLikeButton(el) {
    if (el.tagName === "BUTTON") return true;
    if (el.tagName === "A" && (el.href === "#" || !el.href || el.getAttribute("role") === "button")) return true;
    const role = el.getAttribute("role");
    if (role === "button") return true;
    const clickable = el.closest("button, [role='button']");
    return !!clickable;
  }

  // WHOLE WORDS, not substrings. `includes()` here was rewriting the words on
  // ordinary buttons: "no" is inside Know, Economy, Ignore and Nothing, and
  // "pass" is inside password, so "Know more about our free trial" and "Reset
  // the password for member accounts" both came out as "No thanks". See the
  // note beside hasWord() in content/dark-patterns.js.
  function isGuiltTrip(text, ctx) {
    const t = text.toLowerCase().replace(/’/g, "'");

    // Must contain negative framing, said in the reader's own voice.
    if (!REFUSAL_RE.test(text) || !ctx.hasAnyWord(t, NEGATIVE_WORDS)) return false;

    // Must mention something positive the user is supposedly rejecting.
    if (!ctx.hasAnyWord(t, POSITIVE_THINGS)) return false;

    // Guilt-trip copy is typically much longer than a normal dismiss button.
    if (text.length < 20) return false;

    return true;
  }

  // The fix at the ladder's "defuse" step. Returns its own undo, which puts
  // back the button's own words exactly.
  function rewrite(el) {
    const label = neutralLabel(el.textContent || "");

    // Every piece of text, however deeply it is wrapped, and nothing else, so
    // icons and layout stay. The longest piece takes the label, because that is
    // the one holding the wording (the first can be an "×", or a word only a
    // screen reader is given); the rest are emptied.
    const pieces = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (node.nodeValue.trim() && !node.parentElement.closest("svg, style, script")) pieces.push([node, node.nodeValue]);
    }
    pieces.sort((a, b) => b[1].length - a[1].length);
    pieces.forEach(([node], i) => (node.nodeValue = i ? "" : " " + label + " "));

    // Add a subtle attribute so the user (and tests) can see it was touched.
    el.setAttribute("data-sieve-guilt-copy", "neutralized");

    return () => {
      for (const [node, text] of pieces) node.nodeValue = text;
      el.removeAttribute("data-sieve-guilt-copy");
    };
  }

  function rewriteButton(el, ctx) {
    if (ctx.isMarked(el)) return;

    const text = (el.textContent || "").trim();
    if (!isGuiltTrip(text, ctx)) return;
    ctx.mark(el, TYPE);

    ctx.tell(el, {
      type: TYPE,
      confidence: "medium",
      title: "A guilt-trip button",
      label: "Guilt trip",
      detail: `“${text}” is worded to make saying no feel bad. Sieve changed it to “${neutralLabel(text)}”.`,
      defuse: rewrite,
      done: "Reworded",
    });
  }

  function scan(root, ctx) {
    const selector = "button, a, [role='button']";
    const elements = root.matches?.(selector) ? [root] : Array.from(root.querySelectorAll(selector));

    for (const el of elements) {
      if (!looksLikeButton(el) || ctx.isMarked(el)) continue;
      const text = (el.textContent || "").trim();
      if (text.length > 80) continue; // too long to be a button; probably a paragraph
      if (isGuiltTrip(text, ctx)) rewriteButton(el, ctx);
    }

    // rewriteButton() already reports each rewrite via ctx.report(). Return 0 so
    // the coordinator (dark-patterns.js scanRoot) doesn't double-count these.
    return 0;
  }

  window.SieveDarkPatterns.register(TYPE, { scan });
})();
