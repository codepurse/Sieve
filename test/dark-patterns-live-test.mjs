// test/dark-patterns-live-test.mjs
// Sieve — the Dark Pattern Blocker on a page that is already open: switching it
// (or one detector) off and on, a site on the shared allowlist, and the places
// it has to keep its hands off — something you are writing, a script's own
// source, a countdown that is not selling anything, a banner that is not open.
//
//   node --test test/
//
// The Bad Language Filter reads the same allowlist, so its half is here too.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ROOT, FAKE_CHROME, needsChrome, runPage } from "./headless-page.mjs";

const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
const DETECTORS = manifest.content_scripts.find((cs) => cs.js.includes("content/dark-patterns.js")).js;
// keyword-pattern.js runs first in every top frame, with custom-block.js.
const BUNDLE = ["common/keyword-pattern.js", ...DETECTORS].join(",");

// The service worker's half of "draw this": the file, put in the page.
const DRAWING = `onSend = (m) => m.type !== "sieve:tells-ui" ? {} : new Promise((done) => {
  const s = document.createElement("script");
  s.src = "/content/tells-ui.js";
  s.onload = () => done({ ok: true });
  document.head.appendChild(s);
});`;

// The ledger's answers, where a test needs a claim to have a history.
const answer = (kind, verdict) => `{ const next = onSend; onSend = (m) =>
  m.type === "sieve:claim-observe" && m.claim.kind === "${kind}" ? (${verdict}) : next(m); }`;

const GUILT = "No thanks, I don't want to save money";
const SHOP = `
<button id="guilt">${GUILT}</button>
<label><input type="checkbox" id="box" checked> Send me marketing emails and special offers</label>
<p id="stock">Only 3 left in stock - order soon</p>
<button>Add to cart</button>`;

const SNAP = `const snap = async () => ({
  guilt: document.getElementById("guilt").textContent.trim(),
  box: !!document.getElementById("box").dataset.sieveCheckboxBadge,
  stamps: document.querySelectorAll("sieve-tell").length,
  badge: sent.filter((m) => m.type === "sieve:tells-count").map((m) => m.count).pop(),
  list: await ask({ type: "sieve:tells-list" }),
});`;

const page = (store, body, script) =>
  `<!doctype html><meta charset="utf-8"><body>${FAKE_CHROME(store)}<script>${DRAWING}</script>${body}
<script src="/__bundle.js?${BUNDLE}"></script><script>(async () => {${script}})();</script></body>`;

// --- off, and on again ------------------------------------------------------

let live = null;
const liveRun = () =>
  (live ??= runPage(
    page({}, SHOP, `${SNAP}
      ${answer("stock", `{ status: "jumped", from: 2, to: 3, minutes: 5, jumps: 2, value: 3 }`)}
      const out = {};
      await wait(1500); out.on = await snap();
      setStore({ darkPatternGuiltCopyEnabled: false });
      await wait(600); out.guiltOff = await snap();
      setStore({ darkPatternsEnabled: false });
      await wait(600); out.off = await snap();
      setStore({ darkPatternsEnabled: true, darkPatternGuiltCopyEnabled: true });
      await wait(900); out.back = await snap();
      report(out);`)
  ));

test("switching one detector off puts back what it did, and only that", needsChrome, async () => {
  const { on, guiltOff } = await liveRun();
  assert.equal(on.guilt, "No thanks");
  assert.equal(on.stamps, 1, "the stock number that jumped is covered");
  assert.equal(on.badge, 3);
  assert.equal(guiltOff.guilt, GUILT, "the button's own words are back");
  assert.equal(guiltOff.box, true, "the other findings stay");
  assert.equal(guiltOff.badge, 2);
  assert.deepEqual(guiltOff.list.tells.map((t) => t.type).sort(), ["checkboxes", "scarcity"]);
});

test("switching the blocker off puts the whole page back and clears the badge", needsChrome, async () => {
  const { off } = await liveRun();
  assert.equal(off.guilt, GUILT);
  assert.equal(off.box, false);
  assert.equal(off.stamps, 0);
  assert.equal(off.badge, 0);
  assert.equal(off.list.enabled, false);
  assert.deepEqual(off.list.tells, []);
});

test("switching it back on finds everything again", needsChrome, async () => {
  const { on, back } = await liveRun();
  assert.deepEqual([back.guilt, back.box, back.stamps, back.badge], [on.guilt, on.box, 1, 3]);
});

test("a detector that was off when the page opened looks at it once switched on", needsChrome, async () => {
  const r = await runPage(
    page({ darkPatternGuiltCopyEnabled: false }, SHOP, `${SNAP}
      await wait(1000); const before = await snap();
      setStore({ darkPatternGuiltCopyEnabled: true });
      await wait(600); report({ before, after: await snap() });`)
  );
  assert.equal(r.before.guilt, GUILT);
  assert.equal(r.after.guilt, "No thanks");
});

// --- the allowlist ----------------------------------------------------------

test("a site on the allowlist is left alone, and so it is as soon as it is added", needsChrome, async () => {
  const r = await runPage(
    page({ allowlist: ["127.0.0.1"] }, SHOP, `${SNAP}
      await wait(1500); const allowed = await snap();
      setStore({ allowlist: [] });
      await wait(900); const removed = await snap();
      setStore({ allowlist: ["127.0.0.1"] });
      await wait(600); report({ allowed, removed, added: await snap() });`)
  );
  for (const s of [r.allowed, r.added]) {
    assert.equal(s.guilt, GUILT);
    assert.equal(s.box, false);
    assert.equal(s.list.allowed, true);
    assert.deepEqual(s.list.tells, []);
  }
  assert.equal(r.removed.guilt, "No thanks");
  assert.equal(r.added.badge, 0);
});

test("the Bad Language Filter leaves an allowlisted site's words alone", needsChrome, async () => {
  const r = await runPage(
    `<!doctype html><meta charset="utf-8"><body>${FAKE_CHROME({ allowlist: ["127.0.0.1"] })}
<p id="p">What the hell is this</p>
<script>{ // as strict as Firefox, which refuses it when it is not called on window
  "use strict";
  const real = window.requestIdleCallback;
  window.requestIdleCallback = new Proxy(real, { apply(fn, on, args) {
    if (on !== window) throw new TypeError("requestIdleCallback called on something that is not window");
    return Reflect.apply(fn, window, args);
  } });
}</script>
<script src="/__bundle.js?common/keyword-pattern.js,content/bad-language.js"></script>
<script>(async () => {
  const words = () => document.getElementById("p").textContent;
  await wait(500); const allowed = words();
  setStore({ allowlist: ["example.com"] });
  await wait(500); const removed = words();
  setStore({ allowlist: ["127.0.0.1"] });
  await wait(500); report({ allowed, removed, added: words() });
})();</script></body>`
  );
  assert.equal(r.allowed, "What the hell is this");
  assert.notEqual(r.removed, "What the hell is this");
  assert.equal(r.added, "What the hell is this");
});

// --- places to keep out of --------------------------------------------------

test("nothing is added to text being written, or read out of a script", needsChrome, async () => {
  const draft = `<p>Only 3 left in stock - order soon</p><button>${GUILT}</button>`;
  const r = await runPage(
    page({}, `
<div id="editor" contenteditable="true">${draft}</div>
<textarea>Only 4 left in stock - order soon</textarea>
<script type="application/json">{"banner":"Only 5 left in stock - order soon"}</script>
<p id="real">Only 6 left in stock - order soon</p><button>Add to cart</button>`,
    `await wait(1500);
     report({ editor: document.getElementById("editor").innerHTML, list: await ask({ type: "sieve:tells-list" }) });`)
  );
  assert.equal(r.editor, draft, "the editor's own HTML changed, and would be saved that way");
  assert.equal(r.list.tells.length, 1, "only the sentence on the page counts");
});

// A countdown needs two seconds of watching before it is judged.
const COUNTDOWN = (words, more = "") => `<div id="clock">${words} 14:59</div>${more}
<script>let left = 899; setInterval(() => { left--; document.getElementById("clock").textContent =
  ${JSON.stringify(words)} + " " + Math.floor(left / 60) + ":" + String(left % 60).padStart(2, "0"); }, 1000);</script>`;
const CLOCK = `await wait(5000);
  report({ shown: getComputedStyle(document.getElementById("clock")).display !== "none", list: await ask({ type: "sieve:tells-list" }) });`;
// The ledger, saying this countdown has started again since last time.
const RESTARTED = answer("timer", `{ status: "restarted", promised: Date.now() + 60000, deadline: m.claim.deadline }`);

test("a countdown on a page that sells nothing is not touched", needsChrome, async () => {
  const quiz = await runPage(page({}, COUNTDOWN("Question 3. Minutes remaining:"), CLOCK));
  assert.equal(quiz.shown, true);
  assert.deepEqual(quiz.list.tells, [], "a clock with its units beside it is not urgency");

  // "Ends" is hurry-up wording, and starting an exam again restarts its clock.
  const exam = await runPage(page({}, COUNTDOWN("Exam ends in"), RESTARTED + CLOCK));
  assert.equal(exam.shown, true, "an exam clock was hidden");
  assert.deepEqual(exam.list.tells.map((t) => t.level), [0]);
});

test("the same countdown on a shop is still answered", needsChrome, async () => {
  const shop = await runPage(page({}, COUNTDOWN("Ends in", "<button>Add to cart</button>"), RESTARTED + CLOCK));
  assert.equal(shop.shown, false);
  assert.deepEqual(shop.list.tells.map((t) => t.level), [3]);
  // Selling words are enough by themselves: a landing page has no cart.
  const landing = await runPage(page({}, COUNTDOWN("This offer ends in"), RESTARTED + CLOCK));
  assert.equal(landing.shown, false);
});

// --- cookie banners ---------------------------------------------------------

const BANNER = (style, reject) => `<div class="cookie-banner" id="banner" style="${style}"><p>We use cookies.</p>
  <button id="yes" style="min-width:160px;min-height:44px">Accept all</button>
  <button id="no" style="${reject}">Reject</button></div>`;
const LEVELED = `const leveled = () => document.getElementById("no").getAttribute("data-sieve-cookie");`;

test("a cookie banner that is not open is not called lopsided", needsChrome, async () => {
  const r = await runPage(
    page({}, BANNER("display:none", ""), `${LEVELED} await wait(4000);
      report({ leveled: leveled(), list: await ask({ type: "sieve:tells-list" }) });`)
  );
  assert.equal(r.leveled, null);
  assert.deepEqual(r.list.tells, []);
});

test("one that opens a moment later is still judged", needsChrome, async () => {
  const r = await runPage(
    page({}, BANNER("display:none", "width:4px;height:4px;overflow:hidden"), `${LEVELED}
      await wait(1000); document.getElementById("banner").style.display = "";
      await wait(3000); report({ leveled: leveled() });`)
  );
  assert.equal(r.leveled, "leveled");
});

// Cookie auto-reject levels a banner it has no rule for, whether or not that is
// switched on here (content/cookie-autoreject.js) — but not on a site you have
// said to leave alone.
test("auto-reject's fallback levels with the switch off, and not on an allowlisted site", needsChrome, async () => {
  const run = (store) =>
    runPage(
      page({ darkPatternCookiesEnabled: false, darkPatternCookieAutoRejectEnabled: true, ...store },
        BANNER("", "width:4px;height:4px;overflow:hidden"), `${LEVELED}
        await wait(800); const before = leveled();
        const s = document.createElement("script"); s.src = "/content/cookie-autoreject.js"; document.head.appendChild(s);
        await wait(3000); report({ before, after: leveled() });`)
    );
  assert.deepEqual(await run({}), { before: null, after: "leveled" });
  assert.deepEqual(await run({ allowlist: ["127.0.0.1"] }), { before: null, after: null });
});
