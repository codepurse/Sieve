// background/service-worker.js
// Sieve background service worker.
//  - Stores module on/off state; applies it to the gambling blocker's rules.
//  - Keeps the user's blocked sites and allowlist installed as dynamic rules.
//  - The gambling list itself is background/gambling-blocker.js.

import "./financial-protection.js"; // Phase 5 — Financial Protection (scam + trading + mlm tiers)
import "./safety-shield.js"; // Safety Shield — piracy + safety/malware blockers
import "./ad-tracker-blocker.js"; // Ad Blocker (BETA) — bundled ad-network domain tier
import "./ad-tracker-stats.js"; // Counts what that tier blocks (DNR blocks leave no other trace)
import "./list-refresh.js"; // Hourly look at the downloaded lists: refreshes the ones that are old
import { applyGambling, GAMBLING_ENABLED_KEY } from "./gambling-blocker.js"; // Gambling Blocker — the full list
import { rulesById, rulesInBand, replaceBand } from "./dnr-bands.js"; // The one place that writes dynamic rules
import "./retired-tracker-blocker.js"; // Removed in 1.5.1 — clears the rules and setting tracker blocking left behind
import "./youtube-ads.js"; // YouTube video-ad filter (BETA) — registers the MAIN-world scriptlet
import "./facebook-ads.js"; // Facebook feed-ad filter (BETA) — registers the MAIN-world scriptlet
import "./anti-adblock.js"; // Anti-adblock defeat (BETA) — answers "you seem to be using an ad blocker"
import "./ad-slot-collapse.js"; // Collapses the empty boxes a blocked ad leaves behind
import "./float-video.js"; // Un-floats the video players that follow you down the page
import "./popup-hijack.js"; // Popup & Click Hijack Blocker — blocked-popup log + recovery
import "./cookie-autoreject.js"; // Cookie auto-reject — registers the consent engine only while it is on
import "./url-shortener-resolver.js"; // URL Shortener Resolver — expand shortened links before blocker checks
import "./usage-tracker.js"; // Usage Insights — opt-in local screen-time tracker
import "./youtube-suggest.js"; // Site Cleanup — stops YouTube asking for search suggestions
import "./youtube-restrict.js"; // Site Cleanup — YouTube's Restricted Mode, locked on by request header
import "./google-web-only.js"; // Site Cleanup — sends Google searches to the Web tab (udm=14)
import "./search-filter-subscriptions.js"; // Search Result Filter — subscribed lists, fetched and refreshed
import "./tells.js"; // Dark Pattern Blocker — the Claim Ledger's storage, and the toolbar badge
import "./trial-reminders.js"; // Dark Pattern Blocker — the free-trial reminders you ask for
import "./heads-up.js"; // Sieve Pro — the heads-up before the hardest hours (shows only what Pro stored)
import "./licence-check.js"; // Sieve Supporter — the weekly licence check, on a timer
// A plain script, not an ES module: importing it for its side effect is what
// puts KeywordPattern on `self`, which is where the blocked-sites entry parser
// lives. The settings page and the content script load the same file, so all
// three agree on what an entry means.
import "../common/keyword-pattern.js";
// Also a plain script: the attempt record (when the block page stopped a habit),
// which this worker alone writes so two block pages cannot lose an entry.
import "../common/attempts.js";
// And the PIN, to check one for a page on plain http, where a content script
// has no crypto of its own to do it with.
import "../common/guardian.js";
import { buildCustomBlockRules } from "./custom-block-rules.js"; // blocked-sites list -> dynamic rules
import { installStatsListener, installStatsAlarmHandler, scheduleStatsMidnightAlarm } from "../common/stats.js"; // Shared Protection Dashboard stats store

installStatsListener();
self.SieveAttempts.installListener();
installStatsAlarmHandler();
scheduleStatsMidnightAlarm();

// ===========================================================================
// Module on/off messages from the popup.
// ===========================================================================

const SET_MODULE_STATE = "SET_MODULE_STATE";

// Persist a single module's enabled state.
async function setModuleState(key, enabled) {
  await chrome.storage.local.set({ [key]: enabled });
}

// Store the state; for the gambling blocker, also apply it to the live rules.
async function handleModuleState(key, enabled) {
  await setModuleState(key, enabled);
  if (key === GAMBLING_ENABLED_KEY) await applyGambling();
}

// The messages that can weaken protection are only ever sent by Sieve's own
// pages, which ask for the PIN first. A content script shares its process with
// the website it runs in, so it does not get to send them.
function fromOwnPage(sender) {
  return !!sender && typeof sender.url === "string" && sender.url.startsWith(chrome.runtime.getURL(""));
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message && message.type === SET_MODULE_STATE) {
    if (!fromOwnPage(sender)) {
      sendResponse({ ok: false, error: "not allowed" });
      return false;
    }
    handleModuleState(message.key, message.enabled).then(
      () => sendResponse({ ok: true }),
      (err) => {
        console.error("[Sieve] could not apply", message.key, err);
        sendResponse({ ok: false, error: String((err && err.message) || err) });
      }
    );
    return true; // keep the channel open until the async work finishes
  }
  return false;
});

// ===========================================================================
// Dynamic-rule ids. Every blocker owns a band of 10,000 and never touches
// another's; background/dnr-bands.js is what writes them.
//
//        1 -   9999  Gambling big list        gambling-blocker.js
//    10000 -  19999  Blocked sites (the user's)  here
//    20000 -  29999  Allowlist (one rule)        here
//    30000 -  59999  Scam, trading, MLM       financial-protection.js
//    60000 - 179999  Safety Shield, games     safety-shield.js
//   190000 - 199999  Ad networks              ad-tracker-blocker.js
//   200000 - 229999  AI Blocker               safety-shield.js
// ===========================================================================

const SUBRESOURCE_TYPES = [
  "sub_frame", "script", "image", "stylesheet", "font",
  "object", "xmlhttprequest", "ping", "media", "websocket", "other",
];
const ALL_RESOURCE_TYPES = ["main_frame", ...SUBRESOURCE_TYPES];

const CUSTOM_BLOCK_ID_START = 10000;
const ALLOW_ID_START = 20000;

// ===========================================================================
// 5d — Custom blocks + allowlist (user-managed dynamic rules).
// The popup writes `customBlocks` / `allowlist` arrays to storage; we react.
// ===========================================================================

// Serialize the custom-block + allowlist rule writes. Both are read-modify-write
// (getDynamicRules -> updateDynamicRules). The blocked page's one-click allow now
// calls applyAllowlist() while the storage.onChanged listener fires it too, so two
// can overlap; without serialization their snapshots race and Chrome rejects the
// second call with a duplicate-ID error (e.g. both try to add allow rule 20000).
// This chain guarantees one write finishes before the next reads — the same guard
// financial-protection.js / safety-shield.js use for their own ID ranges.
let allowBlockWriteChain = Promise.resolve();
function enqueueAllowBlockWrite(fn) {
  allowBlockWriteChain = allowBlockWriteChain.then(fn).catch((err) => {
    console.error("[Sieve] allow/block rule write failed:", err);
  });
  return allowBlockWriteChain;
}

// Ask Chrome whether it can take this pattern. declarativeNetRequest's
// regexFilter is RE2, not JavaScript: lookahead and backreferences are valid JS
// and are rejected here. The settings page asks the same question before it
// saves, so this is the backstop for a list that arrived some other way — an
// import, or a profile written by an older version.
//
// When the browser does not offer the check at all, the pattern is let through
// and applyCustomBlocks() below handles the rejection, because assuming "not
// supported" would silently drop every address pattern the user has.
async function isRegexUsable(regex) {
  if (!chrome.declarativeNetRequest.isRegexSupported) return true;
  try {
    const result = await chrome.declarativeNetRequest.isRegexSupported({
      regex,
      isCaseSensitive: false,
    });
    return !!(result && result.isSupported);
  } catch (_) {
    return true;
  }
}

// Build the dynamic rules for the user's blocked-sites list. The shapes live in
// background/custom-block-rules.js, which is a pure function so it can be tested.
function customBlockRules(entries) {
  return buildCustomBlockRules(entries, {
    KP: self.KeywordPattern,
    idStart: CUSTOM_BLOCK_ID_START,
    idEnd: ALLOW_ID_START,
    subresourceTypes: SUBRESOURCE_TYPES,
    isRegexSupported: isRegexUsable,
    warn: (msg, detail) => console.warn("[Sieve] " + msg, detail === undefined ? "" : detail),
  });
}

// Build one high-priority allow rule so allowlisted domains beat any block.
//
// Only plain ASCII hosts go in. One entry Chrome refuses fails the whole rule,
// and with it every other site on the allowlist.
function buildAllowRules(list) {
  const domains = (Array.isArray(list) ? list : []).filter((d) => typeof d === "string" && isValidAllowDomain(d));
  if (domains.length === 0) return [];
  return [
    {
      id: ALLOW_ID_START,
      priority: 2, // higher than blocks (priority 1), so allow wins
      action: { type: "allow" },
      condition: { requestDomains: domains, resourceTypes: ALL_RESOURCE_TYPES },
    },
  ];
}

// Rebuild custom-block rules from storage. GLOBAL: the user's custom block list
// is always on and independent of every toggle (just like the shared allowlist
// below), so this applies unconditionally — turning the Gambling Blocker (or any
// other blocker) on/off never affects it. IDs stay in [10000, 20000).
//
// A write costs seconds once the gambling list is installed (dnr-bands.js has
// the figures), so a list that is already in place is not written again. That
// is not a corner case: one-click Allow on the blocked page writes storage,
// whose listener applies the list, and then asks for it to be applied. The
// JSON of what this worker last wrote is kept for that; null means a fresh
// worker, which does not know and writes.
let appliedCustomBlocks = null;
let appliedAllowlist = null;

async function applyCustomBlocks() {
  return enqueueAllowBlockWrite(async () => {
    const { customBlocks } = await chrome.storage.local.get({ customBlocks: [] });
    const addRules = await customBlockRules(customBlocks);
    const wanted = JSON.stringify(addRules);
    if (wanted === appliedCustomBlocks) return;
    try {
      await replaceBand(CUSTOM_BLOCK_ID_START, addRules);
      appliedCustomBlocks = wanted;
    } catch (err) {
      // updateDynamicRules is all-or-nothing: one pattern the browser refuses
      // takes the whole list down with it, which would mean a single bad line
      // silently unblocking every site the user has ever added. So drop the
      // patterns and install the plain sites — a partly-applied list is far
      // better than none, and the console says which part went missing.
      const plainSites = addRules.filter((r) => r.condition.requestDomains);
      if (plainSites.length === addRules.length) throw err;
      console.error(
        "[Sieve] blocked sites: the browser refused a pattern, so patterns were left out and the rest of the list applied.",
        err
      );
      await replaceBand(CUSTOM_BLOCK_ID_START, plainSites);
      appliedCustomBlocks = null; // not what was asked for: try again next time
    }
  });
}

// Rebuild the allow rule from storage. The allowlist is SHARED across every
// blocker (gambling + Financial Protection's scam & trading tiers), so it
// applies whenever it has entries — NOT only while the gambling blocker is on.
// The priority-2 allow rule overrides every priority-1 block/redirect; an empty
// list removes the rule. This is the user's single escape hatch for all tiers.
async function applyAllowlist() {
  return enqueueAllowBlockWrite(async () => {
    const { allowlist } = await chrome.storage.local.get({ allowlist: [] });
    const addRules = buildAllowRules(allowlist);
    const wanted = JSON.stringify(addRules);
    if (wanted === appliedAllowlist) return;
    await replaceBand(ALLOW_ID_START, addRules);
    appliedAllowlist = wanted;
  });
}

// At browser startup: are the two lists the user keeps really installed? A list
// edited seconds before the browser closed can miss its write, and nothing else
// would notice until the next edit. Reading these two bands is cheap; they are
// written only if they differ from what is saved.
const ruleShape = (rules) =>
  JSON.stringify(
    rules
      .map((r) => [r.id, r.condition.requestDomains || r.condition.urlFilter || r.condition.regexFilter])
      .sort((a, b) => a[0] - b[0])
  );

async function checkUserLists() {
  const { customBlocks, allowlist } = await chrome.storage.local.get({ customBlocks: [], allowlist: [] });
  const [blocked, allowed] = await Promise.all([rulesInBand(CUSTOM_BLOCK_ID_START), rulesInBand(ALLOW_ID_START)]);
  if (ruleShape(blocked) !== ruleShape(await customBlockRules(customBlocks))) await applyCustomBlocks();
  if (ruleShape(allowed) !== ruleShape(buildAllowRules(allowlist))) await applyAllowlist();
}
chrome.runtime.onStartup.addListener(() => {
  checkUserLists().catch((err) => console.error("[Sieve] checking the blocked sites and allowlist failed:", err));
});

// React when the popup edits the custom-block or allowlist arrays.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.customBlocks) applyCustomBlocks();
  if (changes.allowlist) applyAllowlist();
});

// ===========================================================================
// On install / update: reconcile the rules with the saved state.
// ===========================================================================

chrome.runtime.onInstalled.addListener(() => {
  // The user's own two lists first: they are global, on whatever the gambling
  // switch says, and must not wait for its download.
  applyCustomBlocks();
  applyAllowlist();
  applyGambling().catch((err) => console.error("[Sieve] gambling blocker:", err));
});

// ===========================================================================
// Prediction Markets Blocker — the SECOND toggle inside the Gambling Blocker.
// A STATIC, opt-in (default OFF) list of prediction-market / betting-platform
// domains (Polymarket, Kalshi, and similar) rebranded as "forecasting markets".
//
// It reuses the gambling blocker's EXACT mechanism: a bundled static DNR ruleset
// (rules/prediction-market-rules.json, declared in manifest.json right beside
// gambling_ruleset) that redirects full pages to the shared blocked page
// (?category=prediction-markets) and blocks embedded subresources. Because it is
// its OWN ruleset with its OWN toggle key, it turns on/off completely
// independently of the traditional-gambling toggle, and the shared priority-2
// allowlist (ID 20000) overrides it exactly as it already overrides the gambling
// rules — no per-category allowlist work needed.
//
// STATIC by design: the reviewed list is baked into the package — NOT fetched at
// runtime, NO scheduler. A manual refresh = update data/prediction-markets.json,
// regenerate rules/prediction-market-rules.json, reload the extension.
//
// Everything below is ADDITIVE — it registers its own listeners (Chrome allows
// many per event, as the gambling/doomscroll handlers above already do) and does
// not modify any gambling / doomscroll / toxic logic.
// ===========================================================================

const PREDICTION_MARKET_ENABLED_KEY = "predictionMarketEnabled"; // default false (opt-in)
const PREDICTION_MARKET_RULESET_ID = "prediction_market_ruleset"; // matches manifest rule_resources id

// Is the prediction-markets blocker currently on? (defaults OFF — opt-in)
async function isPredictionMarketEnabled() {
  const stored = await chrome.storage.local.get({ [PREDICTION_MARKET_ENABLED_KEY]: false });
  return stored[PREDICTION_MARKET_ENABLED_KEY];
}

// Enable or disable the bundled static ruleset to match the stored toggle.
// (Static rulesets can be flipped like this without touching dynamic rules, so
// the gambling big-list / custom-block / allowlist dynamic rules are untouched.)
async function applyPredictionMarketRuleset() {
  const on = await isPredictionMarketEnabled();
  await chrome.declarativeNetRequest.updateEnabledRulesets(
    on
      ? { enableRulesetIds: [PREDICTION_MARKET_RULESET_ID] }
      : { disableRulesetIds: [PREDICTION_MARKET_RULESET_ID] }
  );
}

// React when the Step 3 settings toggle flips the key. Mirrors how the
// Financial Protection / Safety Shield opt-in tiers react via storage.onChanged.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes[PREDICTION_MARKET_ENABLED_KEY]) {
    applyPredictionMarketRuleset();
  }
});

// On install/update: the enabled-static-ruleset set persists across browser
// restarts but RESETS to the manifest default (enabled:false) on extension
// update — so re-sync it with the saved toggle here. Separate listener; it does
// not touch the gambling/doomscroll onInstalled handlers above.
chrome.runtime.onInstalled.addListener(() => {
  applyPredictionMarketRuleset();
});

// Test hook: drive it from the service-worker DevTools console before the Step 3
// UI exists, e.g.
//   await chrome.storage.local.set({ predictionMarketEnabled: true }) // simulate toggle ON
//   await sievePM.applyPredictionMarketRuleset()                      // force a re-sync
//   await sievePM.isPredictionMarketEnabled()                         // inspect state
globalThis.sievePM = Object.assign(globalThis.sievePM || {}, {
  isPredictionMarketEnabled,
  applyPredictionMarketRuleset,
});

// ===========================================================================
// Doomscroll Stopper (Module 2A) — daily stats housekeeping.
// Everything below is ADDITIVE — none of the Phase 1 logic above is changed.
//   - Daily scroll stats live in storage as { siteId: { "YYYY-MM-DD": minutes } }
//     (written by content/doomscroll.js).
//   - At local midnight we (1) prune stats older than the retention window and
//     (2) clear any "Stop for today" flags from previous days so that tracking
//     automatically resumes on the new day.
// ===========================================================================

const DAILY_RESET_ALARM = "doomscrollDailyReset";
const STATS_RETENTION_DAYS = 14; // keep ~2 weeks so 2B's weekly chart can read history

// Local date as "YYYY-MM-DD" — must match content/doomscroll.js.
function localDateStr(d = new Date()) {
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${m}-${day}`;
}

// Whole-day difference between two "YYYY-MM-DD" strings (b - a).
function dayDiff(aStr, bStr) {
  const a = new Date(aStr + "T00:00:00");
  const b = new Date(bStr + "T00:00:00");
  return Math.round((b.getTime() - a.getTime()) / 86400000);
}

// Roll over to a new day: drop stale history and expired "stop for today" flags.
async function runDoomscrollDailyReset() {
  const today = localDateStr();
  const stored = await chrome.storage.local.get({
    doomscrollStats: {},
    doomscrollStoppedDates: {},
  });

  const stats = stored.doomscrollStats;
  for (const siteId of Object.keys(stats)) {
    const byDate = stats[siteId];
    for (const date of Object.keys(byDate)) {
      if (dayDiff(date, today) > STATS_RETENTION_DAYS) delete byDate[date];
    }
    if (Object.keys(byDate).length === 0) delete stats[siteId];
  }

  const stopped = stored.doomscrollStoppedDates;
  for (const siteId of Object.keys(stopped)) {
    if (stopped[siteId] !== today) delete stopped[siteId];
  }

  await chrome.storage.local.set({
    doomscrollStats: stats,
    doomscrollStoppedDates: stopped,
  });
}

// Schedule a one-shot alarm for just after the next local midnight. We reschedule
// after each fire (instead of a fixed period) so it stays aligned across DST.
function scheduleDoomscrollReset() {
  const now = new Date();
  const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 5);
  chrome.alarms.create(DAILY_RESET_ALARM, { when: nextMidnight.getTime() });
}

// When the midnight alarm fires: reset, then schedule the following midnight.
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === DAILY_RESET_ALARM) {
    runDoomscrollDailyReset().finally(scheduleDoomscrollReset);
  }
});

// On install/update and on browser startup: catch up any reset missed while the
// browser was closed, then (re)schedule the next midnight. Separate listeners so
// the Phase 1 onInstalled handler above is left exactly as it was.
chrome.runtime.onInstalled.addListener(() => {
  runDoomscrollDailyReset().finally(scheduleDoomscrollReset);
  scheduleStatsMidnightAlarm();
});
chrome.runtime.onStartup.addListener(() => {
  runDoomscrollDailyReset().finally(scheduleDoomscrollReset);
  scheduleStatsMidnightAlarm();
});

// ===========================================================================
// Doomscroll Stopper — custom sites the user adds themselves.
// The built-in feeds are listed in the manifest's content_scripts matches, which
// is fixed at build time. A domain the user types in the settings page can only
// be reached with a DYNAMIC registration, which is what this does: one
// registration, rebuilt whenever doomscrollCustomSites changes, carrying the
// same file list the manifest entry uses. host_permissions is already
// <all_urls>, so no new prompt is triggered.
// ===========================================================================

const DOOMSCROLL_CUSTOM_CS_ID = "sieve-doomscroll-custom";

// Must stay in step with the doomscroll entry in manifest.json; a test holds the
// two to the same list. They had drifted once already: user-added sites ran
// without cool-off.js and theme.js, so their pause screen ignored Appearance.
const DOOMSCROLL_CS_FILES = [
  "common/guardian.js",
  "common/doomscroll-sites.js",
  "common/access-code.js",
  "common/cooloff.js",
  "common/totp.js",
  "common/seal.js",
  "common/theme.js",
  "common/guardian-prompt.js",
  "content/pause-overlay.js",
  "content/countdown.js",
  "content/doomscroll.js",
];

// "*://*.example.com/*" also covers the bare host, matching the manifest entries.
function doomscrollMatchPattern(domain) {
  return `*://*.${domain}/*`;
}

async function getDoomscrollCustomRegistration() {
  try {
    const found = await chrome.scripting.getRegisteredContentScripts({
      ids: [DOOMSCROLL_CUSTOM_CS_ID],
    });
    return found[0] || null;
  } catch {
    return null; // no such id registered
  }
}

// A newly added domain should start counting on tabs that are ALREADY open —
// registerContentScripts only affects future navigations, and being told to
// reload every tab is a poor answer. The content scripts all guard against
// running twice, so injecting into a tab that already has them is harmless.
async function injectDoomscrollIntoOpenTabs(domains) {
  for (const domain of domains) {
    let tabs = [];
    try {
      tabs = await chrome.tabs.query({ url: [`*://${domain}/*`, `*://*.${domain}/*`] });
    } catch {
      continue; // an unusable match pattern; the registration below still covers it
    }
    for (const tab of tabs) {
      if (tab.id == null) continue;
      chrome.scripting
        .executeScript({ target: { tabId: tab.id }, files: DOOMSCROLL_CS_FILES })
        .catch(() => {}); // restricted pages (and tabs that closed) are expected misses
    }
  }
}

// Rebuild the registration from storage. Idempotent: if the domain list has not
// actually changed, nothing is unregistered or re-registered.
async function syncDoomscrollCustomScripts({ injectOpenTabs = false } = {}) {
  const { doomscrollCustomSites } = await chrome.storage.local.get({ doomscrollCustomSites: [] });
  const domains = Array.isArray(doomscrollCustomSites) ? doomscrollCustomSites : [];
  const matches = domains.map(doomscrollMatchPattern);

  const existing = await getDoomscrollCustomRegistration();
  const before = existing ? existing.matches || [] : [];
  const unchanged =
    before.length === matches.length && before.every((m, i) => m === matches[i]);
  if (unchanged) return;

  try {
    if (existing) await chrome.scripting.unregisterContentScripts({ ids: [DOOMSCROLL_CUSTOM_CS_ID] });
    if (matches.length > 0) {
      await chrome.scripting.registerContentScripts([
        {
          id: DOOMSCROLL_CUSTOM_CS_ID,
          matches,
          js: DOOMSCROLL_CS_FILES,
          runAt: "document_idle",
        },
      ]);
    }
  } catch (err) {
    console.error("[Sieve] Could not register custom Doomscroll sites", err);
    return;
  }

  if (injectOpenTabs) {
    const added = matches.filter((m) => !before.includes(m));
    await injectDoomscrollIntoOpenTabs(
      domains.filter((d) => added.includes(doomscrollMatchPattern(d)))
    );
  }
}

chrome.runtime.onInstalled.addListener(() => { syncDoomscrollCustomScripts(); });
chrome.runtime.onStartup.addListener(() => { syncDoomscrollCustomScripts(); });
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.doomscrollCustomSites) {
    syncDoomscrollCustomScripts({ injectOpenTabs: true });
  }
});

// ===========================================================================
// Toxic Comment Hider — Layer 2 model bridge (Module 4A, Step 7).
// Content scripts can't reach the offscreen document directly, so the flow is:
//   content script -> service worker (here) -> offscreen doc (model) -> back.
// The offscreen doc loads the cached model once and is reused across all tabs.
// Everything below is ADDITIVE — none of the logic above is changed.
// ===========================================================================

const OFFSCREEN_DOC = "offscreen/toxic-offscreen.html";
let offscreenCreating = null;

async function hasOffscreenDoc() {
  if (chrome.runtime.getContexts) {
    const ctx = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
    return ctx.length > 0;
  }
  if (chrome.offscreen && chrome.offscreen.hasDocument) return chrome.offscreen.hasDocument();
  return false;
}

async function ensureOffscreenDoc() {
  if (await hasOffscreenDoc()) return;
  if (offscreenCreating) return offscreenCreating;
  offscreenCreating = chrome.offscreen
    .createDocument({
      url: OFFSCREEN_DOC,
      reasons: ["WORKERS"],
      justification: "Run the on-device toxicity model to filter comments locally.",
    })
    .catch((err) => {
      // Tolerate the race where another call created it first.
      if (!/single offscreen/i.test(String(err))) throw err;
    })
    .finally(() => {
      offscreenCreating = null;
    });
  return offscreenCreating;
}

// ---------------------------------------------------------------------------
// Releasing the model when nobody is using it.
//
// The document used to be created on the first classify and closed only when
// the user turned smart detection OFF. Close every YouTube and Reddit tab and
// it stayed resident anyway — the TensorFlow.js runtime plus a ~55 MB model,
// held for the rest of the browser session, for a feature nothing on screen was
// asking for any more.
//
// So it is now released after a spell with no work. ensureOffscreenDoc() already
// recreates it on demand, so the cost of being wrong is one reload on the next
// comment page, which is exactly the cost the user already pays on the first.
const OFFSCREEN_IDLE_ALARM = "sieveOffscreenIdle";
const OFFSCREEN_IDLE_MS = 10 * 60 * 1000;
const OFFSCREEN_CHECK_MINUTES = 5;
// Kept in session storage as well as here. The worker is torn down between
// alarms, so with only a variable every look at the clock began from nothing:
// the ten minutes never passed, and the model stayed until the browser closed.
const LAST_CLASSIFY_KEY = "offscreenLastClassify";
const LAST_CLASSIFY_SAVE_MS = 60 * 1000;
let lastClassifyTs = 0;
let lastClassifySaved = 0;

function keepOffscreenAlive() {
  lastClassifyTs = Date.now();
  if (lastClassifyTs - lastClassifySaved < LAST_CLASSIFY_SAVE_MS) return;
  lastClassifySaved = lastClassifyTs;
  chrome.storage.session?.set({ [LAST_CLASSIFY_KEY]: lastClassifyTs }).catch(() => {});
  // A periodic alarm rather than a timer: the worker itself is torn down
  // between classifies, and a setTimeout would go with it.
  chrome.alarms?.create(OFFSCREEN_IDLE_ALARM, {
    periodInMinutes: OFFSCREEN_CHECK_MINUTES,
    delayInMinutes: OFFSCREEN_CHECK_MINUTES,
  });
}

async function closeOffscreenIfIdle() {
  if (!(await hasOffscreenDoc())) {
    await chrome.alarms?.clear(OFFSCREEN_IDLE_ALARM);
    return;
  }
  const stored = await chrome.storage.session?.get({ [LAST_CLASSIFY_KEY]: 0 });
  const last = Math.max(lastClassifyTs, (stored && stored[LAST_CLASSIFY_KEY]) || 0);
  if (last === 0) {
    // Nothing on record: start the clock rather than close a document that may
    // be in use.
    keepOffscreenAlive();
    return;
  }
  if (Date.now() - last < OFFSCREEN_IDLE_MS) return;
  try {
    await chrome.offscreen.closeDocument();
  } catch {
    /* already closed */
  }
  await chrome.alarms?.clear(OFFSCREEN_IDLE_ALARM);
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== OFFSCREEN_IDLE_ALARM) return;
  closeOffscreenIfIdle().catch((err) =>
    console.error("[Sieve] offscreen idle check failed:", err)
  );
});

// Relay classify requests from content scripts to the offscreen model.
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message && message.type === "sieve:classify") {
    (async () => {
      try {
        await ensureOffscreenDoc();
        keepOffscreenAlive();
        const resp = await chrome.runtime.sendMessage({
          type: "sieve:offscreen-classify",
          texts: message.texts,
        });
        sendResponse(resp || { ok: false, error: "no response from model" });
      } catch (err) {
        sendResponse({ ok: false, error: String((err && err.message) || err) });
      }
    })();
    return true; // async response
  }
  return false;
});

// Free the model's memory when the user turns smart detection off.
chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== "local" || !changes.toxicModelEnabled) return;
  if (changes.toxicModelEnabled.newValue === false && (await hasOffscreenDoc())) {
    try {
      await chrome.offscreen.closeDocument();
    } catch {
      /* already closed */
    }
  }
});

// ===========================================================================
// Blocked-page URL capture + one-click "Allow this site".
//
// A declarativeNetRequest redirect throws away the URL that was blocked, so the
// blocked page can't natively show it. We capture the tab's last top-frame
// http(s) navigation — which IS the URL about to be blocked, since the redirect
// to blocked.html fires immediately after — and hand it back when blocked.html
// asks. The page can then offer a one-click allow; because adding to the
// allowlist WEAKENS protection, the page PIN-gates it via Guardian before
// messaging us here. Additive: new listeners only; nothing above is changed.
// ===========================================================================

// tabId -> { url, ts }. In-memory (fast, no I/O). The blocked page loads within
// the same wake cycle as the navigation that populated this, so it's warm in
// practice; a cold service-worker restart just yields null and the page falls
// back to its generic copy (no URL, no allow button).
const lastTopNavByTab = new Map();
const BLOCKED_NAV_TTL_MS = 30000;

chrome.webNavigation.onBeforeNavigate.addListener(
  (d) => {
    if (d.frameId !== 0) return; // top frame only
    lastTopNavByTab.set(d.tabId, { url: d.url, ts: Date.now() });
  },
  // The filter is applied in the BROWSER process, before the event crosses to
  // the worker. Without it this fired for every frame of every navigation in
  // every tab — iframes, prerenders, about:blank, our own extension pages — and
  // the frameId check above only ran once the worker had already been woken to
  // run it. On a page with forty iframes that was forty wake-ups for one useful
  // event. The scheme filter is what the URL test used to do, moved upstream.
  { url: [{ schemes: ["http", "https"] }] }
);
chrome.tabs.onRemoved.addListener((tabId) => lastTopNavByTab.delete(tabId));

// Normalize + validate exactly like the options page (strip scheme/www/path), so
// the allowlist entry matches how the rule engine and manual entries work.
function normalizeAllowDomain(input) {
  return String(input || "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .split("/")[0]
    .split("?")[0]
    .split(":")[0];
}
function isValidAllowDomain(d) {
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d);
}

// Add a domain to the shared allowlist and wait until the allow rule is actually
// live, so the blocked page can navigate to the site without getting re-blocked.
async function allowSiteFromBlockedPage(rawDomain) {
  const domain = normalizeAllowDomain(rawDomain);
  if (!isValidAllowDomain(domain)) return { ok: false, error: "invalid domain" };

  const { allowlist } = await chrome.storage.local.get({ allowlist: [] });
  const list = Array.isArray(allowlist) ? allowlist : [];
  if (!list.includes(domain)) {
    list.push(domain);
    list.sort();
    await chrome.storage.local.set({ allowlist: list }); // also triggers onChanged -> applyAllowlist
  }
  await applyAllowlist(); // serialized with the onChanged write; resolves once applied

  // Confirm the priority-2 allow rule now covers this domain before we greenlight
  // navigation (the write chain swallows errors, so verify rather than assume).
  const rules = await rulesById([ALLOW_ID_START]);
  const live = rules.some((r) => r.condition?.requestDomains?.includes(domain));
  return live ? { ok: true, domain } : { ok: false, error: "rule not applied", domain };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "GET_BLOCKED_URL") {
    const tabId = message.tabId ?? sender.tab?.id;
    const rec = tabId != null ? lastTopNavByTab.get(tabId) : null;
    const fresh = rec && Date.now() - rec.ts < BLOCKED_NAV_TTL_MS;
    sendResponse({ url: fresh ? rec.url : null });
    return false; // sync
  }
  // A page whose title matched the blocked list (content/custom-block.js). No
  // network rule was involved, and it may have been open for hours.
  if (message?.type === "SIEVE_PAGE_BLOCKED") {
    if (sender.tab && !sender.frameId && /^https?:/.test(sender.url || "")) {
      lastTopNavByTab.set(sender.tab.id, { url: sender.url, ts: Date.now() });
    }
    return false;
  }
  if (message?.type === "SIEVE_ALLOW_SITE") {
    // The block page is web accessible, so a website can put it in a frame and
    // dress up its button as something else. Only the page itself counts.
    if (!fromOwnPage(sender) || sender.frameId) {
      sendResponse({ ok: false, error: "not allowed" });
      return false;
    }
    allowSiteFromBlockedPage(message.domain).then(sendResponse, (err) =>
      sendResponse({ ok: false, error: String((err && err.message) || err) })
    );
    return true; // async
  }
  if (message?.type === "SIEVE_VERIFY_PIN") {
    // Any of Sieve's content scripts may ask: verify() counts wrong PINs and
    // stops answering after a few, whoever is asking.
    self.SieveGuardian.verify(message.pin).then(
      (ok) => sendResponse({ ok }),
      (err) => sendResponse({ error: String((err && err.message) || err) })
    );
    return true; // async
  }
  // From the Search Result Filter's "why is this here?" popover. A content
  // script cannot open the options page itself.
  if (message?.type === "SIEVE_OPEN_OPTIONS") {
    chrome.runtime.openOptionsPage();
    return false; // sync
  }
  return false;
});

// ===========================================================================
// First-install onboarding page.
// Opened only on a fresh install (reason === "install"), not on extension
// updates, so users are not interrupted again on every release.
// ===========================================================================

chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === "install") {
    chrome.tabs.create({ url: chrome.runtime.getURL("pages/onboarding.html") });
  }
});
