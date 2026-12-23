// test/warden-launch-test.mjs
// Sieve — tests for the Product Hunt row in the Warden band (Settings ›
// Overview): options.html #warden-launch, options.js setupWardenLaunch().
//
//   node --test test/
//
// Warden launches on Product Hunt on Saturday 5 December 2026 at 12:01 AM
// Pacific. Pinned here: the row says "soon" before that, "live" for Product
// Hunt's launch day (to midnight Pacific), and is gone after it, so a release
// that is still installed later never points at an old launch; and it adds
// nothing that would fetch from Product Hunt, since Settings makes no requests
// beyond the ones PRIVACY.md lists.

import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import fs from "node:fs";

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

const HTML = read("options/options.html");
const JS = read("options/options.js");
const URL_PH = "https://www.producthunt.com/products/warden-9?launch=warden-12";

// The launch block of options.js, run on its own.
function launchCode() {
  const start = JS.indexOf("// --- Warden on Product Hunt");
  const end = JS.indexOf("function setupWardenLaunch");
  assert.ok(start > 0 && end > start, "the launch block was not found in options.js");
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(
    JS.slice(start, end) + "\nglobalThis.out = { WARDEN_LAUNCH, wardenLaunchPhase, wardenLaunchLocalTime };",
    ctx
  );
  return ctx.out;
}

const pacific = (local) => Date.parse(`${local}-08:00`); // December is PST, UTC−8

test("the launch starts at 12:01 AM Pacific on 5 December 2026", () => {
  const { WARDEN_LAUNCH } = launchCode();
  assert.equal(WARDEN_LAUNCH.start, pacific("2026-12-05T00:01"));
  assert.equal(WARDEN_LAUNCH.end, pacific("2026-12-06T00:00"), "Product Hunt's day ends at midnight Pacific");
  assert.match(HTML, /<time datetime="2026-12-05T00:01-08:00">/, "the row's own date agrees");
});

test("soon before launch, live through launch day, then over", () => {
  const { wardenLaunchPhase: phase } = launchCode();
  assert.equal(phase(Date.parse("2026-11-09T12:00Z")), "soon");
  assert.equal(phase(pacific("2026-12-05T00:00")), "soon", "one minute early");
  assert.equal(phase(pacific("2026-12-05T00:01")), "live");
  assert.equal(phase(pacific("2026-12-05T23:59")), "live");
  assert.equal(phase(pacific("2026-12-06T00:00")), "over");
  assert.equal(phase(Date.parse("2027-03-01T00:00Z")), "over");
});

test("the reader's own time is added only when it isn't Pacific, and never splits", () => {
  const { wardenLaunchLocalTime: local } = launchCode();
  assert.equal(local("America/Los_Angeles"), "", "Pacific readers already have it");
  const manila = local("Asia/Manila");
  assert.match(manila, /4:01/);
  assert.match(local("Europe/London"), /8:01/);
  assert.doesNotMatch(manila, /[ \t]/, "no ordinary spaces, so 4:01 and PM stay on one line");
});

test("the row is hidden in the markup, so it never shows unless the page decides it should", () => {
  assert.match(HTML, /<div class="warden-launch" id="warden-launch" hidden>/);
  assert.match(read("options/options.css"), /\.warden-launch\[hidden\] \{\s*display: none;/);
  assert.match(JS, /part\(setupWarden, store\);\s*\n\s*part\(setupWardenLaunch\);/, "called beside the band's own setup");
});

test("it links to Warden's launch, in a new tab, and fetches nothing from Product Hunt", () => {
  const row = HTML.slice(HTML.indexOf('id="warden-launch"'), HTML.indexOf('id="warden-hide"'));
  const links = [...row.matchAll(/<a [^>]*>/g)].map((m) => m[0]);
  assert.equal(links.length, 1);
  assert.ok(links[0].includes(`href="${URL_PH}"`), links[0]);
  assert.match(links[0], /target="_blank"/);
  assert.match(links[0], /rel="noopener noreferrer"/);
  assert.doesNotMatch(row, /<img|<script|<iframe|src=/, "no badge or widget: Settings makes no extra requests");
  assert.doesNotMatch(HTML + JS, /api\.producthunt\.com/);
});
