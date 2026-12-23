// test/headless-page.mjs
// Runs one page in real headless Chrome and hands back what it reported. Shared
// by the page-script tests that need a real layout, a real event loop or a real
// security policy (see test/dark-patterns-detectors-test.mjs for why a fake DOM
// is not good enough for those).
//
// The page calls report(object) once, and that is what runPage() resolves to.
// Sieve's files are served from the working tree: "/content/x.js" on its own,
// or "/__bundle.js?a.js,b.js" for several as ONE script, which is how a
// manifest entry injects them.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

export const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

export const CHROME = [
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].find((p) => fs.existsSync(p));

/** Pass as a test's options, so it is skipped rather than failed without Chrome. */
export const needsChrome = { skip: !CHROME && "Chrome not found" };

/**
 * chrome.* as the page scripts use it, over a plain object. In the page:
 *   setStore({ key: value })   change storage, and tell every listener
 *   ask(message)               what the popup does: one message, one answer
 *   sent                       every message the scripts sent
 *   onSend(message)            reassign it to answer them
 */
export const FAKE_CHROME = (store) => `<script>
  const store = ${JSON.stringify(store)};
  const sent = [], onChanged = [], onMessage = [];
  let onSend = () => ({});
  const read = (keys) => {
    if (typeof keys === "string") keys = [keys];
    const names = Array.isArray(keys) ? keys : Object.keys(keys);
    const out = {};
    for (const k of names) if (k in store) out[k] = store[k]; else if (!Array.isArray(keys)) out[k] = keys[k];
    return Promise.resolve(JSON.parse(JSON.stringify(out)));
  };
  window.chrome = {
    storage: { local: { get: read, set: (o) => { Object.assign(store, o); return Promise.resolve(); } },
               onChanged: { addListener: (fn) => onChanged.push(fn) } },
    runtime: { getURL: (p) => location.origin + "/" + p,
               sendMessage: (m) => { sent.push(m); return Promise.resolve(onSend(m)); },
               onMessage: { addListener: (fn) => onMessage.push(fn) } },
  };
  function setStore(values) {
    const changes = {};
    for (const k of Object.keys(values)) { changes[k] = { oldValue: store[k], newValue: values[k] }; store[k] = values[k]; }
    for (const fn of onChanged) fn(changes, "local");
  }
  const ask = (message) => new Promise((resolve) => {
    for (const fn of onMessage) {
      let answered = false;
      if (fn(message, {}, (value) => { answered = true; resolve(value); }) === true || answered) return;
    }
    resolve(undefined);
  });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const report = (value) => {
    const pre = document.createElement("pre");
    pre.textContent = "<<<" + encodeURIComponent(JSON.stringify(value)) + ">>>";
    document.body.appendChild(pre);
  };
  window.addEventListener("unhandledrejection", (e) => report({ fatal: String(e.reason && e.reason.stack || e.reason) }));
</script>`;

/**
 * @param {string} html
 * @param {object} [opts]
 * @param {object} [opts.headers]  extra response headers for the page itself
 * @param {Record<string, string>} [opts.pages]  more pages, by path ("/frame")
 * @param {string} [opts.path]     the page's own address, "/" unless given
 */
export async function runPage(html, { headers = {}, pages = {}, path: at = "/" } = {}) {
  const server = http.createServer((req, res) => {
    const [url, query = ""] = decodeURIComponent(req.url).split("?");
    const send = (type, body, extra) => {
      res.writeHead(200, { "content-type": type + "; charset=utf-8", ...extra });
      res.end(body);
    };
    if (url === at) return send("text/html", html, headers);
    if (pages[url] !== undefined) return send("text/html", pages[url]);
    const source = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
    if (url === "/__bundle.js") return send("text/javascript", query.split(",").map(source).join("\n;\n"));
    const file = path.join(ROOT, url.replace(/^\/+/, ""));
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404);
      return res.end("not found");
    }
    send(file.endsWith(".json") ? "application/json" : "text/javascript", fs.readFileSync(file));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "sieve-page-"));
  try {
    const dom = await new Promise((resolve, reject) => {
      execFile(
        CHROME,
        [
          "--headless=new",
          "--disable-gpu",
          "--no-sandbox",
          // A frame from another site would get a process of its own, and the
          // virtual clock below does not wait for that one.
          "--disable-site-isolation-trials",
          "--disable-features=IsolateOrigins,site-per-process",
          `--user-data-dir=${profile}`,
          "--window-size=1100,900",
          "--virtual-time-budget=30000",
          "--dump-dom",
          `http://127.0.0.1:${server.address().port}${at}`,
        ],
        { maxBuffer: 64 * 1024 * 1024 },
        (err, stdout) => (err ? reject(err) : resolve(stdout))
      );
    });
    const found = /&lt;&lt;&lt;(.*?)&gt;&gt;&gt;/s.exec(dom);
    if (!found) throw new Error("the page never reported results");
    const value = JSON.parse(decodeURIComponent(found[1]));
    if (value.fatal) throw new Error("the page failed: " + value.fatal);
    if (process.env.SIEVE_DP_DEBUG) console.log(JSON.stringify(value, null, 1));
    return value;
  } finally {
    server.close();
    fs.rmSync(profile, { recursive: true, force: true });
  }
}
