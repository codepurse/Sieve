// test/popup-status-test.mjs
// Sieve — the toolbar popup's switches and its "On · 9 filters" stamp:
// popup/popup.js, run against a stand-in page (stand-in-page.mjs).
//
//   node --test test/
//
// The stamp counted the modules and nothing else, so with those off and ads
// still being blocked it said "Every filter is switched off". And a switch the
// service worker could not carry out stayed where it was put.

import test from "node:test";
import assert from "node:assert/strict";
import { makePage, read, settle } from "./stand-in-page.mjs";

const POPUP = read("popup/popup.js");

function open(stored = {}) {
  const page = makePage(stored);
  page.el("div", "", "status");
  page.el("span", "", "status-title");
  page.el("p", "", "status-off");
  page.run(POPUP);
  return page;
}

// Everything off, whatever its default.
function allOff(page) {
  return Object.fromEntries(Object.keys(page.run("STATUS_DEFAULTS")).map((k) => [k, k === "siteCleanup" ? {} : false]));
}

async function stamp(page) {
  await page.run("updateStatusBanner()");
  await settle();
  return page.byId["status-title"].textContent;
}

test("nothing on says so", async () => {
  const page = open();
  page.storage = allOff(page);
  assert.equal(await stamp(page), "Off");
  assert.equal(page.byId["status-off"].hidden, false);
});

test("each thing that can run alone is counted, once", async () => {
  const page = open();
  for (const [what, extra] of [
    ["ads, five keys and one switch", { ssAdNetworkEnabled: true, ssYouTubeAdsEnabled: true, ssAdSlotCollapseEnabled: true }],
    ["floating videos", { ssFloatVideoEnabled: true }],
    ["short links", { urlShortenerResolverEnabled: true }],
    ["one site cleaned up", { siteCleanup: { youtube: { enabled: true }, google: { enabled: false, hideAi: true } } }],
    ["a module", { gamblingEnabled: true }],
  ]) {
    page.storage = { ...allOff(page), ...extra };
    assert.equal(await stamp(page), "On · 1 filter", what);
  }
  page.storage = { ...allOff(page), gamblingEnabled: true, ssFacebookAdsEnabled: true, siteCleanup: { youtube: { enabled: true }, reddit: { enabled: true } } };
  assert.equal(await stamp(page), "On · 4 filters");
});

test("the popup's list of ad keys is Settings' list, and it listens to every key it counts", () => {
  const list = (source, name) => [...new RegExp(`const ${name} = \\[([^\\]]*)\\]`).exec(source)[1].matchAll(/"(\w+)"/g)].map((m) => m[1]);
  assert.deepEqual(list(POPUP, "AD_KEYS"), list(read("options/options.js"), "ADBLOCK_KEYS"));
  assert.match(POPUP, /STATUS_KEYS\.some\(\(k\) => changes\[k\]\)\) updateStatusBanner\(\)/);
  const page = open();
  const defaults = page.run("STATUS_DEFAULTS");
  const settings = makePage();
  settings.run(read("options/options.js"));
  const real = settings.run("optionsDefaults()");
  for (const key of Object.keys(defaults)) {
    assert.equal(JSON.stringify(defaults[key]), JSON.stringify(real[key]), `${key} has the default Settings gives it`);
  }
});

function wired(page, key, on) {
  const row = page.el("div", "toggle-row");
  const info = page.el("div", "toggle-info");
  const toggle = page.el("input", "", "t");
  row.append(info, toggle);
  const label = page.el("span", "", "l");
  page.storage[key] = on;
  page.context.__key = key;
  page.run(`wireToggle(document.getElementById("t"), document.getElementById("l"), __key, "the thing", false)`);
  return { toggle, label, info };
}

test("a switch the service worker could not carry out goes back, and says so", async () => {
  const page = open();
  const { toggle, info } = wired(page, "gamblingEnabled", false);
  await settle();
  page.reply = async (message) => {
    await page.write({ [message.key]: message.enabled });
    return { ok: false, error: "quota" };
  };
  await toggle.set(true);
  assert.equal(toggle.checked, false);
  assert.equal(page.storage.gamblingEnabled, false, "what is saved is what is shown");
  const note = info.querySelector(".toggle-error");
  assert.equal(note.getAttribute("role"), "alert");
  assert.equal(note.hidden, false);

  page.reply = null;
  await toggle.set(true);
  assert.equal(page.storage.gamblingEnabled, true);
  assert.equal(note.hidden, true);
});

test("a switch in the popup follows Settings, and every module's switch is wired the same way", async () => {
  const page = open();
  const { toggle } = wired(page, "toxicHiderEnabled", true);
  await settle();
  assert.equal(toggle.checked, true);
  await page.write({ toxicHiderEnabled: false });
  await settle();
  assert.equal(toggle.checked, false);
  assert.equal(page.asked.length, 0);
  assert.equal([...POPUP.matchAll(/type: SET_MODULE_STATE/g)].length, 1, "one place sends it, and reads the answer");
});
