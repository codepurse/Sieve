// test/holiday-test.mjs
// Sieve — tests for the maker's Christmas note at the top of Settings ›
// Overview: options.html #holiday, options.js setupHoliday().
//
//   node --test test/
//
// Pinned here: the note leads the Overview, above Warden; it says hello, thank
// you and that every protection stays free; it lists the holiday prices and
// where each goes; it opens on every visit and its × folds it for that visit
// only, keeping nothing; it is gone from 2 January 2027 by itself; and a build
// without Supporter doesn't offer what it can't sell.

import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import fs from "node:fs";

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

const HTML = read("options/options.html");
const JS = read("options/options.js");
const NOTE = HTML.slice(HTML.indexOf('<section class="holiday" id="holiday"'), HTML.indexOf('<section class="warden" id="warden"'));

// A stand-in for the few elements setupHoliday touches.
function element(extra = {}) {
  const handlers = {};
  return {
    hidden: false,
    removed: false,
    focused: false,
    dataset: {},
    href: "",
    addEventListener(type, fn) { handlers[type] = fn; },
    click() { if (handlers.click) handlers.click(); },
    focus() { this.focused = true; },
    remove() { this.removed = true; },
    ...extra
  };
}

const STORES = {
  storeChrome: "https://chromewebstore.google.com/detail/blocknsfw-%E2%80%93-porn-adult-co/fiecjgpoilkhmoieaboolkfmgbnhlhop",
  storeEdge: "https://microsoftedge.microsoft.com/addons/detail/blocknsfw-%E2%80%93-porn-adult-/imccbmfplknoadpaoopicfdpnnimgdab",
  storeFirefox: "https://addons.mozilla.org/en-US/firefox/addon/blocknsfw-porn-adult-content/"
};

// setupHoliday on its own, against the stand-ins, at a chosen moment.
function run({ now = new Date(2026, 11, 24, 12).getTime(), ua = "Mozilla/5.0 Chrome/150.0", pro = true } = {}) {
  const els = {
    holiday: element(),
    "holiday-band": element(),
    "holiday-folded": element({ hidden: true }),
    "holiday-hide": element(),
    "holiday-gift-sieve": element(),
    "holiday-blocknsfw": element({ dataset: { ...STORES }, href: STORES.storeChrome }),
    "section-pro": pro ? element() : null
  };
  const start = JS.indexOf("const HOLIDAY_ENDS");
  const end = JS.indexOf("function setupWarden(");
  assert.ok(start > 0 && end > start, "setupHoliday was not found in options.js");
  // No chrome: the note must keep nothing, so it never needs storage.
  const ctx = { document: { getElementById: (id) => els[id] || null }, navigator: { userAgent: ua } };
  vm.createContext(ctx);
  vm.runInContext(JS.slice(start, end) + "\nglobalThis.out = { HOLIDAY_ENDS, setupHoliday };", ctx);
  ctx.out.setupHoliday(now);
  return { els, HOLIDAY_ENDS: ctx.out.HOLIDAY_ENDS };
}

test("the note leads the Overview, above the Warden band", () => {
  const overview = HTML.slice(HTML.indexOf('id="section-dashboard"'), HTML.indexOf('id="section-usage"'));
  const holiday = overview.indexOf('<section class="holiday" id="holiday"');
  const warden = overview.indexOf('<section class="warden" id="warden"');
  assert.ok(holiday > 0 && warden > holiday, "first the note, then Warden");
  assert.ok(overview.indexOf("</header>") < holiday, "under the section's heading");
  assert.match(JS, /setupHoliday\(\);[\s\S]{0,200}setupWarden\(store\);/, "set up beside Warden, after setupPro");
  assert.ok(JS.indexOf("setupPro(store);") < JS.indexOf("setupHoliday();"), "after setupPro, which may remove the Supporter page");
});

test("it says hello, thank you, and that every protection stays free", () => {
  assert.match(NOTE, /Hey, everyone\. <em>Merry Christmas from Sieve\.<\/em>/);
  assert.match(NOTE, /thank you for using Sieve/);
  assert.match(NOTE, /Every protection in Sieve stays free, always\./);
  assert.match(NOTE, /&mdash; monolab<\/p>/, "signed as the About page's letter is");
});

test("the holiday prices, and where each goes", () => {
  const gifts = [...NOTE.matchAll(/<a class="holiday-gift"[\s\S]*?<\/a>/g)].map((m) => m[0]);
  assert.equal(gifts.length, 3);
  const [sieve, blocknsfw, warden] = gifts;
  assert.match(sieve, /href="#section-pro"/);
  assert.match(sieve, /Sieve[\s\S]*Supporter[\s\S]*45% off/);
  assert.match(blocknsfw, /BlockNSFW[\s\S]*Lifetime[\s\S]*45% off/);
  assert.match(blocknsfw, /target="_blank" rel="noopener noreferrer"/);
  for (const [key, url] of Object.entries(STORES)) {
    const attr = "data-" + key.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());
    assert.ok(blocknsfw.includes(`${attr}="${url}"`), attr);
  }
  assert.match(warden, /href="https:\/\/monolab\.dev\/warden" target="_blank" rel="noopener noreferrer"/);
  assert.match(warden, /Warden[\s\S]*Pro[\s\S]*30% off/);
  assert.match(NOTE, /through New Year&rsquo;s Day/);
  assert.doesNotMatch(NOTE, /<img|<script|<iframe|src=/, "nothing that fetches: Settings makes no extra requests");
});

test("it opens on every visit, and its × folds it for that visit only, keeping nothing", () => {
  const { els } = run();
  assert.equal(els["holiday-band"].hidden, false, "open");
  assert.equal(els["holiday-folded"].hidden, true);
  els["holiday-hide"].click();
  assert.equal(els["holiday-band"].hidden, true, "folded");
  assert.equal(els["holiday-folded"].hidden, false);
  assert.ok(els["holiday-folded"].focused, "focus follows to the bar");
  els["holiday-folded"].click();
  assert.equal(els["holiday-band"].hidden, false, "open again");
  assert.ok(els["holiday-hide"].focused);
  assert.match(HTML, /<button class="holiday-folded" id="holiday-folded" type="button" aria-controls="holiday-band" hidden>/);
});

test("shown through New Year's Day, by this computer's calendar, then gone", () => {
  assert.equal(run({ now: new Date(2026, 10, 28, 12).getTime() }).els.holiday.removed, false);
  assert.equal(run({ now: new Date(2027, 0, 1, 23, 59).getTime() }).els.holiday.removed, false);
  const after = run({ now: new Date(2027, 0, 2, 0, 0).getTime() });
  assert.equal(after.els.holiday.removed, true);
  assert.equal(after.HOLIDAY_ENDS, new Date(2027, 0, 2).getTime());
});

test("a build without Supporter doesn't offer Sieve's price", () => {
  assert.equal(run({ pro: true }).els["holiday-gift-sieve"].hidden, false);
  assert.equal(run({ pro: false }).els["holiday-gift-sieve"].hidden, true);
});

test("BlockNSFW's link goes to this browser's store", () => {
  const href = (ua) => run({ ua }).els["holiday-blocknsfw"].href;
  assert.equal(href("Mozilla/5.0 (Windows NT 10.0; rv:150.0) Gecko/20100101 Firefox/150.0"), STORES.storeFirefox);
  assert.equal(href("Mozilla/5.0 AppleWebKit/537.36 Chrome/150.0 Safari/537.36 Edg/150.0"), STORES.storeEdge);
  assert.equal(href("Mozilla/5.0 AppleWebKit/537.36 Chrome/150.0 Safari/537.36"), STORES.storeChrome);
});

test("the snow lands on it in December, as on the Warden band", () => {
  assert.match(read("common/christmas.js"), /roofs: "#holiday-band, #warden-band, \.nav-plate"/);
});
