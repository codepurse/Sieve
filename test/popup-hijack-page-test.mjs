// test/popup-hijack-page-test.mjs
// Sieve — what the Popup & Click Hijack Blocker does to a page, with all four
// of its scripts running: what it blocks, what it hands back when you press
// Allow, and what it must leave alone. test/popup-hijack-forgery-test.mjs has
// what the page may and may not say to it.
//
//   node --test test/
//
// The page plays both worlds, as in that file. window.open is replaced before
// Sieve's scripts load, so "native" here only writes down what it was asked.

import test from "node:test";
import assert from "node:assert/strict";
import { FAKE_CHROME, needsChrome, runPage } from "./headless-page.mjs";

const ON = { popupHijackEnabled: true };
const MAIN = "/content/popup-hijack-blocker.js";
const ISOLATED =
  "/__bundle.js?content/popup-hijack-bridge.js,content/overlay-detector.js,content/link-hijack-detector.js";

const NATIVE = `<script>
  window.opened = [];
  window.open = (url, target) => { const tab = { asked: String(url), target }; opened.push(tab); return tab; };
  // The prompt's shadow root is closed. Kept here, before Sieve's script runs,
  // so the test can press its buttons.
  const attach = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (o) { const s = attach.call(this, o); if (this.id === "sieve-ph-prompt-host") window.promptRoot = s; return s; };
</script>`;

const page = (store, body, script, order = [MAIN, ISOLATED]) =>
  `<!doctype html><meta charset="utf-8"><body>${FAKE_CHROME(store)}${NATIVE}${body}
${order.map((src) => `<script src="${src}"></script>`).join("")}
<script>(async () => { await wait(150); ${script} })();</script></body>`;

// --- the two halves finding each other --------------------------------------

test("a popup is blocked whichever half loads first, and not once it is switched off", needsChrome, async () => {
  for (const order of [[MAIN, ISOLATED], [ISOLATED, MAIN]]) {
    const r = await runPage(
      page(ON, "", `
        window.open("https://popup.example/"); const on = opened.length;
        setStore({ popupHijackEnabled: false }); await wait(50);
        window.open("https://popup.example/"); const off = opened.length;
        setStore({ popupHijackEnabled: true }); await wait(50);
        window.open("https://popup.example/"); report({ on, off, again: opened.length });`, order)
    );
    assert.deepEqual(r, { on: 0, off: 1, again: 1 }, `loading ${order[0]} first`);
  }
});

// --- window.open ------------------------------------------------------------

test("opening in the same tab or frame is not a popup", needsChrome, async () => {
  const r = await runPage(
    page(ON, "", `for (const t of ["_self", "_top", "_parent"]) window.open("https://next.example/", t);
      window.open("https://popup.example/", "_blank"); report(opened.map((o) => o.target));`)
  );
  assert.deepEqual(r, ["_self", "_top", "_parent"]);
});

// Trusted Types make innerHTML throw, and that used to come out of the page's
// own window.open() and leave no prompt.
test("a page with Trusted Types gets its prompt, and no error", needsChrome, async () => {
  const r = await runPage(
    page(ON, "", `let error = "";
      try { window.open("https://popup.example/"); } catch (e) { error = String(e); }
      const box = window.promptRoot && promptRoot.querySelector(".box");
      report({ error, opened: opened.length, text: box ? [...box.querySelectorAll(".t,.u,button,.hint")].map((e) => e.textContent) : null });`),
    { headers: { "content-security-policy": "require-trusted-types-for 'script'" } }
  );
  assert.equal(r.error, "");
  assert.equal(r.opened, 0);
  assert.deepEqual(r.text, [
    "Sieve blocked a popup",
    "https://popup.example/",
    "Allow",
    "✕",
    "To always allow this site, open Sieve from the toolbar.",
  ]);
});

test("Allow opens the address the page gave its new tab afterwards", needsChrome, async () => {
  const run = (go) =>
    runPage(
      page(ON, "", `const w = window.open("", "_blank"); ${go}
        const shown = promptRoot.querySelector(".u").textContent;
        promptRoot.querySelector(".allow").click();
        report({ shown, opened });`)
    );
  for (const go of [
    `w.location = "https://pay.example/a";`,
    `w.location.href = "https://pay.example/a";`,
    `w.location.replace("https://pay.example/a");`,
  ]) {
    const r = await run(go);
    assert.equal(r.shown, "https://pay.example/a", go);
    assert.equal(r.opened[0].asked, "https://pay.example/a", go);
  }
  // Pressed before the page had an address: the tab it opened is sent there.
  const late = await runPage(
    page(ON, "", `const w = window.open("", "_blank");
      promptRoot.querySelector(".allow").click();
      w.location = "https://pay.example/b"; report({ opened });`)
  );
  assert.equal(late.opened[0].location, "https://pay.example/b");
  // An "href" somewhere else in the pretend window is not where it goes.
  const other = await run(`w.document.body.querySelector("a").href = "https://other.example/";`);
  assert.equal(other.opened[0].asked, "");
});

// --- what is removed from the page ------------------------------------------

const LINK = (id, css) => `<a id="${id}" href="https://ads.example/${id}" target="_blank" style="${css}">x</a>`;
const LEFT = `const left = () => [...document.querySelectorAll("[id]")].map((e) => e.id).filter((id) => id !== "sieve-ph-prompt-host");`;

test("a click-catching layer goes; one that clicks fall through stays", needsChrome, async () => {
  const layer = (id, more) => `<div id="${id}" style="position:fixed;inset:0;z-index:99999;cursor:pointer;${more}"></div>`;
  const r = await runPage(page(ON, layer("catcher", "") + layer("lightbox", "opacity:0;pointer-events:none"), `${LEFT} report(left());`));
  assert.deepEqual(r, ["lightbox"]);
});

test("a planted off-screen link goes; one that was scrolled past stays", needsChrome, async () => {
  const card = "position:absolute;inset:0";
  const r = await runPage(
    page(ON, `
      ${LINK("planted", "position:absolute;left:-9999px;top:40px;width:200px;height:40px")}
      <div style="position:relative;height:200px">${LINK("page-card", card)}</div>
      <div style="height:200px;overflow:auto" id="scroller"><div style="position:relative;height:100px">${LINK("scroller-card", card)}</div><div style="height:2000px"></div></div>
      <div style="overflow:hidden;width:300px"><div style="display:flex;transform:translateX(-2000px)">
        <div style="position:relative;flex:0 0 300px;height:80px">${LINK("slide-card", card)}</div></div></div>
      <div style="height:4000px"></div>`,
      `${LEFT}
      document.getElementById("scroller").scrollTop = 1500;
      window.scrollTo(0, 3000);
      await wait(100);
      document.body.appendChild(document.createElement("i"));      // something for the observer to wake up to
      for (const a of document.querySelectorAll("a")) a.className = "seen";
      await wait(600); report(left());`)
  );
  assert.deepEqual(r, ["page-card", "scroller", "scroller-card", "slide-card"]);
});

// --- sites that are allowed -------------------------------------------------

const TRY = `window.open("https://popup.example/"); await wait(400);
  report({ opened: opened.length, layer: !!document.getElementById("layer"), planted: !!document.getElementById("planted") });`;
const TRAPS =
  `<div id="layer" style="position:fixed;inset:0;z-index:99999;cursor:pointer"></div>` +
  LINK("planted", "position:absolute;left:-9999px;width:200px;height:40px");
const UNTOUCHED = { opened: 1, layer: true, planted: true };
const CLEANED = { opened: 0, layer: false, planted: false };

test("nothing is blocked or removed on a site allowed either way", needsChrome, async () => {
  assert.deepEqual(await runPage(page(ON, TRAPS, TRY)), CLEANED);
  assert.deepEqual(await runPage(page({ ...ON, popupHijackWhitelist: ["127.0.0.1"] }, TRAPS, TRY)), UNTOUCHED);
  assert.deepEqual(await runPage(page({ ...ON, allowlist: ["127.0.0.1"] }, TRAPS, TRY)), UNTOUCHED);
  assert.deepEqual(await runPage(page({ ...ON, allowlist: ["0.0.1.example"] }, TRAPS, TRY)), CLEANED);
});

test("adding a site to the allowlist takes effect on the open page", needsChrome, async () => {
  const r = await runPage(
    page(ON, "", `window.open("https://popup.example/"); const before = opened.length;
      setStore({ allowlist: ["127.0.0.1"] }); await wait(50);
      window.open("https://popup.example/"); report({ before, after: opened.length });`)
  );
  assert.deepEqual(r, { before: 0, after: 1 });
});

// The popup's switch stores the site in the address bar, so that is what a
// frame has to go by — including one from another site.
test("a frame from another site goes by the site in the address bar", needsChrome, async () => {
  const run = (whitelist) =>
    runPage(
      `<!doctype html><meta charset="utf-8"><body>${FAKE_CHROME({})}
<script>
  window.addEventListener("message", (e) => { if (e.data && e.data.frame) report(e.data.frame); });
  const f = document.createElement("iframe"); f.src = "http://localhost:" + location.port + "/frame"; document.body.appendChild(f);
</script></body>`,
      {
        pages: {
          "/frame": page({ ...ON, popupHijackWhitelist: whitelist }, "",
            `window.open("https://popup.example/"); window.top.postMessage({ frame: { host: location.hostname, opened: opened.length } }, "*");`),
        },
      }
    );
  assert.deepEqual(await run(["127.0.0.1"]), { host: "localhost", opened: 1 });
  assert.deepEqual(await run(["localhost"]), { host: "localhost", opened: 0 });
});
