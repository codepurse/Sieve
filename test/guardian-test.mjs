// test/guardian-test.mjs
// Sieve — tests for common/guardian.js, the PIN.
//
// The ways this goes wrong: a PIN written over the one already set, which
// opens the lock to anyone who finds a form for it; an empty PIN nobody could
// type back; guessing at full speed; a lock after wrong PINs that outlasts its
// 15 minutes, or forgets itself on a reload; and a page on plain http, where
// the browser offers no hashing, that can never be unlocked.
//
//   node --test test/

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { webcrypto } from "node:crypto";

const SOURCE = fs.readFileSync(new URL("../common/guardian.js", import.meta.url), "utf8");
const MINUTE = 60000;

// One browser's storage, and as many pages over it as a test wants: a reload
// is a new page over the same storage.
function browser() {
  const data = {};
  const clock = { now: Date.UTC(2026, 11, 22, 9, 0, 0) };
  const local = {
    async get(keys) {
      const out = {};
      for (const k of [].concat(keys)) if (k in data) out[k] = structuredClone(data[k]);
      return out;
    },
    async set(patch) {
      Object.assign(data, structuredClone(patch));
    },
    async remove(keys) {
      for (const k of [].concat(keys)) delete data[k];
    },
  };

  function load({ secure = true, worker = false, sendMessage } = {}) {
    const context = {
      chrome: { storage: { local }, runtime: { sendMessage } },
      crypto: { getRandomValues: (a) => webcrypto.getRandomValues(a), subtle: secure ? webcrypto.subtle : undefined },
      TextEncoder,
      Uint8Array,
      Date: class extends Date {
        static now() {
          return clock.now;
        }
      },
    };
    context[worker ? "self" : "window"] = context;
    vm.runInNewContext(SOURCE, context);
    return context.SieveGuardian;
  }
  return { data, clock, load };
}

async function guess(G, times, pin = "0000") {
  for (let i = 0; i < times; i++) assert.equal(await G.verify(pin), false);
}

// --- setting it -------------------------------------------------------------

test("a PIN already set is changed only with the current one", async () => {
  const b = browser();
  const G = b.load();
  assert.equal(await G.setPin("4821"), true, "the first one needs nothing");
  assert.equal(await G.setPin("1234"), false);
  assert.equal(await G.setPin("1234", ""), false);
  assert.equal(await G.setPin("1234", "9999"), false);
  assert.equal(await G.verify("1234"), false);
  assert.equal(await G.verify("4821"), true);

  assert.equal(await G.setPin("i will lose it all", " 4821 "), true);
  assert.equal(await G.verify("4821"), false);
  assert.equal(await G.verify("i will lose it all"), true);
});

test("an empty PIN is refused, and so is one of spaces", async () => {
  const b = browser();
  const G = b.load();
  for (const pin of ["", "   ", null, undefined]) assert.equal(await G.setPin(pin), false);
  assert.equal(await G.isEnabled(), false);
});

test("the PIN is never stored in the clear, and removing it takes it", async () => {
  const b = browser();
  const G = b.load();
  await G.setPin("4821");
  assert.equal(JSON.stringify(b.data).includes("4821"), false);
  assert.equal(await G.clearPin("9999"), false);
  assert.equal(await G.isEnabled(), true);
  assert.equal(await G.clearPin("4821"), true);
  assert.equal(await G.isEnabled(), false);
  assert.equal(await G.verify("anything"), true, "no PIN, nothing to confirm");
});

// --- wrong PINs -------------------------------------------------------------

test("five wrong PINs lock entry for five minutes, and the right one works after", async () => {
  const b = browser();
  const G = b.load();
  await G.setPin("4821");
  await guess(G, 4);
  assert.equal(await G.refusal(), "Incorrect PIN.");
  assert.equal(await G.lockedUntil(), 0);
  await guess(G, 1);
  assert.equal(await G.lockedUntil(), b.clock.now + 5 * MINUTE);
  assert.equal(await G.refusal(), "Too many wrong PINs. Try again in 5 mins.");

  b.clock.now += 5 * MINUTE - 1000;
  assert.equal(await G.verify("4821"), false, "locked is locked, or the lock would tell a guesser when they are right");
  assert.equal(await G.refusal(), "Too many wrong PINs. Try again in 1 min.");
  b.clock.now += 1000;
  assert.equal(await G.verify("4821"), true);
});

test("the lock and the count are still there after a reload", async () => {
  const b = browser();
  await b.load().setPin("4821");
  for (let i = 0; i < 5; i++) await guess(b.load(), 1); // a fresh page for each guess
  assert.equal(await b.load().verify("4821"), false);
  assert.match(await b.load().refusal(), /^Too many wrong PINs/);
});

test("later locks are longer, and none is longer than 15 minutes", async () => {
  const b = browser();
  const G = b.load();
  await G.setPin("4821");
  for (const minutes of [5, 10, 15, 15, 15]) {
    await guess(G, 5);
    assert.equal(await G.lockedUntil(), b.clock.now + minutes * MINUTE);
    b.clock.now += minutes * MINUTE;
  }
  assert.equal(await G.verify("4821"), true);
  // And the right PIN starts the count again.
  await guess(G, 4);
  assert.equal(await G.lockedUntil(), 0);
});

test("a clock moved back does not stretch the lock", async () => {
  const b = browser();
  const G = b.load();
  await G.setPin("4821");
  await guess(G, 5);
  b.clock.now -= 365 * 24 * 60 * MINUTE;
  assert.equal(await G.lockedUntil(), 0);
  assert.equal(await G.verify("4821"), true);
});

test("guesses fired together are counted one by one", async () => {
  const b = browser();
  const G = b.load();
  await G.setPin("4821");
  const pins = ["1", "2", "3", "4", "5", "4821"];
  assert.deepEqual(await Promise.all(pins.map((p) => G.verify(p))), [false, false, false, false, false, false]);
});

test("an empty box is not a guess", async () => {
  const b = browser();
  const G = b.load();
  await G.setPin("4821");
  await guess(G, 10, "");
  await guess(G, 10, "  ");
  assert.equal(await G.verify("4821"), true);
});

// --- where the browser offers no hashing ------------------------------------

test("on a plain http page the service worker checks the PIN, and counts the wrong ones", async () => {
  const b = browser();
  await b.load().setPin("4821");
  const inWorker = b.load({ worker: true });
  const sent = [];
  const G = b.load({
    secure: false,
    sendMessage: async (message) => {
      sent.push(message);
      return { ok: await inWorker.verify(message.pin) };
    },
  });

  assert.equal(await G.verify("0000"), false);
  assert.equal(await G.verify(" 4821 "), true);
  assert.equal(JSON.stringify(sent[1]), JSON.stringify({ type: "SIEVE_VERIFY_PIN", pin: "4821" }));

  await guess(G, 5);
  assert.equal(await G.verify("4821"), false);
  assert.match(await G.refusal(), /^Too many wrong PINs/);
});

test("no answer from the worker is an error, not a wrong PIN", async () => {
  const b = browser();
  await b.load().setPin("4821");
  for (const answer of [undefined, null, {}]) {
    const G = b.load({ secure: false, sendMessage: async () => answer });
    await assert.rejects(G.verify("4821"));
  }
});
