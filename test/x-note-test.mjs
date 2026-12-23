// test/x-note-test.mjs
// Sieve — tests for "On X", the maker's social account, on Settings ›
// Overview: options.html #x-note, options.js setupXNote().
//
//   node --test test/
//
// Pinned here: it is second on the Overview, under the Christmas note and
// above Warden, with the gaps for either neighbour; it links to
// @madebyalfon in a new tab and tells anyone who stays off X that every update
// is in the release notes too; it asks for nothing else; it is paper and ink,
// never green; and its × folds it to a one-line bar that is remembered.

import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import fs from "node:fs";

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

const HTML = read("options/options.html");
const CSS = read("options/options.css");
const JS = read("options/options.js");
const NOTE = HTML.slice(HTML.indexOf('<section class="x-note" id="x-note"'), HTML.indexOf('<section class="warden" id="warden"'));

function element(extra = {}) {
  const handlers = {};
  return {
    hidden: false,
    focused: false,
    addEventListener(type, fn) { handlers[type] = fn; },
    click() { if (handlers.click) handlers.click(); },
    focus() { this.focused = true; },
    ...extra
  };
}

// setupXNote on its own, against stand-ins, with what storage held.
function run(store = {}) {
  const els = {
    "x-note-band": element(),
    "x-note-folded": element({ hidden: true }),
    "x-note-hide": element()
  };
  const saved = [];
  const start = JS.indexOf("function setupXNote(");
  const end = JS.indexOf("// --- Warden on Product Hunt");
  assert.ok(start > 0 && end > start, "setupXNote is in options.js");
  const context = {
    document: { getElementById: (id) => els[id] || null },
    chrome: { storage: { local: { set: (o) => saved.push(o) } } }
  };
  vm.runInNewContext(JS.slice(start, end) + "\nsetupXNote(store);", { ...context, store });
  return { els, saved };
}

test("On X is second: under the Christmas note, above Warden", () => {
  const holiday = HTML.indexOf('<section class="holiday" id="holiday"');
  const note = HTML.indexOf('<section class="x-note" id="x-note"');
  const warden = HTML.indexOf('<section class="warden" id="warden"');
  assert.ok(holiday > 0 && note > holiday && warden > note);
  // Nothing else between the note and it, or between it and Warden.
  assert.doesNotMatch(HTML.slice(holiday, note), /<section class="(?!holiday)/);
  assert.doesNotMatch(HTML.slice(note + 1, warden), /<section class="(?!x-note)/);
  // First under the heading once the note has gone, it keeps Warden's gap;
  // beside the note and Warden, the smaller one.
  assert.match(CSS, /\.x-note \{\n  margin: 28px 0 8px;\n\}/);
  assert.match(CSS, /\.holiday \+ \.x-note,\n\.x-note \+ \.warden \{\n  margin-top: 16px;\n\}/);
});

test("it links to @madebyalfon in a new tab, and says the release notes have every update too", () => {
  assert.match(NOTE, /<h2 class="x-note-title" id="x-note-title">I&rsquo;m on X now\. <em>Come say hi\.<\/em><\/h2>/);
  const follow = NOTE.match(/<a class="btn btn-primary x-note-follow" id="x-note-follow" href="([^"]+)" target="_blank" rel="noopener noreferrer">[\s\S]*?Follow @madebyalfon<\/a>/);
  assert.ok(follow, "one button to the profile");
  assert.equal(follow[1], "https://x.com/madebyalfon");
  assert.match(NOTE, /Not on X\? Every update is in the <a href="\.\.\/pages\/release-notes\.html" target="_blank" rel="noopener">release notes<\/a> too\./);
  // It asks for nothing else: no price, no review, no reward.
  assert.doesNotMatch(NOTE.replace(/<!--[\s\S]*?-->/g, ""), /\$\d|review|gift|% off/i);
});

test("it is paper and ink, never green: green means on", () => {
  const rules = CSS.slice(CSS.indexOf("/* On X"), CSS.indexOf("@container (max-width: 800px) {\n  .x-note-band"));
  assert.ok(rules.length > 0);
  assert.doesNotMatch(rules, /--on\b|--green|--band\b|#0d3b31|#1f3a32/);
  assert.match(rules, /\.x-note-band \{[\s\S]*?border: 1px solid var\(--rule-strong\);/);
});

test("it opens in full the first time", () => {
  const { els } = run({});
  assert.equal(els["x-note-band"].hidden, false);
  assert.equal(els["x-note-folded"].hidden, true);
});

test("its × folds it to one line and keeps that; Show opens it again and keeps that", () => {
  const { els, saved } = run({});
  els["x-note-hide"].click();
  assert.equal(els["x-note-band"].hidden, true);
  assert.equal(els["x-note-folded"].hidden, false);
  assert.ok(els["x-note-folded"].focused, "focus follows to the bar");
  assert.equal(saved.at(-1).xNoteFolded, true);
  els["x-note-folded"].click();
  assert.equal(els["x-note-band"].hidden, false);
  assert.ok(els["x-note-hide"].focused, "focus goes back to the ×");
  assert.equal(saved.at(-1).xNoteFolded, false);
});

test("folded once, it stays folded on the next visit", () => {
  const { els } = run({ xNoteFolded: true });
  assert.equal(els["x-note-band"].hidden, true);
  assert.equal(els["x-note-folded"].hidden, false);
});

test("the folded choice is read in the page's one batched storage read", () => {
  assert.match(JS, /wardenFolded: false,\s*\/\/[^\n]*\n\s*xNoteFolded: false,/);
  assert.match(JS, /part\(setupWardenLaunch\);\s*\/\/[^\n]*\n\s*part\(setupXNote, store\);/);
});
