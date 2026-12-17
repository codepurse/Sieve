// test/finder-test.mjs
// Sieve — tests for "Find a setting": options/finder.js, the #finder dialog in
// options.html, and the way in from the toolbar popup.
//
//   node --test test/
//
// The ranking runs against the settings as they are in options.html (and the
// Site cleanup rows options.js builds), so these fail if a label changes in a
// way that stops people finding it. What the dialog does on a real page —
// focus, scrolling, Esc, the lock's dialog on top — needs a real browser.

import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import fs from "node:fs";

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

const HTML = read("options/options.html");
const OPTIONS = read("options/options.js");
const FINDER = read("options/finder.js");

const ctx = {};
vm.createContext(ctx);
vm.runInContext(`${FINDER}\nglobalThis.out = SieveFinder;`, ctx);
const F = ctx.out;

// ---- The settings, read out of the markup -----------------------------------

const plain = (html) =>
  html
    .replace(/<span class="badge[\s\S]*?<\/span>/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&[a-z]+;|&#\d+;/g, " ")
    .replace(/\s+/g, " ")
    .trim();

function settings() {
  const items = [];
  let section = "";
  let group = "";
  let find = ""; // the data-find of the element most recently opened
  const token =
    /<(?:section|div) class="(section|group(?: [^"]*)?|switch-row[^"]*|field(?: [^"]*)?)"([^>]*)>|data-target="(section-[a-z-]+)"[^>]*>[\s\S]*?<span class="nav-name">([\s\S]*?)<\/span>(?:Supporter<\/span>)?|<h2 class="group-title">([\s\S]*?)<\/h2>|<p class="group-desc">([\s\S]*?)<\/p>|<span class="label">([\s\S]*?)<\/span>|<span class="description">([\s\S]*?)<\/span>|<h3 class="field-title[^>]*>([\s\S]*?)<\/h3>/g;
  const names = {};
  for (let m; (m = token.exec(HTML)); ) {
    const [, kind, attrs, target, navName, groupTitle, groupDesc, label, desc, fieldTitle] = m;
    if (target) {
      names[target] = target === "section-pro" ? "Sieve Supporter" : plain(navName);
    } else if (kind) {
      find = (attrs.match(/data-find="([^"]*)"/) || [])[1] || "";
      if (kind === "section") {
        section = names[(attrs.match(/id="([^"]*)"/) || [])[1]];
        items.push({ label: section, where: "", desc: "", find, kind: 0 });
      }
    } else if (groupTitle) {
      group = plain(groupTitle);
      items.push({ label: group, where: section, desc: "", find, kind: 1 });
    } else if (groupDesc) {
      items[items.length - 1].desc = plain(groupDesc);
    } else if (label) {
      items.push({ label: plain(label), where: `${section} · ${group}`, desc: "", find, kind: 2 });
    } else if (desc) {
      items[items.length - 1].desc = plain(desc);
    } else if (fieldTitle) {
      items.push({ label: plain(fieldTitle), where: `${section} · ${group}`, desc: "", find, kind: 2 });
    }
  }

  const c = {};
  vm.createContext(c);
  const start = OPTIONS.indexOf("const SITE_CLEANUP_SITES");
  vm.runInContext(`${OPTIONS.slice(start, OPTIONS.indexOf("\n];", start) + 3)}\nglobalThis.sites = SITE_CLEANUP_SITES;`, c);
  for (const site of c.sites) {
    for (const g of site.groups) {
      for (const i of g.items) {
        items.push({ label: i.label, where: `Site cleanup · ${site.name}`, desc: i.desc, find: `${i.find || ""} ${g.title}`, kind: 2 });
      }
    }
  }
  return items;
}

const ITEMS = settings();
const find = (query) => F.rank(ITEMS, query);
const labels = (query) => Array.from(find(query).results, (r) => r.label);

test("the markup gives up its settings", () => {
  assert.ok(ITEMS.length > 110, `only ${ITEMS.length} settings were read out of the page`);
  assert.equal(ITEMS.filter((i) => i.kind === 0).length, 12);
  assert.ok(ITEMS.every((i) => i.label), "every one has a name");
});

// ---- Finding things ------------------------------------------------------------

test("what people type finds what they mean, first", () => {
  for (const [query, label] of [
    ["gambling", "Gambling"],
    ["block ads", "Block ads"],
    ["shorts", "Hide Shorts"],
    ["cool", "Cool-off"],
    ["allowlist", "Allowlist"],
    ["pin", "Set a PIN"],
    ["theme", "Theme"],
    ["streaks", "Streaks"],
    ["lock", "Lock"],
    // by a name the page doesn't use
    ["whitelist", "Allowlist"],
    ["blacklist", "Blocked sites"],
    ["adblock", "Block ads"],
    ["casino", "Block gambling & betting sites"],
    ["stocks", "Block trading & exchange sites"],
    ["uninstall", "Extension Guard"],
    ["grayscale", "Black & white"],
    ["snow", "Christmas"],
    // by what its description says
    ["tinder", "Block dating sites"],
    ["chatgpt", "Block AI chatbots & assistants"],
    ["twitch", "Block game streaming, cloud gaming & esports"],
    ["polymarket", "Block prediction markets"],
  ]) {
    assert.equal(labels(query)[0], label, `“${query}” led with ${JSON.stringify(labels(query).slice(0, 4))}`);
  }
});

test("dark mode and passwords lead to the right place", () => {
  assert.ok(labels("dark mode").slice(0, 2).includes("Theme"), JSON.stringify(labels("dark mode")));
  assert.equal(labels("password")[0], "Guardian Lock");
  assert.ok(labels("time limit").slice(0, 2).includes("Doomscroll Stopper"), JSON.stringify(labels("time limit")));
});

test("a site's name narrows it to that site", () => {
  // Beside it, the Toxic Comment Hider’s own YouTube switch.
  const hit = find("youtube comments").results.slice(0, 2).find((r) => r.label === "Hide comments");
  assert.match(hit.where, /YouTube/);
  assert.equal(find("youtube shorts").results[0].label, "Hide Shorts");
  assert.equal(find("reddit ai").results[0].label, "Hide Reddit Answers");
});

test("a whole sentence works: the words around the subject don't rule it out", () => {
  assert.ok(labels("how do I turn off ads").slice(0, 2).includes("Block ads"), JSON.stringify(labels("how do I turn off ads")));
  assert.equal(labels("where is the allowlist")[0], "Allowlist");
  assert.ok(labels("turn off").length > 0, "and when they are all there is, they are the search");
});

test("every word has to match something", () => {
  assert.deepEqual(labels("gambling zebra"), []);
  assert.deepEqual(labels(""), []);
  assert.deepEqual(labels("   ?! "), []);
});

test("one word on the page, two as typed", () => {
  assert.ok(labels("white list").includes("Allowlist"));
  assert.ok(labels("you tube").some((l) => l === "YouTube"));
});

test("a plural finds the one thing", () => {
  assert.ok(labels("cookies").includes("Cookie banner fixer"), JSON.stringify(labels("cookies")));
  assert.ok(labels("popups").includes("Popup & Click Hijack Blocker"));
});

test("a slip of the fingers is forgiven, and said so", () => {
  for (const [query, label] of [
    ["gamblign", "Gambling"],
    ["christams", "Christmas"],
    ["doomscrol stoper", "Doomscroll Stopper"],
    ["allowlsit", "Allowlist"],
  ]) {
    const { results, fuzzy } = find(query);
    assert.equal(fuzzy, true, query);
    assert.ok(results.slice(0, 3).some((r) => r.label === label), `“${query}”: ${JSON.stringify(results.map((r) => r.label))}`);
  }
  assert.equal(find("gambling").fuzzy, false, "never when it matched as typed");
  assert.deepEqual(labels("qqqq"), []);
  assert.equal(find("qqqq").fuzzy, false, "nothing found is not “closest”");
});

test("the description is shown only when that is where the match is", () => {
  assert.equal(find("tinder").results[0].fromDesc, true);
  assert.equal(find("dating").results.find((r) => r.label === "Block dating sites").fromDesc, false);
  assert.equal(find("whitelist").results[0].fromDesc, false);
});

test("never more than fits", () => {
  assert.ok(labels("block").length <= 10);
  assert.ok(labels("a").length <= 10);
});

// ---- Marking ----------------------------------------------------------------------

const marked = (text, query) => {
  let out = "";
  let from = 0;
  for (const [a, b] of F.marks(text, query)) {
    out += `${text.slice(from, a)}[${text.slice(a, b)}]`;
    from = b;
  }
  return out + text.slice(from);
};

test("the typed words are marked where they start a word", () => {
  assert.equal(marked("Block dating sites", "dat"), "Block [dat]ing sites");
  assert.equal(marked("Hide home feed", "feed home"), "Hide [home] [feed]");
  assert.equal(marked("Allowlist", "list"), "Allow[list]", "inside one only when that is all there is");
  assert.equal(marked("Ads on YouTube", "o"), "Ads [o]n YouTube", "and never a lone letter inside one");
  assert.equal(marked("Gambling", "gam gambl"), "[Gambl]ing", "overlapping marks are one mark");
  assert.equal(marked("Gambling", "gamblign"), "Gambling");
  assert.equal(marked("Cookie banner fixer", "cookies"), "[Cookie] banner fixer");
});

test("a long description is cut to the part that matched", () => {
  const text = "Mainstream and hookup dating sites — Tinder, Bumble, Match, Grindr and similar";
  const cut = F.excerpt(text, "bumble");
  assert.match(cut, /^…\S/);
  assert.ok(cut.indexOf("Bumble") < 32, cut);
  assert.equal(F.excerpt(text, "mainstream"), text, "already at the front");
  assert.equal(F.excerpt(text, "casino"), text, "nothing to cut to");
});

// ---- The keys -----------------------------------------------------------------------

test("Ctrl K on Windows and Linux, ⌘K on a Mac, and nothing near them", () => {
  const key = (over) => ({ key: "k", code: "KeyK", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...over });
  assert.equal(F.isShortcut(key({ ctrlKey: true }), false), true);
  assert.equal(F.isShortcut(key({ metaKey: true }), true), true);
  assert.equal(F.isShortcut(key({ ctrlKey: true, key: "K" }), false), true, "with Caps Lock");
  assert.equal(F.isShortcut(key({ ctrlKey: true, key: "л" }), false), true, "on a Russian keyboard");
  assert.equal(F.isShortcut(key({ ctrlKey: true }), true), false, "a Mac's Ctrl K cuts to the end of the line");
  assert.equal(F.isShortcut(key({ metaKey: true }), false), false);
  assert.equal(F.isShortcut(key({ ctrlKey: true, shiftKey: true }), false), false, "Firefox's console");
  assert.equal(F.isShortcut(key({}), false), false);
  assert.equal(F.isShortcut(key({ ctrlKey: true, key: "t" }), false), false, "another letter on that key (Dvorak)");
});

test("/ is a slash where you are typing, and opens the finder everywhere else", () => {
  const on = (tagName, type) => F.isTyping({ tagName, type, isContentEditable: false });
  assert.equal(on("INPUT", "text"), true);
  assert.equal(on("INPUT", "password"), true);
  assert.equal(on("INPUT", "number"), true);
  assert.equal(on("TEXTAREA"), true);
  assert.equal(on("INPUT", "checkbox"), false, "the switch the finder just took you to");
  assert.equal(on("INPUT", "radio"), false);
  assert.equal(on("BUTTON", "submit"), false);
  assert.equal(F.isTyping(null), false);
});

// ---- How it is wired ------------------------------------------------------------------

test("the page has the opener, the dialog, and the script before options.js", () => {
  assert.match(HTML, /<button class="finder-open" id="finder-open" type="button" aria-haspopup="dialog"/);
  assert.match(HTML, /<dialog class="finder" id="finder" aria-label="Find a setting">/);
  for (const id of ["finder-input", "finder-results", "finder-note", "finder-status", "finder-close", "finder-flip", "finder-key"]) {
    assert.equal(HTML.split(`id="${id}"`).length, 2, `one #${id}`);
  }
  assert.ok(HTML.indexOf("</main>") < HTML.indexOf('<dialog class="finder"'), "outside the settings it searches");
  const at = HTML.indexOf('src="finder.js"');
  assert.ok(at > 0 && at < HTML.indexOf('src="options.js"'));
  assert.match(OPTIONS, /SieveFinder\.setup\(nav\)/);
});

test("finding never changes a setting: it goes there, and the switch asks as it always does", () => {
  assert.doesNotMatch(FINDER, /storage\.|sendMessage|\.checked\s*=[^=]|SieveGuardian/);
  assert.match(FINDER, /nav\.goTo\(r\.el\)/);
});

test("what is typed is never put on the page as markup", () => {
  assert.doesNotMatch(FINDER, /innerHTML|insertAdjacentHTML|outerHTML/);
});

test("the popup opens Settings at the finder, in the tab that is already there", () => {
  const html = read("popup/popup.html");
  const js = read("popup/popup.js");
  assert.equal(F.HASH, "#find");
  assert.match(html, /<button id="find-setting"[^>]*aria-label="Find a setting"/);
  assert.ok(js.includes(`\`\${page}${F.HASH}\``), "the same hash the finder answers to");
  const start = js.indexOf("async function openFinder()");
  const body = js.slice(start, js.indexOf("\n}\n", start));

  const run = async (tabs) => {
    const calls = [];
    const c = {
      window: { close: () => calls.push(["close"]) },
      chrome: {
        runtime: { getURL: (p) => `chrome-extension://sieve/${p}`, openOptionsPage: () => calls.push(["fallback"]) },
        tabs: {
          query: async () => tabs,
          update: async (id, to) => calls.push(["update", id, to.url, to.active]),
          create: async (to) => calls.push(["create", to.url]),
        },
        windows: { update: async (id) => calls.push(["window", id]) },
      },
    };
    vm.createContext(c);
    await vm.runInContext(`(${body}\n})()`, c);
    return calls;
  };

  return (async () => {
    const url = "chrome-extension://sieve/options/options.html#find";
    assert.deepEqual(await run([{ id: 1, url: "https://example.com/options/options.html" }, { id: 2 }]), [["create", url], ["close"]]);
    assert.deepEqual(await run([{ id: 7, windowId: 3, url: "chrome-extension://sieve/options/options.html#section-focus" }]), [
      ["update", 7, url, true],
      ["window", 3],
      ["close"],
    ]);
  })();
});
