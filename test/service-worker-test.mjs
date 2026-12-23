// test/service-worker-test.mjs
// Sieve — loads the WHOLE service worker against a fake browser and drives it
// the way a browser does: install, startup, an alarm, a message, a setting.
//
//   node --test test/
//
// Each module has tests of its own. What those cannot see is what the worker
// does as a whole, and that is where these failures lived:
//
//   - with the default settings, every browser start rewrote every dynamic rule
//     nineteen times to change nothing — 29 seconds of work in a real browser,
//     because the gambling list is about 734,000 domains and Chrome stores all
//     dynamic rules together;
//   - turning the Gambling Blocker off while its list was still downloading
//     left the sites blocked with the switch showing off;
//   - an alarm re-created at every start never reached its 24 hours, so the
//     phishing and malware lists of anyone who closes the browser at night were
//     never refreshed;
//   - one blocked-sites entry the browser refuses froze the whole list.
//
// The fake refuses the rules Chrome refuses, and counts writes.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const EXT = "chrome-extension://sieve/";
const HOUR = 3600000;
const DAY = 24 * HOUR;

// --- the browser ------------------------------------------------------------

const event = () => {
  const listeners = [];
  return {
    addListener: (fn) => listeners.push(fn),
    removeListener() {},
    hasListener: () => false,
    fire: (...args) => listeners.map((fn) => fn(...args)),
  };
};

const settle = async (rounds = 60) => {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r));
};

const storageChanged = event();
function area(name, data) {
  return {
    data,
    async get(arg) {
      if (arg == null) return structuredClone(data);
      if (typeof arg === "string") return arg in data ? { [arg]: structuredClone(data[arg]) } : {};
      if (Array.isArray(arg)) return Object.fromEntries(arg.filter((k) => k in data).map((k) => [k, structuredClone(data[k])]));
      return Object.fromEntries(Object.entries(arg).map(([k, d]) => [k, k in data ? structuredClone(data[k]) : d]));
    },
    async set(patch) {
      const changes = {};
      for (const [k, v] of Object.entries(patch)) {
        changes[k] = { oldValue: data[k], newValue: v };
        data[k] = structuredClone(v);
      }
      storageChanged.fire(changes, name);
    },
    async remove(keys) {
      const changes = {};
      for (const k of [].concat(keys)) if (k in data) { changes[k] = { oldValue: data[k] }; delete data[k]; }
      if (Object.keys(changes).length) storageChanged.fire(changes, name);
    },
  };
}
const local = area("local", {});
const session = area("session", {});

let rules = [];
let writes = 0;
let reads = 0;
const rulesets = new Set(["gambling_ruleset"]);
const alarms = new Map();
const events = {
  message: event(), installed: event(), startup: event(), alarm: event(),
  beforeNavigate: event(), committed: event(), tabRemoved: event(),
};

// What Chrome refuses, and with it the whole update.
function checkRule({ condition: c }) {
  const ascii = (s) => /^[\x00-\x7f]*$/.test(s);
  if (c.urlFilter !== undefined && (!ascii(c.urlFilter) || c.urlFilter.startsWith("||*"))) throw new Error("bad urlFilter " + c.urlFilter);
  if (c.regexFilter !== undefined && !ascii(c.regexFilter)) throw new Error("bad regexFilter " + c.regexFilter);
  if (c.requestDomains && !(c.requestDomains.length && c.requestDomains.every(ascii))) throw new Error("bad requestDomains");
}

const stub = new Proxy(function () {}, {
  get: (_t, key) => (key === "then" ? undefined : key === "addListener" ? () => {} : stub),
  apply: () => Promise.resolve(undefined),
});

globalThis.self = globalThis;
globalThis.chrome = new Proxy(
  {
    storage: { local, session, onChanged: storageChanged },
    runtime: {
      id: "sieve",
      lastError: undefined,
      getURL: (p) => EXT + String(p).replace(/^\//, ""),
      getManifest: () => JSON.parse(fs.readFileSync(new URL("../manifest.json", import.meta.url), "utf8")),
      onMessage: events.message, onInstalled: events.installed, onStartup: events.startup,
      onSuspend: event(), onConnect: event(),
      async getContexts() { return []; },
      openOptionsPage() {},
    },
    alarms: {
      onAlarm: events.alarm,
      create(name, info) { alarms.set(name, info); },
      async get(name) { return alarms.get(name) || null; },
      async getAll() { return [...alarms].map(([name, info]) => ({ name, ...info })); },
      async clear(name) { return alarms.delete(name); },
    },
    declarativeNetRequest: {
      async getDynamicRules(filter) {
        reads++;
        const ids = filter && filter.ruleIds ? new Set(filter.ruleIds) : null;
        return structuredClone(ids ? rules.filter((r) => ids.has(r.id)) : rules);
      },
      async updateDynamicRules({ removeRuleIds = [], addRules = [] }) {
        writes++;
        await new Promise((r) => setImmediate(r));
        addRules.forEach(checkRule);
        const gone = new Set(removeRuleIds);
        const next = rules.filter((r) => !gone.has(r.id));
        const have = new Set(next.map((r) => r.id));
        for (const r of addRules) if (have.has(r.id)) throw new Error("duplicate id " + r.id);
        rules = next.concat(structuredClone(addRules));
      },
      async updateEnabledRulesets({ enableRulesetIds = [], disableRulesetIds = [] }) {
        disableRulesetIds.forEach((id) => rulesets.delete(id));
        enableRulesetIds.forEach((id) => rulesets.add(id));
      },
      async getEnabledRulesets() { return [...rulesets]; },
      async isRegexSupported() { return { isSupported: true }; },
    },
    webNavigation: { onBeforeNavigate: events.beforeNavigate, onCommitted: events.committed },
    tabs: { onRemoved: events.tabRemoved, onActivated: event(), onUpdated: event(), async query() { return []; }, async create() {} },
    windows: { onFocusChanged: event(), WINDOW_ID_NONE: -1, async getLastFocused() { return null; } },
    idle: { onStateChanged: event(), setDetectionInterval() {}, async queryState() { return "active"; } },
    scripting: {
      async getRegisteredContentScripts() { return []; },
      async registerContentScripts() {}, async unregisterContentScripts() {}, async updateContentScripts() {},
      async executeScript() {},
    },
  },
  { get: (target, key) => (key in target ? target[key] : stub) }
);

// Enough of IndexedDB for list-store.js.
const idb = new Map();
globalThis.indexedDB = {
  open() {
    const later = (req, result) => setImmediate(() => { req.result = result; req.onsuccess && req.onsuccess(); });
    const req = {};
    later(req, {
      objectStoreNames: { contains: () => true },
      transaction() {
        const tx = {
          objectStore: () => ({
            get(key) { const r = {}; later(r, structuredClone(idb.get(key))); return r; },
            put(value, key) { idb.set(key, structuredClone(value)); setImmediate(() => tx.oncomplete && tx.oncomplete()); },
            delete(key) { idb.delete(key); setImmediate(() => tx.oncomplete && tx.oncomplete()); },
          }),
        };
        return tx;
      },
    });
    return req;
  },
};

// The network: a tiny list for every address, or a failure, and a way to hold a
// download open.
let online = true;
let hold = null;
let fetched = [];
globalThis.fetch = async (url) => {
  const s = String(url);
  if (s.startsWith(EXT)) {
    const body = fs.readFileSync(new URL("../" + s.slice(EXT.length), import.meta.url), "utf8");
    return { ok: true, status: 200, json: async () => JSON.parse(body), text: async () => body };
  }
  fetched.push(s);
  if (hold) await hold.promise;
  if (!online) throw new TypeError("Failed to fetch");
  const body = s.includes("gambling") ? "# a comment\ncasino-one.example\ncasino-two.example\n" : '["scam.example"]';
  return { ok: true, status: 200, text: async () => (s.includes("scam-database") ? body : body.replace(/^\[.*$/, "0.0.0.0 bad.example")) };
};

const quiet = ["log", "warn", "error", "debug"];
const said = [];
for (const level of quiet) console[level] = (...args) => said.push([level, ...args].join(" "));

await import("../background/service-worker.js");
const { forgetBands } = await import("../background/dnr-bands.js");
const { refreshDueLists, isDue } = await import("../background/list-refresh.js");
await settle();

const inBand = (start, end) => rules.filter((r) => r.id >= start && r.id < end);
const gambling = () => inBand(1, 10000);
const OWN = { id: "sieve", url: EXT + "options/options.html", frameId: 0 };
const PAGE = { id: "sieve", url: "https://evil.example/", frameId: 0, tab: { id: 7 } };

function send(message, sender = OWN) {
  return new Promise((resolve) => {
    const kept = events.message.fire(message, sender, resolve).some((r) => r === true);
    if (!kept) setImmediate(() => resolve(undefined));
  });
}

// --- install ----------------------------------------------------------------

test("a fresh install puts the gambling list in and writes nothing else", async () => {
  events.installed.fire({ reason: "install" });
  await settle();
  assert.equal(gambling().length, 2);
  assert.deepEqual(gambling()[0].condition.requestDomains, ["casino-one.example", "casino-two.example"], "comments are not domains");
  assert.equal(rules.length, 2, "every other tier is off");
  assert.equal(writes, 1, "one list, one write");
  assert.ok(local.data.gamblingListUpdatedAt > 0);
});

// --- startup ----------------------------------------------------------------

test("a browser start with nothing to change writes no rules at all", async () => {
  forgetBands(); // a fresh worker
  writes = 0;
  reads = 0;
  events.startup.fire();
  await settle();
  assert.equal(writes, 0, "every write re-indexes the whole gambling list");
  assert.ok(reads <= 3, `asked for the rules ${reads} times; the bands share one question`);
});

test("a browser start puts back a tier whose rules went missing", async () => {
  local.data.ssDatingEnabled = true;
  forgetBands();
  events.startup.fire();
  await settle();
  assert.ok(inBand(120000, 130000).length > 0);

  writes = 0;
  forgetBands();
  events.startup.fire();
  await settle();
  assert.equal(writes, 0, "and leaves it alone once it is there");
});

test("a browser start removes the rules of a tier that is off", async () => {
  local.data.ssDatingEnabled = false;
  forgetBands();
  events.startup.fire();
  await settle();
  assert.equal(inBand(120000, 130000).length, 0);
});

test("a blocked site saved just before the browser closed is installed at the next start", async () => {
  local.data.customBlocks = ["late.example"]; // saved, its rule never written
  forgetBands();
  events.startup.fire();
  await settle();
  assert.deepEqual(inBand(10000, 20000)[0].condition.requestDomains, ["late.example"]);
});

// --- the gambling switch ----------------------------------------------------

test("turning gambling off removes its rules and nobody else's", async () => {
  await send({ type: "SET_MODULE_STATE", key: "gamblingEnabled", enabled: false });
  assert.equal(gambling().length, 0);
  assert.equal(rulesets.has("gambling_ruleset"), false);
  assert.equal(inBand(10000, 20000).length, 2, "blocked sites are global");
});

test("turning gambling off while the list downloads leaves nothing blocked", async () => {
  hold = {};
  hold.promise = new Promise((r) => (hold.release = r));
  const on = send({ type: "SET_MODULE_STATE", key: "gamblingEnabled", enabled: true });
  await settle(5);
  const off = send({ type: "SET_MODULE_STATE", key: "gamblingEnabled", enabled: false });
  await settle(5);
  hold.release();
  hold = null;
  await Promise.all([on, off]);
  await settle();
  assert.equal(local.data.gamblingEnabled, false);
  assert.equal(gambling().length, 0, "the switch has the last word");
});

test("a download that fails keeps the list that is installed, and is tried again within the hour", async () => {
  await send({ type: "SET_MODULE_STATE", key: "gamblingEnabled", enabled: true });
  assert.equal(gambling().length, 2);
  const at = local.data.gamblingListUpdatedAt;

  online = false;
  const later = at + 8 * DAY;
  await refreshDueLists(later);
  assert.equal(gambling().length, 2, "still blocked");
  assert.equal(local.data.gamblingListUpdatedAt, at, "still old");

  online = true;
  fetched = [];
  await refreshDueLists(later + HOUR);
  assert.equal(fetched.length, 1, "asked again");
  assert.ok(local.data.gamblingListUpdatedAt >= at);
});

// --- keeping lists fresh ----------------------------------------------------

test("what decides a refresh is the list's age, not when the browser started", async () => {
  const now = Date.now();
  assert.equal(isDue(now - 25 * HOUR, DAY, now), true);
  assert.equal(isDue(now - 23 * HOUR, DAY, now), false);
  assert.equal(isDue(0, DAY, now), true, "never downloaded");
  assert.equal(isDue(now + 300 * DAY, DAY, now), true, "a clock that was wrong must not stop updates for a year");
});

test("one hourly alarm asks for every list, and is set again at each start", async () => {
  alarms.delete("sieveListRefresh");
  events.startup.fire(); // Firefox forgets alarms when it closes
  await settle();
  const alarm = alarms.get("sieveListRefresh");
  assert.equal(alarm.periodInMinutes, 60);
  assert.ok(alarm.delayInMinutes < 60, "soon after a start, so a short session is enough");
  for (const old of ["gamblingListRefresh", "fpScamListRefresh", "ssSafetyListRefresh"]) assert.equal(alarms.has(old), false);
});

test("a list that is off is never downloaded; one that is on and old is", async () => {
  fetched = [];
  local.data.gamblingListUpdatedAt = Date.now();
  await refreshDueLists();
  assert.deepEqual(fetched, []);

  await local.set({ ssSafetyEnabled: true });
  await settle();
  local.data.ssPhishingUpdatedAt = Date.now() - 2 * DAY;
  fetched = [];
  events.alarm.fire({ name: "sieveListRefresh" });
  await settle();
  assert.equal(fetched.length, 1);
  assert.match(fetched[0], /phishing/);
  assert.ok(Date.now() - local.data.ssPhishingUpdatedAt < HOUR);
  await local.set({ ssSafetyEnabled: false });
  await settle();
  assert.equal(inBand(60000, 80000).length, 0);
});

// --- the user's own lists ---------------------------------------------------

test("an entry the browser would refuse does not stop the sites after it", async () => {
  await local.set({ customBlocks: ["one.example", "example.com/café", "*foo.com/path", "/café/", "two.example"] });
  await settle();
  const pages = inBand(10000, 20000).filter((r) => r.condition.resourceTypes.includes("main_frame"));
  assert.deepEqual(pages[0].condition.requestDomains, ["one.example", "two.example"]);
  assert.ok(pages.some((r) => r.condition.regexFilter && r.condition.regexFilter.includes("foo")), "the star entry blocks too");
});

test("an allowlist entry that is not a plain site does not stop the others", async () => {
  await local.set({ allowlist: ["ok.example", "münchen.example", null, "later.example"] });
  await settle();
  assert.deepEqual(inBand(20000, 30000)[0].condition.requestDomains, ["ok.example", "later.example"]);
});

test("one click on Allow writes the rule once", async () => {
  writes = 0;
  const reply = await send({ type: "SIEVE_ALLOW_SITE", domain: "fine.example" }, { ...OWN, url: EXT + "pages/blocked.html?category=gambling" });
  await settle();
  assert.deepEqual(reply, { ok: true, domain: "fine.example" });
  assert.equal(writes, 1, "the storage listener asks for the same rule; a second write is seconds of waiting");
});

test("a list saved again unchanged writes nothing", async () => {
  writes = 0;
  await local.set({ allowlist: [...local.data.allowlist], customBlocks: [...local.data.customBlocks] });
  await settle();
  assert.equal(writes, 0);
});

// --- who may ask ------------------------------------------------------------

test("a website's content script cannot turn a blocker off or allow a site", async () => {
  const before = JSON.stringify([local.data.gamblingEnabled, local.data.allowlist]);
  assert.equal((await send({ type: "SET_MODULE_STATE", key: "gamblingEnabled", enabled: false }, PAGE)).ok, false);
  assert.equal((await send({ type: "SIEVE_ALLOW_SITE", domain: "evil.example" }, PAGE)).ok, false);
  assert.equal(JSON.stringify([local.data.gamblingEnabled, local.data.allowlist]), before);
});

test("a block page inside a website's frame cannot allow a site", async () => {
  const framed = { id: "sieve", url: EXT + "pages/blocked.html?category=gambling", frameId: 3, tab: { id: 7 } };
  assert.equal((await send({ type: "SIEVE_ALLOW_SITE", domain: "evil.example" }, framed)).ok, false);
  assert.equal(local.data.allowlist.includes("evil.example"), false);
});

test("a page blocked by its title long after it opened is still known to the block page", async () => {
  const now = Date.now;
  events.beforeNavigate.fire({ tabId: 7, frameId: 0, url: "https://chat.example/room" });
  Date.now = () => now() + HOUR;
  try {
    const asked = { type: "GET_BLOCKED_URL", tabId: 7 };
    assert.equal((await send(asked)).url, null, "forgotten by now");
    await send({ type: "SIEVE_PAGE_BLOCKED" }, { ...PAGE, url: "https://ads.example/", frameId: 4 });
    assert.equal((await send(asked)).url, null, "a frame does not speak for the tab");
    await send({ type: "SIEVE_PAGE_BLOCKED" }, { ...PAGE, url: "https://chat.example/room" });
    assert.equal((await send(asked)).url, "https://chat.example/room");
  } finally {
    Date.now = now;
  }
});

test("a setting that cannot be applied is answered as a failure", async () => {
  const real = chrome.declarativeNetRequest.updateEnabledRulesets;
  chrome.declarativeNetRequest.updateEnabledRulesets = async () => { throw new Error("no room"); };
  const reply = await send({ type: "SET_MODULE_STATE", key: "gamblingEnabled", enabled: true });
  chrome.declarativeNetRequest.updateEnabledRulesets = real;
  assert.equal(reply.ok, false);
  assert.match(reply.error, /no room/);
});

test("the worker checks a PIN for a page that cannot, and stops answering guesses", async () => {
  const ask = async (pin) => (await send({ type: "SIEVE_VERIFY_PIN", pin }, PAGE)).ok;
  assert.equal(await ask("anything"), true, "no PIN is set");
  assert.equal(await self.SieveGuardian.setPin("4321"), true);
  assert.equal(await ask("0000"), false);
  assert.equal(await ask("4321"), true);
  for (let i = 0; i < 5; i++) await ask("000" + i);
  assert.equal(await ask("4321"), false, "locked after five wrong ones in a row");
  await local.remove(["guardianSalt", "guardianPinHash", "guardianTries"]);
});

test("a PIN the worker could not check is an error, not a wrong PIN", async () => {
  const real = local.get;
  local.get = async () => { throw new Error("disk"); };
  const reply = await send({ type: "SIEVE_VERIFY_PIN", pin: "4321" }, PAGE);
  local.get = real;
  assert.equal(reply.ok, undefined);
  assert.match(reply.error, /disk/);
});

// --- one bad write ----------------------------------------------------------

test("a failed stats write does not lose the ones after it", async () => {
  const { recordBlock, flushStatsNow, getStats } = await import("../common/stats.js");
  const real = local.set;
  local.set = async () => { throw new Error("disk"); };
  await recordBlock("gambling", 1);
  await assert.rejects(flushStatsNow());
  local.set = real;
  await recordBlock("gambling", 2);
  await flushStatsNow();
  assert.equal((await getStats("today")).gambling, 2);
});
