// test/reddit-cleanup-test.mjs
// Sieve — tests for Site Cleanup → Reddit (content/reddit-clean.js and
// content/reddit-clean.css).
//
//   node --test test/
//
// Four things are pinned here.
//
// 1. WIRING. Each switch is a key the settings page writes, a class the content
//    script puts on <html>, and a rule that uses it — in the stylesheet, or in
//    the sheet the script adopts into Reddit's shadow roots. A misspelling
//    anywhere just makes the switch do nothing.
//
// 2. THE STYLESHEET ONLY HIDES. Every rule is scoped to one of the script's
//    classes and does nothing but display: none, apart from the one line that
//    says who emptied a feed.
//
// 3. THE SHADOW-ROOT SHEET. It holds exactly the rules of the switches that are
//    on, every component gets the same sheet once, a component Reddit has not
//    drawn yet gets it when it is, and nothing is watched while no shadow
//    switch is on.
//
// 4. WHERE IT RUNS. Only on www.reddit.com — never on every page.
//
// As with the other content-script tests, this proves the decisions, not that
// Reddit's markup still matches. That was checked on live www.reddit.com
// (signed out, November 2026) and should be again when Reddit moves.

import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import fs from "node:fs";

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), "utf8");
const readJson = (p) => JSON.parse(read(p));

const SOURCE = read("../content/reddit-clean.js");
const CSS = read("../content/reddit-clean.css");
const OPTIONS = read("../options/options.js");
const OPTIONS_HTML = read("../options/options.html");
const MANIFEST = readJson("../manifest.json");
const MANIFEST_FF = readJson("../manifest.firefox.json");

// --- helpers ----------------------------------------------------------------

// The Reddit card's definition on the settings page, as text.
function redditCard() {
  const list = OPTIONS.indexOf("const SITE_CLEANUP_SITES");
  const start = OPTIONS.indexOf('id: "reddit"', list);
  const last = OPTIONS.indexOf("function scRow");
  // Up to the next site's card (each opens a line with "  {"), or the list's end.
  const next = OPTIONS.indexOf("\n  {", start);
  const end = next > start && next < last ? next : last;
  assert.ok(list > 0 && start > list && end > start, "the Reddit card was not found in options.js");
  return OPTIONS.slice(start, end);
}

const redditKeys = () => [...redditCard().matchAll(/\{ key: "(\w+)"/g)].map((m) => m[1]);

// The stylesheet as a flat list of { selector, body }, comments stripped.
function cssRules() {
  const bare = CSS.replace(/\/\*[\s\S]*?\*\//g, "");
  const rules = [];
  for (const m of bare.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    let depth = 0;
    let cur = "";
    for (const ch of m[1]) {
      if (ch === "(") depth++;
      if (ch === ")") depth--;
      if (ch === "," && depth === 0) {
        rules.push({ selector: cur.trim(), body: m[2] });
        cur = "";
      } else cur += ch;
    }
    if (cur.trim()) rules.push({ selector: cur.trim(), body: m[2] });
  }
  return rules;
}

// A Reddit component: an element whose shadow root may not exist yet.
function host({ drawn = true } = {}) {
  const el = {
    nodeType: 1,
    isConnected: true,
    shadowRoot: drawn ? { adoptedStyleSheets: ["reddit's own"] } : null,
    firstElementChild: null,
    matches: () => true,
    querySelectorAll: () => [],
    draw() {
      el.shadowRoot = { adoptedStyleSheets: ["reddit's own"] };
    },
  };
  return el;
}

// Runs the script in a sandbox with just enough of a browser: a classList, a
// constructable sheet that records its text, a MutationObserver that records
// whether it is watching, and timers the test fires by hand.
async function load(settings = {}, hosts = []) {
  const classes = new Set();
  const listeners = [];
  const sheets = [];
  const timers = [];
  const observers = [];

  class FakeSheet {
    constructor() {
      this.text = "";
      sheets.push(this);
    }
    replaceSync(t) {
      this.text = t;
    }
  }
  class FakeObserver {
    constructor(cb) {
      this.cb = cb;
      this.watching = false;
      observers.push(this);
    }
    observe() {
      this.watching = true;
    }
    disconnect() {
      this.watching = false;
    }
  }

  const sandbox = {
    window: {},
    CSSStyleSheet: FakeSheet,
    MutationObserver: FakeObserver,
    setTimeout: (fn) => (timers.push(fn), timers.length),
    clearTimeout: () => {},
    chrome: {
      storage: {
        local: { get: async () => ({ siteCleanup: { reddit: settings, google: { enabled: true, hideAiOverview: true } } }) },
        onChanged: { addListener: (fn) => listeners.push(fn) },
      },
    },
    document: {
      documentElement: {
        nodeType: 1,
        firstElementChild: {},
        classList: { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) },
        matches: () => false,
        querySelectorAll: () => hosts,
      },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox);
  await new Promise((r) => setImmediate(r)); // let the storage read resolve
  const change = (reddit) => {
    for (const fn of listeners) fn({ siteCleanup: { newValue: { reddit } } }, "local");
  };
  const fireTimers = () => {
    const due = timers.splice(0);
    for (const fn of due) fn();
  };
  const watching = () => observers.some((o) => o.watching);
  const added = (...nodes) => {
    for (const o of observers) if (o.watching) o.cb([{ addedNodes: nodes }]);
  };
  return { classes, change, sheets, fireTimers, watching, added };
}

// What the script adopts into shadow roots, keyed by switch.
const SHADOW_KEYS = ["hideVoteCounts", "hideTrending", "hideAnswers"];

// --- 1. wiring ----------------------------------------------------------------

test("every Reddit switch on the settings page sets one class, and something uses it", async () => {
  const keys = redditKeys();
  assert.ok(keys.length >= 7, `expected the full Reddit card, found ${keys.length} keys`);
  const selectors = cssRules().map((r) => r.selector);

  for (const key of keys) {
    const { classes, sheets } = await load({ enabled: true, [key]: true });
    assert.equal(classes.size, 1, `${key} should set exactly one class, set: ${[...classes]}`);
    const [cls] = classes;
    const styled = selectors.some((s) => s.startsWith(`html.${cls} `));
    const adopted = sheets.some((s) => s.text.includes("display: none"));
    assert.ok(styled || adopted, `${key} sets "${cls}", but neither the stylesheet nor the shadow sheet uses it`);
    assert.equal(adopted, SHADOW_KEYS.includes(key), `${key} ${adopted ? "should not" : "should"} reach into shadow roots`);
  }
});

test("nothing is applied while the master switch is off", async () => {
  const all = Object.fromEntries(redditKeys().map((k) => [k, true]));
  const { classes, sheets, watching } = await load({ ...all, enabled: false });
  assert.equal(classes.size, 0);
  assert.ok(sheets.every((s) => s.text === ""), "the shadow sheet should be empty");
  assert.equal(watching(), false, "nothing to adopt, so nothing to watch for");
});

test("it reads only its own card, and follows a change without a reload", async () => {
  const { classes, change } = await load({});
  assert.equal(classes.size, 0, "Google's settings must not leak in");
  change({ enabled: true, hideHomeFeed: true });
  assert.deepEqual([...classes], ["sv-r-hide-home"]);
  change({ enabled: false, hideHomeFeed: true });
  assert.equal(classes.size, 0);
});

test("the settings page has a place to draw the card", () => {
  assert.match(OPTIONS_HTML, /id="sc-reddit-body"/);
});

// --- 2. the stylesheet --------------------------------------------------------

test("every rule is scoped to one of the script's classes, and only hides", () => {
  const rules = cssRules();
  assert.ok(rules.length > 10);
  for (const { selector, body } of rules) {
    assert.match(selector, /^html\.sv-r-[a-z-]+ /, `unscoped rule: ${selector}`);
    if (selector.endsWith("::after")) {
      assert.match(body, /content: "Feed hidden by Sieve"/, `${selector} should only say who emptied the feed`);
      continue;
    }
    assert.equal(body.replace(/\s+/g, " ").trim(), "display: none !important;", `${selector} does more than hide`);
  }
});

test("feeds are found by the route Reddit stamps on its app, so in-site clicks need no script", () => {
  const feed = cssRules().filter((r) => r.selector.startsWith("html.sv-r-hide-home "));
  assert.ok(feed.length >= 2);
  for (const { selector } of feed) {
    for (const route of ["frontpage", "popular", "news"]) {
      assert.ok(selector.includes(`[routename="${route}"]`), `${selector} should cover the ${route} route`);
    }
    // A subreddit or a thread must never be emptied by "home feed".
    assert.doesNotMatch(selector, /subreddit|post_page|global_serp/);
  }
});

test("nothing is found by its (translated) wording", () => {
  const bare = CSS.replace(/\/\*[\s\S]*?\*\//g, "");
  assert.doesNotMatch(bare, /aria-label|:contains/, "no text-based matching");
  for (const sel of Object.values(SHADOW_SELECTORS())) assert.doesNotMatch(sel, /aria-label|:contains/);
});

// The shadow rules, read out of the script.
function SHADOW_SELECTORS() {
  const block = SOURCE.slice(SOURCE.indexOf("const SHADOW_RULES"), SOURCE.indexOf("};", SOURCE.indexOf("const SHADOW_RULES")));
  return Object.fromEntries([...block.matchAll(/(\w+):\s*\n?\s*(['"])(.+?)\2/g)].map((m) => [m[1], m[3]]));
}

// --- 3. the shadow-root sheet --------------------------------------------------

test("the shadow sheet holds exactly the rules of the switches that are on", async () => {
  const sel = SHADOW_SELECTORS();
  assert.deepEqual(Object.keys(sel).sort(), [...SHADOW_KEYS].sort());

  const { sheets, change } = await load({ enabled: true, hideVoteCounts: true }, [host()]);
  assert.equal(sheets.length, 1, "one sheet, shared by every component");
  const [sheet] = sheets;
  assert.ok(sheet.text.includes(sel.hideVoteCounts));
  assert.ok(!sheet.text.includes(sel.hideTrending));
  assert.match(sheet.text, /\{ display: none !important; \}$/);

  change({ enabled: true, hideVoteCounts: true, hideTrending: true });
  assert.ok(sheet.text.includes(sel.hideVoteCounts) && sheet.text.includes(sel.hideTrending));
  assert.equal(sheets.length, 1, "a change rewrites the same sheet");

  change({ enabled: true, hideHomeFeed: true });
  assert.equal(sheet.text, "", "page-only switches leave the shadow sheet empty");
});

test("typing in the search box is never hidden, only the empty box's trending list", () => {
  const { hideTrending } = SHADOW_SELECTORS();
  assert.match(hideTrending, /trending-searches/);
  assert.doesNotMatch(hideTrending, /typeahead|search-dropdown-results-container/);
});

test("each component gets the sheet once, beside Reddit's own sheets", async () => {
  const a = host();
  const b = host();
  const { sheets, added } = await load({ enabled: true, hideVoteCounts: true }, [a, b]);
  const [sheet] = sheets;
  for (const h of [a, b]) {
    assert.deepEqual([...h.shadowRoot.adoptedStyleSheets], ["reddit's own", sheet], "added, never replacing Reddit's");
  }
  added(a); // seen again, e.g. moved in the page
  assert.equal(a.shadowRoot.adoptedStyleSheets.length, 2, "adopted twice");
});

test("a component Reddit has not drawn yet gets the sheet once it is", async () => {
  const late = host({ drawn: false });
  const { sheets, fireTimers } = await load({ enabled: true, hideVoteCounts: true }, [late]);
  fireTimers(); // still not drawn: it keeps waiting
  late.draw();
  fireTimers();
  assert.deepEqual([...late.shadowRoot.adoptedStyleSheets], ["reddit's own", sheets[0]]);
});

test("new components are watched for only while a shadow switch is on", async () => {
  const { watching, change } = await load({ enabled: true, hideHomeFeed: true });
  assert.equal(watching(), false, "a page-only switch needs no observer");
  change({ enabled: true, hideHomeFeed: true, hideVoteCounts: true });
  assert.equal(watching(), true);
  change({ enabled: true, hideHomeFeed: true });
  assert.equal(watching(), false);
});

test("a browser that refuses the sheet keeps the page switches working", async () => {
  const stubborn = host();
  Object.defineProperty(stubborn.shadowRoot, "adoptedStyleSheets", {
    get: () => [],
    set: () => {
      throw new Error("not here");
    },
  });
  const { classes, watching } = await load({ enabled: true, hideVoteCounts: true, hideHomeFeed: true }, [stubborn]);
  assert.ok(classes.has("sv-r-hide-home"));
  assert.equal(watching(), false, "gave up rather than retrying forever");
});

// --- 4. where it runs ---------------------------------------------------------

function redditEntry(manifest) {
  return manifest.content_scripts.find((cs) => (cs.js || []).includes("content/reddit-clean.js"));
}

test("both builds inject the script and stylesheet on www.reddit.com only, at document_start", () => {
  for (const manifest of [MANIFEST, MANIFEST_FF]) {
    const cs = redditEntry(manifest);
    assert.ok(cs, "content/reddit-clean.js is not in the manifest");
    assert.deepEqual(cs.matches, ["*://www.reddit.com/*"], "must not count as an every-page script");
    assert.deepEqual(cs.css, ["content/reddit-clean.css"]);
    assert.equal(cs.run_at, "document_start");
    assert.ok(!cs.all_frames, "the page is the top frame");
    for (const f of [...cs.js, ...cs.css]) assert.ok(fs.existsSync(new URL(`../${f}`, import.meta.url)), `${f} is missing`);
  }
});

test("both builds require the files", () => {
  for (const script of ["../build-chrome.ps1", "../build-firefox.ps1"]) {
    const ps = read(script);
    for (const f of ["content\\reddit-clean.js", "content\\reddit-clean.css"]) {
      assert.ok(ps.includes(`"${f}"`), `${script} does not require ${f}`);
    }
  }
});
