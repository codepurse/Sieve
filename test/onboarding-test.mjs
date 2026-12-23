// test/onboarding-test.mjs
// Sieve — the welcome page's choices and its PIN step: pages/onboarding.js, run
// against a stand-in page (stand-in-page.mjs).
//
//   node --test test/
//
// "I want it all" left out ads and the fraud list; a module that failed was
// listed as switched on; and because this page can be opened again at any time,
// its PIN step was a way to replace a PIN without knowing it.

import test from "node:test";
import assert from "node:assert/strict";
import { makePage, read, settle, until } from "./stand-in-page.mjs";

const SOURCE = read("pages/onboarding.js");
const HTML = read("pages/onboarding.html");

async function open(stored = {}) {
  const page = makePage(stored);
  const real = page.context.SieveGuardian;
  delete page.context.SieveGuardian;
  page.run(read("common/guardian.js"));
  page.G = page.context.SieveGuardian;
  Object.assign(page.G, { confirmUnlock: real.confirmUnlock });
  const options = page.el("div", "", "wizard-options");
  page.options = {};
  for (const [, path] of HTML.matchAll(/data-path="(\w+)"/g)) {
    const button = page.el("button", "wizard-option");
    button.dataset.path = path;
    options.append(button);
    page.options[path] = button;
  }
  page.context.document.querySelectorAll = (s) => (s === "#wizard-options .wizard-option" ? Object.values(page.options) : []);
  for (const id of ["confirmation", "confirmation-body", "loading-veil", "pin-setup", "pin-new", "pin-confirm", "pin-set-btn", "pin-skip-btn", "pin-success-btn", "pin-error", "pin-form", "pin-success"]) {
    page.el("div", "", id);
  }
  for (const id of ["confirmation", "loading-veil", "pin-setup", "pin-success"]) page.byId[id].hidden = true;
  page.run(SOURCE);
  for (const fn of page.context.document.handlers.DOMContentLoaded || []) fn();
  await settle();
  page.choose = async (path) => {
    options.fire("click", { target: page.options[path] });
    await until(() => !page.byId.confirmation.hidden || !page.byId["pin-setup"].hidden, "the page to answer");
  };
  page.listed = () => page.byId["confirmation-body"].querySelectorAll("li").map((li) => li.textContent);
  page.switchedOn = () => Object.keys(page.storage).filter((k) => page.storage[k] === true);
  return page;
}

test("the money path covers fraud sites as well as scam ones", async () => {
  const page = await open();
  await page.choose("scams");
  assert.ok(page.switchedOn().includes("ssFraudEnabled"));
  assert.match(HTML, /data-path="scams"[\s\S]{0,400}fraud/i);
});

test("I want it all is every blocker Settings has, and the page names what it leaves", async () => {
  const page = await open();
  await page.choose("all");
  const on = page.switchedOn();
  assert.equal(page.writes, 1, "in one write: one at a time, each waits for the rules of the one before");
  assert.equal(page.sent.length, 0, "and the gambling blocker, already on, is not applied again");

  const settings = makePage();
  settings.run(read("options/options.js"));
  const defaults = settings.run("optionsDefaults()");
  // Every on/off setting with a blocker behind it that is off until chosen.
  const optIn = Object.keys(defaults).filter((k) => defaults[k] === false && /^(fp|ss|doomscrollEnabled|popupHijackEnabled|predictionMarket|darkPattern|gambling)/.test(k));
  assert.deepEqual(optIn.filter((k) => !on.includes(k)), ["ssFloatVideoEnabled"]);
  for (const key of ["siteCleanup", "searchFilterEnabled"]) assert.ok(!on.includes(key), key);
  assert.match(HTML, /data-path="all"[\s\S]{0,500}Site cleanup, search rules and floating videos stay off until you pick them\./);

  assert.match(page.byId["confirmation-body"].textContent, /finish loading over the next minute or two\./);
  const names = page.listed();
  assert.equal(new Set(names).size, names.length, "no name twice");
  assert.equal(names.filter((n) => n === "Ad Blocker").length, 1, "five keys, one switch, one line");
  assert.ok(!names.some((n) => /Enabled$/.test(n)), "every key has a name");
  assert.match(page.byId["confirmation-body"].textContent, new RegExp(`^Switched on ${names.length} protections:`));
});

test("one that fails is named, not listed as on, and can be tried again", async () => {
  const page = await open({ gamblingEnabled: false });
  page.reply = async () => ({ ok: false, error: "quota" });
  await page.choose("all");
  assert.deepEqual(page.sent.map((m) => m.key), ["gamblingEnabled"], "only the service worker can switch that one on");
  const failed = page.byId["confirmation-body"].querySelector(".pin-error");
  assert.equal(failed.textContent, "Couldn't switch on: Gambling Blocker. Choose again above, or try from Settings.");
  assert.ok(!page.listed().includes("Gambling Blocker"));
  assert.ok(page.listed().includes("Ad Blocker"), "the rest are on");
  assert.equal(page.options.all.disabled, false);

  page.reply = null;
  await page.choose("all");
  await settle();
  assert.equal(page.storage.gamblingEnabled, true);
  assert.ok(page.listed().includes("Gambling Blocker"));
});

test("a choice that could not be saved lists nothing as on", async () => {
  const page = await open();
  page.failWrites = true;
  await page.choose("scams");
  assert.deepEqual(page.listed(), []);
  assert.match(page.byId["confirmation-body"].textContent, /^Couldn't switch on: .+Choose again above/);
  assert.equal(page.options.scams.disabled, false);
});

test("no PIN step over a PIN that exists", async () => {
  const page = await open();
  assert.equal(await page.G.setPin("my own words"), true);
  await page.choose("family");
  assert.equal(page.byId["pin-setup"].hidden, true);
  assert.equal(page.byId.confirmation.hidden, false);
});

test("and one set while the step was open is not replaced", async () => {
  const page = await open();
  await page.choose("family");
  assert.equal(page.byId["pin-setup"].hidden, false);
  await page.G.setPin("my own words"); // from Settings, in another tab
  page.byId["pin-new"].value = page.byId["pin-confirm"].value = "intruder";
  page.byId["pin-set-btn"].click();
  await until(() => page.byId["pin-error"].textContent, "an answer");
  assert.match(page.byId["pin-error"].textContent, /already set/);
  assert.equal(await page.G.verify("my own words"), true);
  assert.equal(page.byId["pin-success"].hidden, true);
});
