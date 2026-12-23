// test/pause-screen-test.mjs
// Sieve — tests for the keyboard on the pause screen (content/pause-overlay.js)
// and in the unlock dialog (common/guardian-prompt.js).
//
//   node --test test/
//
// The pause screen stops the keys that scroll the page behind it, and once
// stopped them in its own PIN box too: a PIN of several words lost its spaces
// and read as wrong for ever. The dialog says aria-modal, so the keyboard has
// to stay in it while it is open and go back where it was after.
//
// Run in real headless Chrome: focus, shadow roots and how an event crosses
// them are the whole subject, and a hand-built DOM would have to invent them.
//
// Requires Chrome installed. Skips with a message if it isn't found.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const CHROME = [
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].find((p) => fs.existsSync(p));
const skip = !CHROME && "Chrome not found";

// What the manifest puts on a social site, less the clock and its bubble.
const FILES = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"))
  .content_scripts.find((cs) => (cs.js || []).includes("content/doomscroll.js"))
  .js.filter((f) => !/doomscroll|countdown/.test(f));

// Runs in the page, after the scripts above. Each part starts clean.
async function inPage() {
  const G = window.SieveGuardian;
  const out = {};
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const $ = (id) => document.getElementById(id);
  const screen = () => {
    const host = $("sieve-pause-overlay");
    return host && host.shadowRoot;
  };
  // Presses a key on an element; true when something cancelled it.
  const press = (el, key, init) => {
    const e = new KeyboardEvent("keydown", { key, bubbles: true, composed: true, cancelable: true, ...init });
    el.dispatchEvent(e);
    return e.defaultPrevented;
  };
  const cancelled = (el, keys) => keys.filter((k) => press(el, k));
  const active = () => {
    let el = document.activeElement;
    while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
    return el && (el.id || el.tagName);
  };

  // A video site: it takes Space and the digits unless they are typed in a box.
  document.addEventListener("keydown", (e) => {
    if (e.target.tagName !== "INPUT" && /^[ \d]$/.test(e.key)) e.preventDefault();
  });
  const KEYS = [" ", "ArrowLeft", "ArrowRight", "Home", "End", "5"];

  // --- the pause screen's keys ---
  window.SievePause.show({ siteName: "x" });
  out.personalButton = cancelled(screen().querySelector(".btn"), [" ", "PageDown"]);
  out.siteBox = cancelled($("site-box"), [" ", "ArrowDown"]);
  out.siteButton = cancelled($("site-button"), [" "]);
  out.siteBody = cancelled(document.body, [" ", "PageDown", "End"]);
  window.SievePause.hide();

  await G.setPin("i will lose it all");
  const guardian = {
    siteName: "x",
    guardian: true,
    verifyPin: async (pin) =>
      (await G.verify(pin)) ? (await G.requireAccessCode("Unlock", { critical: true })) || "" : G.refusal(),
    onGrantTime: () => { out.granted = (out.granted || 0) + 1; },
  };
  const open = (more) => {
    window.SievePause.show({ ...guardian, ...more });
    screen().getElementById("pin-reveal").click();
    return screen().getElementById("pin-input");
  };
  const errorLine = () => screen().getElementById("pin-error").textContent;

  window.SievePause.show(guardian);
  out.revealButton = cancelled(screen().getElementById("pin-reveal"), [" "]);
  window.SievePause.hide();
  let box = open();
  out.pinBox = cancelled(box, KEYS);

  // --- what it says ---
  box.value = "nope";
  press(box, "Enter");
  await wait(200);
  out.wrong = errorLine();
  for (let i = 0; i < 4; i++) {
    box.value = "nope";
    press(box, "Enter");
    await wait(200);
  }
  out.tooMany = errorLine();
  delete store.guardianTries;
  window.SievePause.hide();

  box = open({ verifyPin: async () => { throw new TypeError("no crypto here"); } });
  box.value = "anything";
  press(box, "Enter");
  await wait(200);
  out.threw = errorLine();
  out.threwStillUp = !!screen();
  window.SievePause.hide();

  let asked = 0;
  box = open({ verifyPin: () => { asked++; return wait(100).then(() => "no"); } });
  for (let i = 0; i < 3; i++) press(box, "Enter");
  await wait(300);
  out.heldEnter = asked;
  window.SievePause.hide();

  // --- the access code, asked for from the pause screen ---
  store.accessCodeConfig = { enabled: true, length: 64, scope: "critical" };
  box = open();
  box.value = "i will lose it all";
  press(box, "Enter");
  await wait(300);
  out.codeFocus = active();
  out.codeBox = cancelled($("sg-input"), ["ArrowLeft", "Home", "End"]);
  out.codeCancel = cancelled($("sg-cancel"), [" "]);
  $("sg-cancel").click();
  await wait(100);
  out.afterCode = { focus: active(), line: errorLine(), up: !!screen() };
  delete store.accessCodeConfig;
  box.value = "i will lose it all";
  press(box, "Enter");
  await wait(200);
  out.unlocked = { up: !!screen(), granted: out.granted };

  // --- the dialog on its own ---
  const opener = $("site-button");
  opener.focus();
  let answer = G.confirmUnlock("Turn it off");
  await wait(100);
  const tab = (shiftKey) => { press(document.activeElement, "Tab", { shiftKey }); return active(); };
  out.dialogFocus = active();
  out.forward = [tab(false), tab(false), tab(false)];
  out.backward = [tab(true), tab(true), tab(true)];
  document.querySelector(".sg-card").focus();
  out.fromCard = tab(false);
  $("sg-input").value = "nope";
  $("sg-confirm").click();
  await wait(200);
  out.dialogWrong = $("sg-error").textContent;
  press($("sg-input"), "Escape");
  out.escaped = { answer: await answer, focus: active() };

  answer = G.confirmUnlock("Turn it off");
  await wait(100);
  $("sg-input").value = "i will lose it all";
  $("sg-confirm").click();
  out.accepted = { answer: await answer, focus: active() };

  // The cool-off's stage has two buttons and no box.
  store.cooloffConfig = { hours: 24 };
  answer = G.confirmUnlock("Turn it off");
  await wait(100);
  out.waitFocus = active();
  out.waitTabs = [tab(false), tab(false)];
  opener.remove(); // the page was redrawn meanwhile
  $("sg-cancel").click();
  out.openerGone = await answer;
  return out;
}

const PAGE = `<!doctype html><meta charset="utf-8"><body>
<input id="site-box"><button id="site-button">Theirs</button>
<pre id="RESULTS"></pre>
<script>
  const store = {};
  const pick = (keys) => {
    const o = {};
    if (typeof keys === "string") keys = [keys];
    if (Array.isArray(keys)) { for (const k of keys) if (k in store) o[k] = store[k]; return o; }
    for (const k of Object.keys(keys || {})) o[k] = k in store ? store[k] : keys[k];
    return o;
  };
  window.chrome = {
    storage: {
      local: {
        get: (keys) => Promise.resolve(JSON.parse(JSON.stringify(pick(keys)))),
        set: (o) => { Object.assign(store, JSON.parse(JSON.stringify(o))); return Promise.resolve(); },
        remove: (keys) => { for (const k of [].concat(keys)) delete store[k]; return Promise.resolve(); },
      },
      onChanged: { addListener() {} },
    },
    runtime: { getURL: (p) => "/" + p },
  };
</script>
${FILES.map((f) => `<script src="/${f}"></script>`).join("\n")}
<script>
(${inPage})().catch((e) => ({ error: String((e && e.stack) || e) })).then((out) => {
  document.getElementById("RESULTS").textContent = "<<<" + JSON.stringify(out) + ">>>";
});
</script>
</body>`;

function serve() {
  const server = http.createServer((req, res) => {
    const file = req.url.slice(1);
    const js = FILES.includes(file);
    res.writeHead(js || !file ? 200 : 404, { "content-type": `text/${js ? "javascript" : "html"}; charset=utf-8` });
    res.end(js ? fs.readFileSync(path.join(ROOT, file)) : file ? "" : PAGE);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

async function render() {
  const server = await serve();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "sieve-ps-"));
  const args = [
    "--headless=new", "--disable-gpu", "--no-sandbox", `--user-data-dir=${profile}`,
    "--window-size=800,600", "--virtual-time-budget=30000", "--dump-dom",
    `http://127.0.0.1:${server.address().port}/`,
  ];
  try {
    const html = await new Promise((resolve, reject) => {
      execFile(CHROME, args, { maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
    });
    const found = /&lt;&lt;&lt;(.*?)&gt;&gt;&gt;/s.exec(html);
    assert.ok(found, "the page never reported results");
    const out = JSON.parse(found[1].replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"));
    assert.equal(out.error, undefined, out.error);
    return out;
  } finally {
    server.close();
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

let report = null;
const results = () => (report = report || render());

test("the PIN box takes every key, spaces and digits included, on a site that wants them", { skip }, async () => {
  assert.deepEqual((await results()).pinBox, []);
});

test("Space presses the pause screen's buttons, and does not scroll or press anything else", { skip }, async () => {
  const r = await results();
  assert.deepEqual(r.personalButton, ["PageDown"]);
  assert.deepEqual(r.revealButton, []);
  assert.deepEqual(r.siteBox, [" ", "ArrowDown"], "the site's own controls stay blocked");
  assert.deepEqual(r.siteButton, [" "]);
  assert.deepEqual(r.siteBody, [" ", "PageDown", "End"]);
});

test("the pause screen says what was wrong: the PIN, too many of them, or that it could not check", { skip }, async () => {
  const r = await results();
  assert.equal(r.wrong, "Incorrect PIN.");
  assert.equal(r.tooMany, "Too many wrong PINs. Try again in 5 mins.");
  assert.match(r.threw, /^Couldn't check the PIN/);
  assert.equal(r.threwStillUp, true);
});

test("a held Enter is one try", { skip }, async () => {
  assert.equal((await results()).heldEnter, 1);
});

test("the access code over the pause screen: its keys work, and calling it off is not a wrong PIN", { skip }, async () => {
  const r = await results();
  assert.equal(r.codeFocus, "sg-input");
  assert.deepEqual(r.codeBox, []);
  assert.deepEqual(r.codeCancel, []);
  assert.deepEqual(r.afterCode, { focus: "pin-input", line: "", up: true });
  assert.deepEqual(r.unlocked, { up: false, granted: 1 });
});

test("Tab goes round the dialog and never leaves it", { skip }, async () => {
  const r = await results();
  assert.equal(r.dialogFocus, "sg-input");
  assert.deepEqual(r.forward, ["sg-cancel", "sg-confirm", "sg-input"]);
  assert.deepEqual(r.backward, ["sg-confirm", "sg-cancel", "sg-input"]);
  assert.equal(r.fromCard, "sg-input");
  assert.equal(r.waitFocus, "sg-confirm");
  assert.deepEqual(r.waitTabs, ["sg-cancel", "sg-confirm"]);
});

test("closing the dialog gives the keyboard back to what opened it", { skip }, async () => {
  const r = await results();
  assert.equal(r.dialogWrong, "Incorrect PIN.");
  assert.deepEqual(r.escaped, { answer: false, focus: "site-button" });
  assert.deepEqual(r.accepted, { answer: true, focus: "site-button" });
  assert.equal(r.openerGone, false, "and copes when that has gone");
});
