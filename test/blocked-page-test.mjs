// test/blocked-page-test.mjs
// Sieve — tests for what the block page does on opening (pages/blocked.js):
// what it records, and when it offers to allow the site.
//
//   node --test test/
//
// Two ways this went wrong. The page is web accessible, so a website could
// frame it, have an attempt recorded that nobody made, and put its own words
// around the Allow button. And every opening counted as an attempt, so
// reloading the page, or the browser bringing yesterday's tabs back, ended a
// streak.
//
// Run in real headless Chrome with the real pages/blocked.html: the frame
// check is about what one origin may read of another, which only a browser
// decides. The worker and the Pro parts are stood in for.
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

// What the page is opened with. `saw` is the address the worker remembers this
// tab going to; without it the worker has seen nothing lately, which is how a
// reload looks. `frame` puts the page in one: a website's, or one of ours.
const CASES = {
  opened: { query: "category=gambling&saw=https://www.bet.example/play" },
  reloaded: { query: "category=gambling" },
  shortLink: { query: "category=gambling&resolved=https://bet.example/" },
  framed: { query: "category=gambling&saw=https://www.bet.example/play", frame: "website" },
  framedByUs: { query: "category=gambling&saw=https://www.bet.example/play", frame: "ours" },
};

// Before the page's own scripts: the extension, as far as this page asks it.
// Everything asked is told to the top page, which may be another site's.
function shim() {
  const saw = new URLSearchParams(location.search).get("saw");
  const say = (what) => window.top.postMessage(what, "*");
  window.say = say;
  window.chrome = {
    tabs: { getCurrent: async () => ({ id: 7 }) },
    runtime: {
      getURL: (p) => "/" + p,
      sendMessage: async (m) => {
        say(m.type);
        return m.type === "GET_BLOCKED_URL" ? { url: saw } : { ok: true };
      },
    },
    storage: {
      local: { get: async (k) => (k && typeof k === "object" && !Array.isArray(k) ? k : {}), set: async () => {}, remove: async () => {} },
      onChanged: { addListener() {} },
    },
  };
}

// In place of pro/streaks.js and pro/urge.js: as there, the urge screen
// records the attempt itself, through SieveStreaks, and then leads the page.
function standIns() {
  window.SieveStreaks = { recordAttempt: async () => window.say("streak ended") };
  window.SieveUrge = {
    onBlocked: async (category) => {
      await window.SieveStreaks.recordAttempt(category);
      window.say("urge screen");
    },
  };
}

// The last thing the page says, once it has had time to say the rest; the
// report is written when this arrives.
function lookBack() {
  setTimeout(() => {
    const shown = (id) => !document.getElementById(id).hidden;
    window.say({ allow: shown("allow-actions"), address: shown("origin-wrap") && document.getElementById("origin-url").textContent });
  }, 1000);
}

const run = (fn) => `<script>(${fn})();</script>`;

function blockedPage() {
  return fs
    .readFileSync(path.join(ROOT, "pages/blocked.html"), "utf8")
    .replace(/<head>/i, () => "<head>" + run(listen) + run(shim))
    .replace('<script src="blocked.js"></script>', (tag) => run(standIns) + tag + run(lookBack));
}

// In the top page, whichever that is: hears what the block page says.
function listen() {
  if (window.top !== window) return;
  const heard = [];
  addEventListener("message", (e) => {
    heard.push(e.data);
    if (typeof e.data === "string") return;
    const pre = document.createElement("pre");
    pre.textContent = "<<<" + JSON.stringify(heard) + ">>>";
    document.body.append(pre);
  });
}

const outerPage = (src) => `<!doctype html><meta charset="utf-8"><body>${run(listen)}<iframe src="${src}"></iframe>`;

const TYPES = { ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };

const blockedUrl = (name, port) => `http://127.0.0.1:${port}/pages/blocked.html?${CASES[name].query}`;

function serve() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    const send = (type, body) => {
      res.writeHead(200, { "content-type": type + "; charset=utf-8" });
      res.end(body);
    };
    if (url.pathname === "/outer") return send("text/html", outerPage(blockedUrl(url.searchParams.get("case"), server.address().port)));
    if (url.pathname === "/pages/blocked.html") return send("text/html", blockedPage());
    const file = path.join(ROOT, decodeURIComponent(url.pathname));
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404);
      return res.end();
    }
    send(TYPES[path.extname(file)] || "application/octet-stream", fs.readFileSync(file));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

async function render(name, port) {
  const { frame } = CASES[name];
  // "localhost" is another origin than 127.0.0.1, as a website is to ours.
  const address = frame
    ? `http://${frame === "website" ? "localhost" : "127.0.0.1"}:${port}/outer?case=${name}`
    : blockedUrl(name, port);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "sieve-bp-"));
  const args = [
    "--headless=new", "--disable-gpu", "--no-sandbox", `--user-data-dir=${profile}`,
    // One process for the page and its frame, so the virtual clock runs both;
    // what one origin may read of another stays the same.
    "--disable-features=IsolateOrigins,site-per-process", "--disable-site-isolation-trials",
    "--virtual-time-budget=20000", "--dump-dom", address,
  ];
  try {
    const html = await new Promise((resolve, reject) => {
      execFile(CHROME, args, { maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
    });
    const found = /&lt;&lt;&lt;(.*?)&gt;&gt;&gt;/s.exec(html);
    assert.ok(found, `"${name}" never reported`);
    const heard = JSON.parse(found[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&"));
    const seen = heard.find((h) => typeof h === "object");
    return { heard: heard.filter((h) => typeof h === "string"), ...seen };
  } finally {
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

let reports = null;
function results() {
  return (reports = reports || (async () => {
    const server = await serve();
    try {
      const names = Object.keys(CASES);
      const outs = await Promise.all(names.map((n) => render(n, server.address().port)));
      return Object.fromEntries(names.map((n, i) => [n, outs[i]]));
    } finally {
      server.close();
    }
  })());
}

const count = (r, what) => r.heard.filter((h) => h === what).length;

test("a page the browser was going to and Sieve blocked is one attempt, with its address and Allow", { skip }, async () => {
  const { opened } = await results();
  assert.equal(count(opened, "SIEVE_RECORD_ATTEMPT"), 1);
  assert.equal(count(opened, "streak ended"), 1);
  assert.equal(count(opened, "urge screen"), 1);
  assert.equal(count(opened, "SIEVE_RECORD_BLOCK"), 1);
  assert.equal(opened.address, "https://www.bet.example/play");
  assert.equal(opened.allow, true);
});

test("a reload is not another attempt, and the urge screen still leads it", { skip }, async () => {
  const { reloaded } = await results();
  assert.equal(count(reloaded, "SIEVE_RECORD_ATTEMPT"), 0);
  assert.equal(count(reloaded, "streak ended"), 0);
  assert.equal(count(reloaded, "urge screen"), 1);
  assert.equal(reloaded.address, false);
  assert.equal(reloaded.allow, false);
});

test("a short link's page records what it did before", { skip }, async () => {
  const { shortLink } = await results();
  assert.equal(count(shortLink, "SIEVE_RECORD_ATTEMPT"), 0);
  assert.equal(count(shortLink, "streak ended"), 1);
});

test("in a website's frame the page records nothing and offers nothing", { skip }, async () => {
  const { framed } = await results();
  assert.deepEqual(framed.heard, []);
  assert.equal(framed.allow, false);
});

// store-assets/ renders the real page this way.
test("in a page of ours it works as usual", { skip }, async () => {
  const { framedByUs } = await results();
  assert.equal(count(framedByUs, "SIEVE_RECORD_ATTEMPT"), 1);
  assert.equal(framedByUs.allow, true);
});
