// background/gambling-blocker.js
// Sieve — Gambling Blocker: the full domain list, fetched at runtime.
//
// The bundled static ruleset covers ~40 seed brands; this adds the rest as
// dynamic rules, so the extension package stays small. Moved out of
// service-worker.js so it can be tested: the ways this fails are all invisible
// from the switch.

import { replaceBand } from "./dnr-bands.js";
import { registerList } from "./list-refresh.js";
import { parseHostsList } from "./safety-shield.js";

const GAMBLING_LIST_URL =
  "https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/gambling-onlydomains.txt";
const GAMBLING_RULESET_ID = "gambling_ruleset"; // matches manifest rule_resources id

export const GAMBLING_ENABLED_KEY = "gamblingEnabled";
export const GAMBLING_COUNT_KEY = "gamblingListCount";
export const GAMBLING_UPDATED_AT_KEY = "gamblingListUpdatedAt";

const REFRESH_PERIOD_MS = 7 * 24 * 60 * 60 * 1000;

// Dynamic-rule ids 1-9999. See the id map in service-worker.js.
const GAMBLING_BAND = 0;

const DOMAINS_PER_RULE = 10000; // many domains packed per rule via requestDomains
const SUBRESOURCE_TYPES = [
  "sub_frame", "script", "image", "stylesheet", "font",
  "object", "xmlhttprequest", "ping", "media", "websocket", "other",
];

// Is the gambling blocker currently on? (defaults to on)
export async function isGamblingEnabled() {
  const stored = await chrome.storage.local.get({ [GAMBLING_ENABLED_KEY]: true });
  return !!stored[GAMBLING_ENABLED_KEY];
}

// Download the blocklist and return an array of clean domains. Throws on a list
// with nothing in it, so a bad download can never replace a good list.
async function fetchGamblingDomains() {
  const response = await fetch(GAMBLING_LIST_URL);
  if (!response.ok) throw new Error("Fetch failed: HTTP " + response.status);
  const domains = parseHostsList(await response.text());
  if (domains.length === 0) throw new Error("parsed 0 domains — refusing to replace the installed list");
  return domains;
}

// Turn domains into DNR rules: redirect full pages, block embeds.
export function buildGamblingRules(domains) {
  const groups = [];
  for (let i = 0; i < domains.length; i += DOMAINS_PER_RULE) groups.push(domains.slice(i, i + DOMAINS_PER_RULE));
  const rules = [];
  let id = 1;
  for (const g of groups) {
    rules.push({
      id: id++,
      priority: 1,
      action: { type: "redirect", redirect: { extensionPath: "/pages/blocked.html?category=gambling" } },
      condition: { requestDomains: g, resourceTypes: ["main_frame"] },
    });
  }
  for (const g of groups) {
    rules.push({
      id: id++,
      priority: 1,
      action: { type: "block" },
      condition: { requestDomains: g, resourceTypes: SUBRESOURCE_TYPES },
    });
  }
  return rules;
}

// One rule write at a time. Whoever writes reads the switch from INSIDE the
// queue, right before writing, so the last word always belongs to the switch.
let writeChain = Promise.resolve();
function enqueueWrite(fn) {
  const run = writeChain.then(fn);
  writeChain = run.catch(() => {});
  return run;
}

let refreshing = null;

/**
 * Fetch the list and install it, while the blocker is on. On any failure the
 * installed list stays as it is, and list-refresh.js tries again within the hour.
 */
export function refreshGamblingList() {
  if (!refreshing) {
    refreshing = (async () => {
      if (!(await isGamblingEnabled())) return { ok: false, skipped: true };
      try {
        const domains = await fetchGamblingDomains();
        const rules = buildGamblingRules(domains);
        const installed = await enqueueWrite(async () => {
          // The download takes seconds, and the switch may have been turned off
          // during them. Without this the rules went in anyway, and gambling
          // sites stayed blocked with the switch showing off.
          if (!(await isGamblingEnabled())) return false;
          await replaceBand(GAMBLING_BAND, rules);
          await chrome.storage.local.set({
            [GAMBLING_COUNT_KEY]: domains.length,
            [GAMBLING_UPDATED_AT_KEY]: Date.now(),
          });
          return true;
        });
        if (installed) console.log("[Sieve] Installed", rules.length, "gambling rules covering", domains.length, "domains.");
        return { ok: installed };
      } catch (err) {
        console.error("[Sieve] Gambling list refresh failed (the list already installed stays active):", err);
        return { ok: false, error: String((err && err.message) || err) };
      }
    })().finally(() => {
      refreshing = null;
    });
  }
  return refreshing;
}

/**
 * Bring the rules in line with the switch. Dynamic rules can't be paused, only
 * added and removed, so OFF removes them and disables the seed ruleset; ON
 * re-enables it and fetches the list.
 *
 * Only ever touches the gambling band: the blocked-sites list and the allowlist
 * are global and do not depend on this switch.
 */
export async function applyGambling() {
  const on = await isGamblingEnabled();
  await chrome.declarativeNetRequest.updateEnabledRulesets(
    on ? { enableRulesetIds: [GAMBLING_RULESET_ID] } : { disableRulesetIds: [GAMBLING_RULESET_ID] }
  );
  if (on) {
    await refreshGamblingList();
    return;
  }
  await enqueueWrite(async () => {
    if (!(await isGamblingEnabled())) await replaceBand(GAMBLING_BAND, []);
  });
}

registerList({
  name: "gambling",
  updatedAtKey: GAMBLING_UPDATED_AT_KEY,
  periodMs: REFRESH_PERIOD_MS,
  isEnabled: isGamblingEnabled,
  refresh: refreshGamblingList,
});
