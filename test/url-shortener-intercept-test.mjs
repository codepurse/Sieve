// test/url-shortener-intercept-test.mjs
// Sieve — the click half of the URL Shortener Resolver
// (content/url-shortener-intercept.js).
//
//   node --test test/
//
// A click can only be prevented while it is being delivered. The script used to
// read its setting first, with an await, and by the time the answer came the
// browser had already followed the link: the feature did nothing, with no error
// anywhere. So what is pinned is the state of the event the moment dispatch
// returns, in a real browser.
//
// NOTHING HERE MAY FOLLOW A LINK. The shortener is a made-up name, the page's
// own listener stops whatever Sieve let through, and the resolver never
// answers, with its three-second "let it go" timer taken away.

import test from "node:test";
import assert from "node:assert/strict";
import { FAKE_CHROME, needsChrome, runPage } from "./headless-page.mjs";

const page = (store, script) => `<!doctype html><meta charset="utf-8"><body>${FAKE_CHROME(store)}
<a id="short" href="https://short.invalid/x">short</a>
<a id="plain" href="https://plain.invalid/x">plain</a>
<a id="tab" href="https://short.invalid/x" target="_blank">new tab</a>
<script>
  onSend = () => new Promise(() => {});
  const realFetch = window.fetch;
  window.fetch = (url) => String(url).includes("url-shorteners.json")
    ? Promise.resolve(new Response('["short.invalid"]')) : realFetch(url);
  const realTimer = window.setTimeout;
  window.setTimeout = (fn, ms, ...rest) => (ms === 3000 ? 0 : realTimer(fn, ms, ...rest));
  // Sieve listens on window, in the capture phase, and stops what it takes. So
  // reaching this listener means the click was left to the browser.
  let left = false;
  document.addEventListener("click", (e) => { left = true; e.preventDefault(); });
  const click = (id, more) => {
    left = false;
    document.getElementById(id).dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...more }));
    return left ? "left alone" : "taken";
  };
  const asked = () => sent.filter((m) => m.type === "SIEVE_RESOLVE_SHORTENER").map((m) => m.url);
</script>
<script src="/content/url-shortener-intercept.js"></script>
<script>(async () => { await wait(200); ${script} })();</script></body>`;

test("a click on a short link is taken before the browser can follow it", needsChrome, async () => {
  const r = await runPage(
    page({}, `report({ short: click("short"), asked: asked(), plain: click("plain"), tab: click("tab"), ctrl: click("short", { ctrlKey: true }) });`)
  );
  assert.equal(r.short, "taken");
  assert.deepEqual(r.asked, ["https://short.invalid/x"]);
  assert.deepEqual([r.plain, r.tab, r.ctrl], ["left alone", "left alone", "left alone"]);
});

test("the setting is respected, and followed when it changes", needsChrome, async () => {
  const r = await runPage(
    page({ urlShortenerResolverEnabled: false }, `
      const off = click("short");
      setStore({ urlShortenerResolverEnabled: true }); const on = click("short");
      setStore({ urlShortenerResolverEnabled: false }); report({ off, on, offAgain: click("short"), asked: asked().length });`)
  );
  assert.deepEqual(r, { off: "left alone", on: "taken", offAgain: "left alone", asked: 1 });
});
