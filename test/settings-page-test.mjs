// test/settings-page-test.mjs
// Sieve — what the Settings page does with a switch, a list and a lock:
// options/options.js, run against a stand-in page (stand-in-page.mjs).
//
//   node --test test/
//
// Three habits of this page were wrong in more than one place, and each is
// pinned here once for every control that had it:
//
//   - it wrote back the copy of a setting it read when it opened, so a second
//     tab, the popup or the block page could be undone by an unrelated click;
//   - it showed a switch as it was at that same moment, for as long as the page
//     stayed open;
//   - it named a change to the lock without saying what it was FOR, so one
//     finished cool-off for "allow a site" allowed any site.

import test from "node:test";
import assert from "node:assert/strict";
import { makePage, read, settle, until } from "./stand-in-page.mjs";

const OPTIONS = read("options/options.js");
const PATTERNS = read("common/keyword-pattern.js");

function open(stored = {}, globals = {}) {
  const page = makePage(stored, globals);
  page.run(PATTERNS);
  page.run(OPTIONS);
  // Runs one of the page's setup functions with what storage holds, defaults in.
  page.setup = async (name) => {
    page.context.__store = { ...page.run("optionsDefaults()"), ...JSON.parse(JSON.stringify(page.storage)) };
    await page.run(`${name}(__store)`);
    await settle();
  };
  return page;
}

// A list section: its box, its button, its list and its error line.
function listParts(page, prefix) {
  const row = page.el("div", "add-row");
  page.el("div").append(row);
  const input = page.el("input", "", `${prefix}-input`);
  const add = page.el("button", "", `${prefix}-add`);
  row.append(input, add);
  const list = page.el("ul", "", `${prefix}-list`);
  const error = page.el("p", "error", `${prefix}-error`);
  return {
    input,
    list,
    error,
    rows: () => list.querySelectorAll("span").map((s) => s.textContent),
    add: async (text) => {
      input.value = text;
      await add.click();
    },
    paste: async (lines) => {
      const panel = row.parentNode.querySelector("details");
      panel.querySelector("textarea").value = lines.join("\n");
      await panel.querySelectorAll("button").find((b) => b.textContent === "Add all").click();
      return panel.querySelector(".bulk-status");
    },
    remove: async (item) => {
      const button = list.querySelectorAll(".remove").find((b) => b.dataset.item === item);
      await list.fire("click", { target: button });
    },
  };
}

const names = (page) => page.asked.map((a) => a.name);

// --- typing a site --------------------------------------------------------

test("a site is understood however it was copied", () => {
  const page = open();
  const site = (typed) => page.run(`((d) => isValidDomain(d) ? d : null)(normalizeDomain(${JSON.stringify(typed)}))`);
  for (const typed of [
    "example.com",
    " HTTPS://www.Example.com/a?b=c#d ",
    "example.com.",
    "*.example.com",
    ".example.com",
    "user@example.com",
    "https://user:pass@example.com:8080/x",
    "example.com#top",
    "//example.com/x",
    "ftp://example.com",
  ]) {
    assert.equal(site(typed), "example.com", typed);
  }
  assert.equal(site("münchen.de"), "xn--mnchen-3ya.de");
  assert.equal(site("https://www.Bücher.example/über"), "xn--bcher-kva.example");
  assert.equal(site("127.0.0.1"), "127.0.0.1");
  assert.equal(site("example.com/me@home"), "example.com", "an @ after the site is not a sign-in");
  for (const typed of ["", "example", "1.5", "-a.com", "a-.com", "a..com", "*.com", "two words.com", "http://"]) {
    assert.equal(site(typed), null, typed);
  }
});

test("a blocked-site entry gets the same tidying, and patterns are left alone", () => {
  const page = open();
  const entry = (typed) => page.run(`normalizeBlockEntry(${JSON.stringify(typed)})`);
  assert.equal(entry("https://user@example.com/#top"), "example.com");
  assert.equal(entry("example.com/adult/*#part"), "example.com/adult/*");
  assert.equal(entry("münchen.de"), "xn--mnchen-3ya.de");
  assert.equal(entry("example.com."), "example.com");
  assert.equal(entry("example.com/@someone"), "example.com/@someone", "an @ in a path is part of it");
  assert.equal(entry("/ex@mple\\.com#x/i"), "/ex@mple\\.com#x/i");
  assert.equal(entry("# a note, with me@home in it"), "# a note, with me@home in it");
  assert.equal(entry("title/a#b@c/"), "title/a#b@c/");
  assert.notEqual(entry("me@com"), ".com", "a slip must not become every .com there is");
});

// --- the lists and the lock -------------------------------------------------

test("allowing a site asks in the block page's own words, for that site only", async () => {
  const page = open({ allowlist: ["old.example"] });
  const list = listParts(page, "allow");
  await page.setup("setupAllowlist");

  await list.add("https://www.shop.example/x");
  assert.deepEqual(page.asked, [{ name: "Allow shop.example and stop blocking it", critical: true }]);
  assert.deepEqual(page.storage.allowlist, ["old.example", "shop.example"]);
  // The block page's name for it, read from its source: the two share a request.
  assert.match(read("pages/blocked.js"), /`Allow \$\{\w+\} and stop blocking it`/);

  page.asked.length = 0;
  await list.add("old.example");
  assert.deepEqual(page.asked, [], "one that is already allowed changes nothing, so nothing is asked");

  page.answer = false;
  await list.add("other.example");
  assert.ok(!page.storage.allowlist.includes("other.example"), "refused, so not added");
});

test("a pasted list is asked for once, naming every new site in it", async () => {
  const page = open({ allowlist: ["b.example"] });
  const nameOf = (sites) => page.run(`allowAction(${JSON.stringify(sites)})`);
  assert.equal(nameOf(["c.example", "a.example"]), "Allow a.example and c.example and stop blocking them");
  assert.equal(nameOf(["a.example", "c.example"]), nameOf(["c.example", "a.example"]), "the same sites are the same request");
  assert.equal(nameOf(["c.example", "a.example", "b.example"]), "Allow a.example, b.example and c.example and stop blocking them");

  // Too many to show: still a different name for a different list.
  const many = Array.from({ length: 40 }, (_, i) => `site${String(i).padStart(2, "0")}.example`);
  const name = nameOf(many);
  assert.match(name, /^Allow site00\.example, .*site09\.example and 30 more \(list [0-9a-f]+\) and stop blocking them$/);
  assert.notEqual(name, nameOf([...many.slice(0, 39), "evil.example"]), "one site swapped at the end is another request");

  const list = listParts(page, "allow");
  await page.setup("setupAllowlist");
  const status = await list.paste(["b.example", "https://www.c.example/", "a.example", "a.example", "not a site"]);
  assert.deepEqual(page.asked, [{ name: "Allow a.example and c.example and stop blocking them", critical: true }]);
  assert.deepEqual(page.storage.allowlist, ["a.example", "b.example", "c.example"]);
  assert.equal(status.getAttribute("role"), "status", "what came of it is read out");
});

test("un-blocking a site names it, and removing a word asks too", async () => {
  const page = open({ customBlocks: ["a.example", "b.example"], customWords: ["darn", "heck"], toxicCustomWords: ["loser"] });
  const blocks = listParts(page, "block");
  const words = listParts(page, "word");
  const toxic = listParts(page, "toxic-word");
  page.switch("family-safe");
  page.switch("toxic-model-toggle");
  page.el("p", "", "toxic-model-status");
  await page.setup("setupBlockedSites");
  await page.setup("setupBadLanguage");
  await page.setup("setupToxicHider");

  await blocks.remove("a.example");
  await words.remove("darn");
  await toxic.remove("loser");
  assert.deepEqual(page.asked, [
    { name: "Remove a.example from your Blocked list", critical: true },
    { name: "Stop masking “darn”", critical: false },
    { name: "Stop hiding comments with “loser”", critical: false },
  ]);
  assert.deepEqual([page.storage.customBlocks, page.storage.customWords, page.storage.toxicCustomWords], [["b.example"], ["heck"], []]);

  page.asked.length = 0;
  await words.add("blast");
  await blocks.add("c.example");
  assert.deepEqual(page.asked, [], "adding makes it stricter, which is free");

  page.answer = false;
  await words.remove("heck");
  assert.ok(page.storage.customWords.includes("heck"), "refused, so it stays");
});

test("a list follows storage, and the keyboard is not dropped", async () => {
  const page = open({ customBlocks: ["a.example", "b.example", "c.example"] });
  const blocks = listParts(page, "block");
  await page.setup("setupBlockedSites");
  assert.deepEqual(
    blocks.list.querySelectorAll(".remove").map((b) => b.getAttribute("aria-label")),
    ["Remove a.example", "Remove b.example", "Remove c.example"],
    "a cross read out on its own says nothing"
  );

  await blocks.remove("b.example");
  assert.equal(page.focused.dataset.item, "c.example", "on to the one that took its place");
  await blocks.remove("c.example");
  assert.equal(page.focused.dataset.item, "a.example");
  await blocks.remove("a.example");
  assert.equal(page.focused, blocks.input, "an empty list hands it to the box");

  await page.write({ customBlocks: ["z.example"] }); // another tab
  await settle();
  assert.deepEqual(blocks.rows(), ["z.example"]);
});

test("two sites added one right after the other are both kept", async () => {
  const page = open({ customBlocks: ["a.example"] });
  const blocks = listParts(page, "block");
  await page.setup("setupBlockedSites");
  const first = blocks.add("b.example"); // still being saved when the next one is typed
  assert.equal(blocks.input.value, "", "the box is free at once");
  await Promise.all([first, blocks.add("c.example"), blocks.remove("a.example")]);
  await settle();
  assert.deepEqual(page.storage.customBlocks, ["b.example", "c.example"]);
  assert.deepEqual(blocks.rows(), ["b.example", "c.example"]);
});

test("a site that is refused, or cannot be saved, is back in the box", async () => {
  const page = open({ customBlocks: [] });
  const blocks = listParts(page, "block");
  await page.setup("setupBlockedSites");
  await blocks.add("not a site");
  assert.equal(blocks.input.value, "not a site");
  assert.ok(blocks.error.textContent);

  page.failWrites = true;
  await blocks.add("b.example");
  assert.equal(blocks.input.value, "b.example");
  assert.match(blocks.error.textContent, /nothing changed/);
  page.failWrites = false;
  await blocks.add("b.example");
  assert.deepEqual([blocks.input.value, blocks.error.textContent], ["", ""]);
  assert.deepEqual(page.storage.customBlocks, ["b.example"]);
});

// --- weaker, stronger -------------------------------------------------------

test("a softer level is asked for by name; a stricter one is free", async () => {
  for (const [setup, key, from, softer, stricter, name] of [
    ["setupTellsStrictness", "tellsStrictness", "balanced", "gentle", "firm", "Set the Dark Pattern Blocker to Gentle"],
    ["setupToxicHider", "toxicSensitivity", "moderate", "light", "strict", "Set toxic comment hiding to Light"],
  ]) {
    const page = open({ [key]: from });
    const radios = page.radios(key, [softer, from, stricter]);
    listParts(page, "toxic-word");
    page.switch("toxic-model-toggle");
    page.el("p", "", "toxic-model-status");
    await page.setup(setup);

    page.answer = false;
    await page.pick(key, softer);
    assert.deepEqual(names(page), [name]);
    assert.equal(page.storage[key], from);
    assert.equal(radios[from].checked, true, "refused, so it goes back");

    page.asked.length = 0;
    await page.pick(key, stricter);
    assert.deepEqual(names(page), []);
    assert.equal(page.storage[key], stricter);

    page.answer = true;
    await page.pick(key, softer);
    assert.equal(page.storage[key], softer);
  }
});

// --- switches ----------------------------------------------------------------

test("a switch follows its key, whoever changed it", async () => {
  const page = open({ urlShortenerResolverEnabled: true });
  const simple = page.switch("url-shortener-resolver-toggle");
  page.run(`setupCheckbox("url-shortener-resolver-toggle", "urlShortenerResolverEnabled", true, "Turn off")`);
  await page.write({ urlShortenerResolverEnabled: false });
  await settle();
  assert.equal(simple.checked, false);
  await page.remove("urlShortenerResolverEnabled");
  await settle();
  assert.equal(simple.checked, true, "removed means back to its default");

  const dark = page.switch("dark-patterns-toggle");
  const timers = page.switch("dark-pattern-timers-toggle");
  await page.setup("setupDarkPatterns");
  await page.write({ darkPatternsEnabled: false, darkPatternTimersEnabled: false });
  await settle();
  assert.deepEqual([dark.checked, timers.checked, timers.disabled], [false, false, true]);

  const ads = page.switch("adblock-master-toggle");
  page.switch("float-video-toggle");
  await page.setup("setupAdTrackerBlocker");
  await page.write({ ssYouTubeAdsEnabled: true });
  await settle();
  assert.equal(ads.checked, true, "one of its five is on");
  await page.write({ ssYouTubeAdsEnabled: false });
  await settle();
  assert.equal(ads.checked, false);

  const youtube = page.switch("toxic-site-youtube");
  await page.setup("setupToxicSites");
  await page.write({ toxicSiteToggles: { youtube: false } });
  await settle();
  assert.equal(youtube.checked, false);
  assert.deepEqual(names(page), [], "following is not a change, so nothing is asked");
});

test("a module the service worker could not switch goes back, and says so", async () => {
  for (const reply of [() => ({ ok: false, error: "quota" }), () => undefined, () => { throw new Error("gone"); }]) {
    const page = open({ gamblingEnabled: false });
    const toggle = page.switch("gambling-toggle");
    page.context.__on = page.run("MODULE_MASTERS").find((m) => m.key === "gamblingEnabled").id;
    page.byId[page.context.__on] = toggle;
    await page.setup("setupModuleMasters");

    // It saves the setting, and then the rules fail.
    page.reply = async (message) => {
      await page.write({ [message.key]: message.enabled });
      return reply();
    };
    await toggle.set(true);
    assert.equal(toggle.checked, false, "the switch");
    assert.equal(page.storage.gamblingEnabled, false, "and what is saved");
    const note = toggle.closest(".switch-row").querySelector(".error");
    assert.equal(note.getAttribute("role"), "alert");
    assert.match(note.textContent, /nothing changed/);

    page.reply = null;
    await toggle.set(true);
    assert.equal(page.storage.gamblingEnabled, true);
    assert.equal(note.textContent, "", "gone once it works");
  }
});

test("a setting that cannot be saved goes back, and says so", async () => {
  const page = open({ fpTradingEnabled: true });
  const toggle = page.switch("fp-trading-toggle");
  page.run(`setupCheckbox("fp-trading-toggle", "fpTradingEnabled", true, "Turn off Trading-site blocking")`);
  page.failWrites = true;
  await toggle.set(false);
  assert.equal(toggle.checked, true);
  assert.match(toggle.closest(".switch-row").querySelector(".error").textContent, /nothing changed/);
});

// --- one entry of a shared key -------------------------------------------------

test("Site cleanup changes one switch of one site, over what is stored now", async () => {
  const page = open({ siteCleanup: { youtube: { enabled: true, hideShorts: true }, google: { enabled: false } } });
  for (const id of ["youtube", "google", "reddit"]) page.el("div", "", `sc-${id}-body`);
  await page.setup("setupSiteCleanup");
  const inputs = (id) => page.byId[`sc-${id}-body`].querySelectorAll("input");
  const [youtube, firstSub] = inputs("youtube");
  const [google] = inputs("google");
  const key = page.run(`SITE_CLEANUP_SITES.find((s) => s.id === "youtube").groups[0].items[0].key`);

  // Another tab turns Google on; this one was opened before that.
  await page.write({ siteCleanup: { ...page.storage.siteCleanup, google: { enabled: true, hideAi: true } } });
  await settle();
  assert.equal(google.checked, true, "shown here too");

  // Even with the news still on its way, the write starts from what is stored.
  const before = firstSub.checked;
  await firstSub.set(!before);
  assert.deepEqual(page.storage.siteCleanup.google, { enabled: true, hideAi: true });
  assert.equal(page.storage.siteCleanup.youtube[key], !before);
  assert.equal(page.storage.siteCleanup.youtube.enabled, true);

  await youtube.set(false);
  assert.equal(firstSub.disabled, true, "the ones under it wait for it");
  assert.deepEqual(page.storage.siteCleanup.google, { enabled: true, hideAi: true });
});

async function openDoomscroll(stored) {
  const page = open(stored, {});
  page.run(read("common/doomscroll-sites.js"));
  page.context.SieveDoomscrollSites.loadBuiltin = async () => [
    { id: "youtube", name: "YouTube", domains: ["youtube.com"] },
    { id: "reddit", name: "Reddit", domains: ["reddit.com"] },
  ];
  page.el("div", "", "ds-sites");
  page.el("input", "", "ds-custom-input");
  page.el("button", "", "ds-custom-add");
  page.el("p", "error", "ds-custom-error");
  await page.setup("setupDoomscroll");
  page.row = (n) => {
    const row = page.byId["ds-sites"].querySelectorAll(".ds-site")[n];
    const [toggle, limit] = row.querySelectorAll("input");
    return { toggle, limit, remove: row.querySelector(".ds-site-remove") };
  };
  return page;
}

test("a Doomscroll limit is written over what is stored now, and follows it", async () => {
  const page = await openDoomscroll({ doomscrollSites: { youtube: { enabled: true, timeLimitMinutes: 30 } } });
  // Straight into storage, with no news of it: the write must not trust the page.
  page.storage.doomscrollSites.reddit = { enabled: true, timeLimitMinutes: 5 };
  await page.row(0).limit.set("20");
  assert.deepEqual(page.storage.doomscrollSites, {
    youtube: { enabled: true, timeLimitMinutes: 20 },
    reddit: { enabled: true, timeLimitMinutes: 5 },
  });
  assert.equal(page.row(1).toggle.checked, true);
  assert.equal(page.row(1).limit.value, "5");

  const { limit } = page.row(0);
  limit.value = "2"; // half typed
  await page.write({ doomscrollSites: { ...page.storage.doomscrollSites, youtube: { enabled: false, timeLimitMinutes: 10 } } });
  await settle();
  assert.equal(page.row(0).toggle.checked, false);
  assert.equal(limit.value, "2", "a number being typed is left alone");
});

test("each Doomscroll change is asked for by site and by how much", async () => {
  const page = await openDoomscroll({
    doomscrollSites: { youtube: { enabled: true, timeLimitMinutes: 30 } },
    doomscrollCustomSites: ["feed.example"],
    doomscrollBreaks: { "custom:feed.example": { kind: "snooze", until: 9e12 }, youtube: { kind: "snooze", until: 9e12 } },
  });
  await page.row(0).limit.set("45");
  await page.row(0).limit.set("0");
  await page.row(1).toggle.set(true);
  await page.row(1).toggle.set(false);
  await page.row(2).remove.click();
  assert.deepEqual(page.asked, [
    { name: "Raise the Doomscroll limit on YouTube to 45 minutes a day", critical: false },
    { name: "Turn off Doomscroll limits on YouTube", critical: true },
    { name: "Turn off Doomscroll limits on Reddit", critical: true },
    { name: "Stop tracking feed.example", critical: true },
  ]);
  assert.deepEqual(page.storage.doomscrollCustomSites, []);
  assert.deepEqual(Object.keys(page.storage.doomscrollBreaks), ["youtube"], "nothing of it is left behind");

  page.asked.length = 0;
  await page.row(1).limit.set("10");
  assert.deepEqual(page.asked, [], "a lower limit is free");
});

// --- the PIN --------------------------------------------------------------------

async function openGuardian(stored) {
  const page = open(stored);
  const lock = page.context.SieveGuardian;
  delete page.context.SieveGuardian;
  page.run(read("common/guardian.js"));
  const G = page.context.SieveGuardian;
  G.requireAccessCode = async (name, opts) => {
    page.asked.push({ name: `code: ${name}`, critical: !!(opts && opts.critical) });
    return page.codeAnswer !== false;
  };
  G.requireCooloff = async (name) => {
    page.asked.push({ name: `wait: ${name}` });
    return true;
  };
  G.confirmUnlock = lock.confirmUnlock;
  for (const id of ["status", "setup", "manage", "new", "confirm", "enable", "setup-error", "current", "change", "change-confirm", "update", "disable", "manage-error"]) {
    page.el("div", "", `guardian-${id}`);
  }
  page.G = G;
  page.part = (id) => page.byId[`guardian-${id}`];
  await page.setup("setupGuardian");
  return page;
}

test("a page that still offers Set a PIN cannot replace one set elsewhere", async () => {
  const page = await openGuardian({});
  assert.equal(page.part("setup").hidden, false);

  assert.equal(await page.G.setPin("my own words"), true); // another tab
  await settle();
  assert.equal(page.part("setup").hidden, true, "the form follows");
  assert.equal(page.part("manage").hidden, false);

  // And if it had not: pressing the button must not overwrite the PIN.
  page.part("new").value = page.part("confirm").value = "intruder";
  page.part("enable").click();
  await until(() => page.part("manage-error").textContent, "an answer");
  assert.equal(await page.G.verify("my own words"), true);
  assert.match(page.part("manage-error").textContent, /already set/);
});

test("changing the PIN takes the current one", async () => {
  const page = await openGuardian({});
  await page.G.setPin("first words");
  await settle();
  const change = async (current, next) => {
    page.part("current").value = current;
    page.part("change").value = page.part("change-confirm").value = next;
    page.part("manage-error").textContent = "";
    page.part("update").click();
    // It says what is wrong, or it empties the form.
    await until(() => page.part("manage-error").textContent || !page.part("current").value, "an answer");
  };
  await change("wrong", "second words");
  assert.match(page.part("manage-error").textContent, /Incorrect PIN/);
  assert.equal(await page.G.verify("first words"), true);
  await change("first words", "    ");
  assert.match(page.part("manage-error").textContent, /at least 4/, "four spaces are kept as nothing at all");
  await change("first words", "second words");
  assert.equal(await page.G.verify("second words"), true);
});

test("removing the PIN takes the PIN, then the access code, then the wait", async () => {
  const page = await openGuardian({});
  await page.G.setPin("first words");
  await settle();
  const press = async (pin) => {
    page.part("current").value = pin;
    page.part("manage-error").textContent = "";
    page.part("disable").click();
    await until(
      () => page.part("manage-error").textContent || !page.part("current").value || (page.codeAnswer === false && page.asked.length),
      "an answer"
    );
  };
  await press("wrong");
  assert.deepEqual(page.asked, []);
  page.codeAnswer = false;
  await press("first words");
  assert.deepEqual(page.asked, [{ name: "code: Remove your PIN", critical: true }]);
  assert.equal(await page.G.isEnabled(), true);
  page.codeAnswer = true;
  page.asked.length = 0;
  await press("first words");
  assert.deepEqual(names(page), ["code: Remove your PIN", "wait: Remove your PIN"]);
  assert.equal(await page.G.isEnabled(), false);
});

// --- Firefox ----------------------------------------------------------------------

test("in Firefox smart detection is off, disabled and says why", async () => {
  const cleared = [];
  const page = open(
    { toxicModelEnabled: true, toxicModelReady: true },
    {
      location: { protocol: "moz-extension:", hash: "", search: "" },
      caches: {},
      SieveModelCache: { clear: async () => cleared.push(true), isReady: async () => true, download: async () => assert.fail("downloaded") },
    }
  );
  const toggle = page.switch("toxic-model-toggle");
  const status = page.el("p", "", "toxic-model-status");
  const remove = page.el("button", "", "toxic-model-remove");
  await page.setup("setupToxicModel");
  assert.deepEqual([toggle.checked, toggle.disabled], [false, true]);
  assert.match(status.textContent, /Not available in Firefox\. The word list still works\./);
  assert.equal(page.storage.toxicModelEnabled, false);
  assert.equal(remove.hidden, false, "a model fetched before can still be deleted");
  await remove.click();
  assert.equal(cleared.length, 1);
  assert.equal(page.storage.toxicModelReady, false);
});

// --- the page as a whole -----------------------------------------------------------

test("one part that fails does not leave the locks unwired", async () => {
  const page = open();
  const ran = [];
  page.context.__ran = ran;
  const parts = [...OPTIONS.matchAll(/^  (?:await )?part\((setup\w+)/gm)].map((m) => m[1]);
  assert.ok(parts.length > 25, "every part of the page goes through part()");
  assert.equal(
    [...OPTIONS.slice(OPTIONS.indexOf("async function applyStoredSettings"), OPTIONS.indexOf("function setupNav()")).matchAll(/^  (?:await )?setup\w+\(/gm)].length,
    0,
    "and none is called bare"
  );
  for (const name of new Set(parts)) page.run(`${name} = Object.defineProperty(() => { __ran.push("${name}"); }, "name", { value: "${name}" })`);
  page.run(`setupModuleMasters = () => { throw new Error("corrupt"); }`);
  page.run(`setupDashboard = async () => { throw new Error("corrupt"); }`);
  await page.run("applyStoredSettings({})");
  for (const name of ["setupGuardian", "setupCooloff", "setupSeal", "setupDoomscroll", "setupAnnouncement"]) {
    assert.ok(ran.includes(name), name);
  }
});

test("each wait, code and list asks under its own name, decisive ones with the code", () => {
  assert.match(OPTIONS, /`Shorten the cool-off to a \$\{CO\.delayLabel\(next\)\} wait`/);
  assert.match(OPTIONS, /`Shorten the access code to \$\{next\} characters`, \{ critical: true \}/);
  assert.match(OPTIONS, /`Unsubscribe from \$\{sub\.name\}`, \{ critical: true \}/);
  assert.match(OPTIONS, /"Remove smart toxic detection", \{ critical: true \}/);
});

test("Skip to settings moves the keyboard and not the page", () => {
  const nav = OPTIONS.slice(OPTIONS.indexOf("function setupNav()"));
  const handler = nav.slice(nav.indexOf(`closest('a[href^="#"]')`), nav.indexOf('linkFrom = a.closest'));
  assert.match(handler, /a\.hash === "#main"[\s\S]*preventDefault\(\);\s*main\.focus\(\);\s*return;/);
});

test("what is asleep stays readable: a quieter ink, not half of one", () => {
  const css = read("options/options.css");
  const asleep = /\.has-master:has\(\.is-master input:not\(:checked\)\) \.group-body > \.field:not\(:first-child\),\s*\.sc-group\.is-off,\s*#popup-beneath-field\.is-asleep \.beneath-checks \{([^}]*)\}/.exec(css);
  assert.ok(asleep, "one rule for all three");
  assert.doesNotMatch(asleep[1], /opacity/);
  assert.match(asleep[1], /--ink-2: var\(--ink-3\);/);
  assert.match(asleep[1], /--on: var\(--ink-3\);/, "a switch in there is not running, so it is not green");
});
