// background/dnr-bands.js
// Sieve — the one place that writes a band of dynamic rules.
//
// Every blocker owns a band of 10,000 dynamic-rule ids, and replaces its whole
// band whenever its toggle or its list changes. Each used to do that by itself:
// read every dynamic rule back, pick out its own ids, write. That was cheap when
// the gambling list was small. It is about 734,000 domains now, and Chrome
// stores all dynamic rules together, so the cost of touching ONE rule is the
// cost of all of them. Measured in Edge with the default settings:
//
//     read every rule                                 2-4 seconds
//     read only the rules named by id                 0.5 seconds
//     any write, even removing an id that isn't there 4-9 seconds
//     a write that names nothing                      5 milliseconds
//
// Nineteen bands did a read and a write at every browser start, nearly all of
// them for a tier that is off and has no rules: 29 seconds of work to change
// nothing. So this file asks once which bands hold rules, remembers the answer,
// and never writes a band that is already empty to make it empty.
//
// The ids to remove are named, not looked up: removing an id that is not there
// is allowed, and a whole band of integers is far cheaper than reading it back.
//
// And since a write costs the same however many bands it changes, bands that
// are ready while one is running go out together in the next. Switching every
// protection on used to be nineteen writes over a minute and a half.

export const BAND_SIZE = 10000;

// The first id of every band. Rules always start at the band's first id, so
// asking for that one id says whether the band holds anything. Band 0 is the
// gambling list, whose ids start at 1. The ad blocker also puts stand-in rules
// at the end of its band (STUB_ID_OFFSET in ad-tracker-blocker.js), which can
// be there without the first id.
const LAST_BAND = 220000;
const STUB_OFFSET = 9900;

function firstIds() {
  const ids = [1];
  for (let start = BAND_SIZE; start <= LAST_BAND; start += BAND_SIZE) ids.push(start, start + STUB_OFFSET);
  return ids;
}

const bandOf = (id) => Math.floor(id / BAND_SIZE) * BAND_SIZE;

function idsOf(start) {
  const ids = [];
  for (let id = Math.max(1, start); id < start + BAND_SIZE; id++) ids.push(id);
  return ids;
}

/**
 * The dynamic rules with these ids. A browser too old for the filter is asked
 * for everything instead, so the answer is the same, only slower.
 */
export async function rulesById(ids) {
  const wanted = new Set(ids);
  let rules;
  try {
    rules = await chrome.declarativeNetRequest.getDynamicRules({ ruleIds: ids });
  } catch {
    rules = await chrome.declarativeNetRequest.getDynamicRules();
  }
  return rules.filter((r) => wanted.has(r.id));
}

/** Every rule in the band starting at `start`. */
export function rulesInBand(start) {
  return rulesById(idsOf(start));
}

// What this worker has written since it woke, and what it found when it asked.
// A write always wins: the question may have been put before it.
const written = new Map(); // band start -> does it hold rules?
let found = null; // Promise<Set<band start>>

/** Does this band hold any rules right now? */
export async function bandHasRules(start) {
  if (written.has(start)) return written.get(start);
  if (!found) {
    found = rulesById(firstIds()).then((rules) => new Set(rules.map((r) => bandOf(r.id))));
    found.catch(() => {
      found = null; // a failed question must not be remembered as an answer
    });
  }
  const occupied = await found;
  return written.has(start) ? written.get(start) : occupied.has(start);
}

/**
 * Replace everything in a band. Writes nothing when the band is empty and
 * should stay empty. Rejects when the browser refuses these rules.
 * @returns {Promise<boolean>} whether anything was written
 */
export async function replaceBand(start, addRules = []) {
  // A band with a write on its way is not empty, whatever it was before.
  const busy = () => writing.has(start) || waiting.some((w) => w.start === start);
  if (addRules.length === 0 && !busy() && !(await bandHasRules(start)) && !busy()) return false;
  await new Promise((resolve, reject) => {
    waiting.push({ start, addRules, resolve, reject });
    if (writing.size === 0) writeWaiting();
  });
  return true;
}

let waiting = []; // { start, addRules, resolve, reject }, in the order they came
const writing = new Set(); // the bands in the write that is running

// The most names one shared write carries. An extension's message to the browser
// has a size limit, and going over it ends the worker; one list at its own cap
// of a million sites is 2,000,000 names, and goes alone.
const MAX_SHARED_NAMES = 1000000;
const namesIn = (rules) => rules.reduce((n, r) => n + (r.condition.requestDomains || []).length, 0);

// The next write: whoever has waited longest, and everyone after them who fits.
// A band is in it once, so a second change to the same band waits its turn.
function takeBatch() {
  const batch = [];
  const left = [];
  const bands = new Set();
  let names = 0;
  for (const w of waiting) {
    const size = namesIn(w.addRules);
    if (batch.length === 0 || (names + size <= MAX_SHARED_NAMES && !bands.has(w.start))) {
      batch.push(w);
      names += size;
    } else {
      left.push(w);
    }
    bands.add(w.start);
  }
  waiting = left;
  return batch;
}

async function writeWaiting() {
  while (waiting.length > 0) {
    const batch = takeBatch();
    for (const w of batch) writing.add(w.start);
    try {
      await write(batch);
      for (const w of batch) w.resolve();
    } catch (err) {
      // Chrome applies an update whole or not at all, so one bad rule refused
      // the lot. On their own, only the band it is in fails.
      if (batch.length === 1) batch[0].reject(err);
      else for (const w of batch) await write([w]).then(w.resolve, w.reject);
    }
    writing.clear();
  }
}

async function write(batch) {
  try {
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: batch.flatMap((w) => idsOf(w.start)),
      addRules: batch.flatMap((w) => w.addRules),
    });
  } catch (err) {
    // These bands should be as they were; but ask again rather than trust that.
    for (const w of batch) written.delete(w.start);
    found = null;
    throw err;
  }
  for (const w of batch) written.set(w.start, w.addRules.length > 0);
}

/**
 * Bring a tier's band in line with its toggle.
 *
 * `keep` leaves a band alone when the tier is on and already has its rules.
 * Dynamic rules survive a browser restart, so at startup there is nothing to
 * rebuild; after an update there is, because a bundled list may have changed.
 */
export async function applyBand(start, { enabled, build, keep = false }) {
  if (enabled && keep && (await bandHasRules(start))) return false;
  return replaceBand(start, enabled ? await build() : []);
}

/** Forget what is known, as a fresh worker would. For tests. */
export function forgetBands() {
  written.clear();
  found = null;
}
