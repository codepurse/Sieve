// test/toxic-model-cache-test.mjs
// Sieve — tests for common/toxic-model-cache.js, the one-time download of the
// optional toxicity model.
//
//   node --test test/toxic-model-cache-test.mjs
//
// The download is 55 MB from hosts this project does not run, on networks that
// answer for them: a hotel's login page or a filter's block page is a perfectly
// good 200. So the thing worth proving is what is KEPT. A wrong file stored once
// is worse than a failed download, because every later try starts from it.
//
// The two model.json files are the real ones from models/ (with the line endings
// they are committed with, which is how the mirror serves them, whatever a
// Windows checkout made of them). The weights are zeroes of the right length,
// since only their size is ever looked at.

import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import fs from "node:fs";

const file = (p) => fs.readFileSync(new URL(p, import.meta.url));
const SOURCE = file("../common/toxic-model-cache.js").toString("utf8");
const SIZES = JSON.parse(file("../models/sizes.json"));
const TOTAL = Object.values(SIZES).reduce((a, b) => a + b, 0);
const LOGIN_PAGE = "<!doctype html><title>Sign in to the Wi-Fi</title>";

const bodies = {};
for (const [rel, bytes] of Object.entries(SIZES)) {
  bodies[rel] = rel.endsWith("/model.json")
    ? Buffer.from(file(`../models/${rel}`).toString("utf8").replaceAll("\r\n", "\n"))
    : new Uint8Array(bytes);
}

const OURS = "raw.githubusercontent.com";
const GOOGLES = "storage.googleapis.com";

// The module over a fake network and Cache API. `answer(host, rel)` may return a
// Response to give instead of the real file, or throw as a blocked fetch does.
function open(answer = () => undefined) {
  const store = new Map();
  const asked = [];
  const self = {
    console: { warn() {}, log() {}, error() {} },
    Blob,
    Response,
    Headers,
    fetch: async (url) => {
      asked.push(url);
      const rel = Object.keys(SIZES).find((r) => url.endsWith("/" + r));
      return self.answer(new URL(url).host, rel) || new Response(bodies[rel], { status: 200 });
    },
    answer,
    caches: {
      open: async () => ({
        match: async (u) => store.get(u)?.clone(),
        put: async (u, res) => void store.set(u, res),
        delete: async (u) => store.delete(u),
      }),
      delete: async () => store.clear(),
    },
  };
  self.self = self;
  vm.createContext(self);
  vm.runInContext(SOURCE, self);
  const { SieveModelCache: api } = self;
  return { self, api, store, asked, key: (rel) => api.CANONICAL_BASE + rel };
}

async function assertComplete({ api, store, key }) {
  assert.equal(await api.isReady(), true);
  assert.equal(store.size, Object.keys(SIZES).length);
  for (const [rel, bytes] of Object.entries(SIZES)) {
    assert.equal((await store.get(key(rel)).clone().blob()).size, bytes, rel);
  }
}

test("a clean download keeps every file and reports every byte", async () => {
  const m = open();
  assert.equal(await m.api.isReady(), false);
  const seen = [];
  await m.api.download((p) => seen.push(p));
  await assertComplete(m);
  assert.deepEqual({ ...seen.at(-1) }, { loaded: TOTAL, total: TOTAL, fraction: 1 });
  assert.equal(m.asked.some((u) => u.includes(GOOGLES)), false, "the fallback was not needed");
});

test("a login page in place of the model is not kept, and the next try works", async () => {
  const m = open(() => new Response(LOGIN_PAGE, { status: 200 }));
  await assert.rejects(m.api.download(), /toxicity\/model\.json/);
  assert.equal(m.store.size, 0, "nothing was stored");
  assert.equal(await m.api.isReady(), false);

  m.self.answer = () => undefined; // signed in
  await m.api.download();
  await assertComplete(m);
});

test("a bad model.json an older version stored is replaced", async () => {
  // JSON that is not a model counts as bad too: it names no weights, so without
  // the check the model would pass for complete with most of it missing.
  for (const bad of [LOGIN_PAGE, '{"error":"blocked"}']) {
    const m = open();
    await m.api.download();
    m.store.set(m.key("toxicity/model.json"), new Response(bad, { status: 200 }));
    m.asked.length = 0;

    assert.equal(await m.api.isReady(), false);
    assert.equal(m.asked.length, 0, "the check stays offline");
    await m.api.download();
    assert.equal(m.asked.length, 1, "only the bad file is fetched again");
    await assertComplete(m);
  }
});

for (const [what, bad] of [
  ["answers with a login page", () => new Response(LOGIN_PAGE, { status: 200 })],
  ["answers with half the file", (rel) => new Response(bodies[rel].slice(0, SIZES[rel] / 2), { status: 200 })],
  ["answers with an error", () => new Response("", { status: 503 })],
  [
    "drops the connection half way",
    (rel) =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new Uint8Array(1000));
          },
          pull(c) {
            c.error(new TypeError("network error"));
          },
        })
      ),
  ],
]) {
  test(`when our mirror ${what}, the other one is used`, async () => {
    const m = open((host, rel) => (host === OURS ? bad(rel) : undefined));
    const seen = [];
    await m.api.download((p) => seen.push(p));
    await assertComplete(m);
    assert.equal(seen.at(-1).loaded, TOTAL, "the thrown-away bytes are not counted");
  });
}

test("when both mirrors fail, the reason reaches the settings page", async () => {
  const cases = [
    [() => new Response("", { status: 503 }), /HTTP 503/],
    [
      () => {
        throw new TypeError("Failed to fetch");
      },
      /Failed to fetch/,
    ],
    [() => new Response("short", { status: 200 }), /wrong size/],
  ];
  for (const [answer, reason] of cases) {
    const m = open(answer);
    await assert.rejects(m.api.download(), reason);
    assert.equal(m.store.size, 0);
  }
});

test("an interrupted download picks up where it stopped", async () => {
  const last = "universal_sentence_encoder/group1-shard7of7";
  const m = open((_host, rel) => (rel === last ? new Response("", { status: 503 }) : undefined));
  await assert.rejects(m.api.download(), /HTTP 503/);
  m.self.answer = () => undefined;
  m.asked.length = 0;
  await m.api.download();
  assert.equal(m.asked.length, 1, "only the missing file");
  await assertComplete(m);
});
