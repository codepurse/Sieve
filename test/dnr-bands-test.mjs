// test/dnr-bands-test.mjs
// Sieve — the one place that writes dynamic rules (background/dnr-bands.js).
//
//   node --test test/
//
// A write costs seconds in a real browser however little it changes, so bands
// that are ready together share one. These tests are about what sharing could
// get wrong: whose rules land, in what order, and who hears about a failure.

import test from "node:test";
import assert from "node:assert/strict";

let rules = [];
let writes = []; // the bands of each write, and the names it carried
let gate = null; // holds every write open until it is opened

const bandOf = (id) => Math.floor(id / 10000) * 10000;

globalThis.chrome = {
  declarativeNetRequest: {
    async getDynamicRules(filter) {
      const ids = filter && filter.ruleIds ? new Set(filter.ruleIds) : null;
      return structuredClone(ids ? rules.filter((r) => ids.has(r.id)) : rules);
    },
    async updateDynamicRules({ removeRuleIds, addRules }) {
      writes.push({
        bands: [...new Set(removeRuleIds.map(bandOf))],
        names: addRules.reduce((n, r) => n + r.condition.requestDomains.length, 0),
      });
      if (gate) await gate.promise;
      if (addRules.some((r) => r.condition.requestDomains.includes("refused"))) throw new Error("bad rule");
      const gone = new Set(removeRuleIds);
      rules = rules.filter((r) => !gone.has(r.id)).concat(structuredClone(addRules));
    },
  },
};

const { replaceBand, applyBand, bandHasRules, forgetBands } = await import("../background/dnr-bands.js");

const rule = (id, ...domains) => ({ id, condition: { requestDomains: domains } });
const domains = (start) => rules.filter((r) => bandOf(r.id) === start).flatMap((r) => r.condition.requestDomains);
const turns = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

function reset() {
  rules = [];
  writes = [];
  gate = null;
  forgetBands();
}
function hold() {
  gate = {};
  gate.promise = new Promise((r) => (gate.open = () => { gate = null; r(); }));
  return gate;
}

test("bands that are ready while one is being written go out together", async () => {
  reset();
  const held = hold();
  const all = [30000, 40000, 50000, 60000, 70000].map((start) => replaceBand(start, [rule(start, "s" + start)]));
  await turns();
  held.open();
  assert.deepEqual(await Promise.all(all), [true, true, true, true, true]);
  assert.deepEqual(writes.map((w) => w.bands), [[30000], [40000, 50000, 60000, 70000]]);
  assert.equal(rules.length, 5);
});

test("a rule the browser refuses fails its own band and no other", async () => {
  reset();
  const held = hold();
  const first = replaceBand(30000, [rule(30000, "a")]);
  const good = replaceBand(40000, [rule(40000, "b")]);
  const bad = replaceBand(50000, [rule(50000, "refused")]);
  const after = replaceBand(60000, [rule(60000, "c")]);
  const results = Promise.allSettled([first, good, bad, after]);
  await turns();
  held.open();
  assert.deepEqual((await results).map((r) => r.status), ["fulfilled", "fulfilled", "rejected", "fulfilled"]);
  assert.deepEqual(rules.map((r) => r.id).sort(), [30000, 40000, 60000]);
  assert.equal(await bandHasRules(50000), false);
});

test("two changes to one band land in the order they were asked for", async () => {
  reset();
  const held = hold();
  const all = [
    replaceBand(30000, [rule(30000, "x")]),
    replaceBand(40000, [rule(40000, "older")]),
    replaceBand(40000, [rule(40000, "newer")]),
  ];
  await turns();
  held.open();
  await Promise.all(all);
  assert.deepEqual(domains(40000), ["newer"]);
});

test("switching off a band whose rules are still on their way takes them out again", async () => {
  for (const waitingToo of [false, true]) {
    reset();
    const held = hold();
    if (waitingToo) replaceBand(30000, [rule(30000, "x")]); // then the next one waits rather than runs
    const on = replaceBand(40000, [rule(40000, "casino")]);
    await turns();
    const off = replaceBand(40000, []);
    await turns();
    held.open();
    assert.deepEqual(await Promise.all([on, off]), [true, true]);
    assert.deepEqual(domains(40000), []);
  }
});

test("a shared write is kept under the browser's message limit, and nothing is left behind", async () => {
  reset();
  const held = hold();
  const big = (id, n) => ({ id, condition: { requestDomains: new Array(n).fill("d") } });
  const all = [
    replaceBand(30000, [rule(30000, "x")]),
    replaceBand(60000, [big(60000, 600000)]),
    replaceBand(70000, [big(70000, 1500000)]), // over the limit alone: it goes, by itself
    replaceBand(80000, [big(80000, 300000)]),
    replaceBand(90000, [big(90000, 200000)]),
  ];
  await turns();
  held.open();
  await Promise.all(all);
  assert.deepEqual(writes.map((w) => w.bands), [[30000], [60000, 80000], [70000], [90000]]);
  assert.equal(rules.length, 5);
});

test("a band that is empty and stays empty costs no write", async () => {
  reset();
  assert.equal(await replaceBand(30000, []), false);
  assert.equal(await applyBand(40000, { enabled: false, build: () => assert.fail("not needed") }), false);
  assert.equal(writes.length, 0);
});

test("a write after a failed one still goes out", async () => {
  reset();
  await assert.rejects(replaceBand(30000, [rule(30000, "refused")]), /bad rule/);
  assert.equal(await replaceBand(30000, [rule(30000, "fine")]), true);
  assert.deepEqual(domains(30000), ["fine"]);
});
