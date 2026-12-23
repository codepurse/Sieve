// test/toxic-comments-test.mjs
// Sieve — tests for the Toxic Comment Hider's page half: the word list
// (content/profanity-filter.js), the bar it hides a comment behind
// (content/comment-collapse.js) and the driver of the optional model
// (content/toxic-model.js).
//
//   node --test test/toxic-comments-test.mjs
//
// The three real files run together in one vm sandbox, in the manifest's order,
// because the faults worth catching are between them: a settings change is
// answered by all three at once, and a comment one of them lets go of has to be
// picked up again by another.
//
// The page is a small stand-in with just the DOM these files use. Idle
// callbacks, timers and mutation records are held until flush(), so what a burst
// of changes costs can be counted rather than timed.

import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import fs from "node:fs";

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), "utf8");
const SOURCES = ["comment-collapse", "profanity-filter", "toxic-model"].map((f) => read(`../content/${f}.js`));

// --- the page ---------------------------------------------------------------

// One compound selector: tag, #id, .class, [attr], [attr="v"] and :not(…).
function matchesOne(el, sel) {
  const nots = [];
  const plain = sel.replace(/:not\(([^)]*)\)/g, (_, inner) => (nots.push(inner), ""));
  if (nots.some((n) => matchesOne(el, n))) return false;
  for (const [, tag, id, cls, attr, value] of plain.matchAll(
    /([a-z][\w-]*)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]/g
  )) {
    if (tag && el.tag !== tag) return false;
    if (id && el.attrs.get("id") !== id) return false;
    if (cls && !el.classes.has(cls)) return false;
    if (attr && !el.attrs.has(attr)) return false;
    if (attr && value !== undefined && el.attrs.get(attr) !== value) return false;
  }
  return true;
}

class El {
  constructor(tag, page) {
    this.nodeType = 1;
    this.tag = tag;
    this.page = page;
    this.attrs = new Map();
    this.classes = new Set();
    this.childNodes = [];
    this.parentElement = null;
    this.style = {};
    this.classList = {
      toggle: (c, on) => (on ? this.classes.add(c) : this.classes.delete(c)),
      add: (c) => this.classes.add(c),
      remove: (c) => this.classes.delete(c),
    };
  }
  get isConnected() {
    for (let p = this; p; p = p.parentElement) if (p === this.page.body) return true;
    return false;
  }
  get firstChild() {
    return this.childNodes[0] || null;
  }
  get parentNode() {
    return this.parentElement;
  }
  set className(v) {
    this.classes.clear();
    for (const c of v.split(" ")) this.classes.add(c);
  }
  set textContent(v) {
    this.childNodes = v ? [{ nodeType: 3, nodeValue: v }] : [];
  }
  getAttribute(k) {
    return this.attrs.has(k) ? this.attrs.get(k) : null;
  }
  setAttribute(k, v) {
    this.attrs.set(k, String(v));
    this.page.changed({ type: "attributes", target: this, addedNodes: [] });
  }
  removeAttribute(k) {
    this.attrs.delete(k);
  }
  addEventListener() {}
  matches(sel) {
    return sel.split(",").some((s) => matchesOne(this, s.trim()));
  }
  closest(sel) {
    for (let p = this; p; p = p.parentElement) if (p.matches(sel)) return p;
    return null;
  }
  *all() {
    for (const c of this.childNodes) {
      if (c.nodeType !== 1) continue;
      yield c;
      yield* c.all();
    }
  }
  querySelectorAll(sel) {
    this.page.queries.push(sel);
    return [...this.all()].filter((e) => e.matches(sel));
  }
  querySelector(sel) {
    return this.querySelectorAll(sel)[0] || null;
  }
  insertBefore(node, ref) {
    node.parentElement = this;
    this.childNodes.splice(ref ? this.childNodes.indexOf(ref) : this.childNodes.length, 0, node);
    this.page.changed({ type: "childList", target: this, addedNodes: [node] });
  }
  append(...nodes) {
    for (const n of nodes) this.insertBefore(n, null);
  }
  appendChild(node) {
    this.insertBefore(node, null);
  }
  remove() {
    const p = this.parentElement;
    if (p) p.childNodes.splice(p.childNodes.indexOf(this), 1);
    this.parentElement = null;
  }
}

// The files against a YouTube page with `comments` already on it. `model` is
// the answer to one classify message: a number, the same for every text, or a
// function of the texts that may return a promise.
async function open(comments, { store = {}, model = 0 } = {}) {
  const observers = [];
  let held = []; // idle callbacks and timers, run by flush()
  const page = {
    queries: [],
    asked: [], // every text the model was asked about
    changed(record) {
      for (const o of observers) o.records.push(record);
    },
  };
  page.body = new El("body", page);

  page.comment = (text) => {
    const el = new El("ytd-comment-view-model", page);
    if (text !== null) el.append(page.textOf(text));
    return el;
  };
  page.textOf = (text) => {
    const span = new El("span", page);
    span.attrs.set("id", "content-text");
    span.textContent = text;
    return span;
  };
  page.comments = comments.map(page.comment);
  page.body.append(...page.comments);

  // Hand every observer its mutation records, and nothing more.
  page.deliver = () => {
    for (const o of [...observers]) {
      const records = o.records.splice(0).filter((r) => r.type !== "attributes" || o.attributes);
      if (records.length) o.fn(records);
    }
  };
  // Deliver records, then run what is waiting, until the page is quiet.
  page.flush = async () => {
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setImmediate(r));
      page.deliver();
      const now = held;
      held = [];
      for (const { fn } of now) fn({ timeRemaining: () => 50 });
    }
  };
  page.isHidden = (el) => el.classes.has("sieve-cc-host");

  const onChanged = [];
  page.set = async (patch) => {
    const changes = {};
    for (const [k, v] of Object.entries(patch)) changes[k] = { newValue: v };
    Object.assign(store, patch);
    for (const fn of onChanged) fn(changes, "local");
    await page.flush();
  };

  let seq = 0;
  const hold = (fn) => {
    held.push({ id: ++seq, fn });
    return seq;
  };
  let itsWindow;
  const window = {
    console,
    location: { hostname: "www.youtube.com" },
    Node: { ELEMENT_NODE: 1 },
    NodeFilter: { SHOW_TEXT: 4 },
    addEventListener() {},
    // As strict as Firefox, which refuses it when it is not called on window.
    requestIdleCallback(fn) {
      if (this !== itsWindow) throw new TypeError("'requestIdleCallback' called on an object that does not implement interface Window.");
      return hold(fn);
    },
    setTimeout: hold,
    clearTimeout: (id) => (held = held.filter((h) => h.id !== id)),
    MutationObserver: class {
      constructor(fn) {
        this.fn = fn;
        this.records = [];
      }
      observe(_target, opts) {
        this.attributes = !!opts.attributes;
        observers.push(this);
      }
      disconnect() {
        observers.splice(observers.indexOf(this), 1);
      }
    },
    // Everything is on screen.
    IntersectionObserver: class {
      constructor(fn) {
        this.fn = fn;
      }
      observe(el) {
        hold(() => this.fn && this.fn([{ isIntersecting: true, target: el }]));
      }
      unobserve() {}
      disconnect() {
        this.fn = null;
      }
    },
    document: {
      body: page.body,
      head: new El("head", page),
      createElement: (tag) => new El(tag, page),
      createElementNS: (_ns, tag) => new El(tag, page),
      querySelectorAll: (sel) => page.body.querySelectorAll(sel),
      createTreeWalker(root) {
        const texts = [];
        const walk = (n) => {
          for (const c of n.childNodes) c.nodeType === 3 ? texts.push(c) : walk(c);
        };
        walk(root);
        return { nextNode: () => texts.shift() || null };
      },
    },
    fetch: async (path) => ({ json: async () => JSON.parse(read("../" + path)) }),
    chrome: {
      runtime: {
        getURL: (p) => p,
        onMessage: { addListener() {} },
        async sendMessage(msg) {
          if (msg.type !== "sieve:classify") return undefined;
          page.asked.push(...msg.texts);
          const prob = typeof model === "function" ? await model(msg.texts) : model;
          return { ok: true, results: msg.texts.map(() => ({ prob, label: "insult" })) };
        },
      },
      storage: {
        local: { get: async (defaults) => ({ ...defaults, ...structuredClone(store) }) },
        onChanged: { addListener: (fn) => onChanged.push(fn) },
      },
    },
  };
  window.window = window;
  vm.createContext(window);
  itsWindow = vm.runInContext("window", window); // what the scripts see as window
  for (const src of SOURCES) vm.runInContext(src, window);
  await page.flush();
  return page;
}

// --- a settings change ------------------------------------------------------

// Every comment is shown again and the page read from the start. It used to stop
// at the first half: the queue remembered each comment it had ever taken, so the
// second read skipped all of them and they stayed on show until a reload.
for (const [what, patch] of [
  ["adding a custom word", { toxicCustomWords: ["blah"] }],
  ["changing the sensitivity", { toxicSensitivity: "strict" }],
  ["a Site Cleanup switch for another site", { siteCleanup: { google: { enabled: true, hideForums: true } } }],
]) {
  test(`${what} leaves hidden comments hidden`, async () => {
    const page = await open(["you absolute cunt", "what a lovely video"]);
    const [bad, good] = page.comments;
    assert.equal(page.isHidden(bad), true, "hidden to begin with");
    assert.equal(page.isHidden(good), false);

    await page.set(patch);
    assert.equal(page.isHidden(bad), true, "and still hidden after the change");
    assert.equal(page.isHidden(good), false);
  });
}

test("a new custom word hides what is already on the page", async () => {
  const page = await open(["pineapple belongs on pizza"]);
  assert.equal(page.isHidden(page.comments[0]), false);
  await page.set({ toxicCustomWords: ["pineapple"] });
  assert.equal(page.isHidden(page.comments[0]), true);
});

test("switching off shows everything, and switching back on hides it again", async () => {
  const page = await open(["you absolute cunt"]);
  await page.set({ toxicHiderEnabled: false });
  assert.equal(page.isHidden(page.comments[0]), false);
  await page.set({ toxicHiderEnabled: true });
  assert.equal(page.isHidden(page.comments[0]), true);
});

// --- a comment that fills in late -------------------------------------------

test("a comment whose text arrives after it did is still read", async () => {
  const page = await open([]);
  const late = page.comment(null); // the shell alone
  page.body.append(late);
  await page.flush();
  assert.equal(late.getAttribute("data-sieve-l1"), null, "nothing to read yet");

  late.append(page.textOf("you absolute cunt"));
  await page.flush();
  assert.equal(page.isHidden(late), true);
});

// --- numbers ----------------------------------------------------------------

test("a number is never read as a word", async () => {
  const texts = [
    "It costs 455 dollars",
    "1,455 likes already",
    "call 1-800-455-1234",
    "we won 4-5-5 on aggregate",
    "flew on a 717 and two 717s",
    "it was 717$ last year, sold @$5 and @55",
    "running 53x faster",
    "patch 4.5.5 is out",
    "80085 people watched",
  ];
  const page = await open(texts, { store: { toxicSensitivity: "strict" } });
  page.comments.forEach((c, i) => assert.equal(page.isHidden(c), false, texts[i]));
});

test("a word written with digits or signs is still read", async () => {
  const texts = ["what an a55", "@$$", "sh1t video", "$h!t video", "5hit video", "f u c k this", "f.u.c.k", "s3x", "b00bs", "fuuuuck"];
  const page = await open(texts);
  page.comments.forEach((c, i) => assert.equal(page.isHidden(c), true, texts[i]));
});

test("a number the user listed as a custom word is hidden all the same", async () => {
  const page = await open(["code 455 again"], { store: { toxicCustomWords: ["455"] } });
  assert.equal(page.isHidden(page.comments[0]), true);
});

// --- the model --------------------------------------------------------------

const MODEL_ON = { toxicModelEnabled: true };

for (const [what, patch] of [
  ["custom words", { toxicCustomWords: ["blah"] }],
  ["exceptions", { toxicExceptions: ["blah"] }],
]) {
  test(`a comment the model hid stays hidden when the ${what} change`, async () => {
    const page = await open(["nobody asked for your opinion"], { store: { ...MODEL_ON }, model: 0.99 });
    const [el] = page.comments;
    assert.equal(page.isHidden(el), true, "hidden by the model to begin with");
    await page.set(patch);
    assert.equal(page.isHidden(el), true, "and still hidden after the change");
  });
}

test("an answer that arrives after the model was switched off hides nothing", async () => {
  let answer;
  const page = await open(["nobody asked for your opinion"], {
    store: { ...MODEL_ON },
    model: () => new Promise((r) => (answer = r)),
  });
  assert.equal(page.asked.length, 1, "the question is out");
  await page.set({ toxicModelEnabled: false });
  answer(0.99);
  await page.flush();
  assert.equal(page.isHidden(page.comments[0]), false);
});

test("a burst of page changes costs one scan of the page, not one each", async () => {
  const page = await open(["lovely"], { store: { ...MODEL_ON } });
  const scans = () => page.queries.filter((q) => q.startsWith('[data-sieve-l1="clean"]')).length;
  const before = scans();
  // Fifty changes, each delivered on its own before the browser is idle.
  for (let i = 0; i < 50; i++) {
    page.body.append(new El("div", page));
    page.deliver();
  }
  await page.flush();
  assert.equal(scans() - before, 1);

  // And the next change is still noticed.
  const late = page.comment("lovely too");
  page.body.append(late);
  await page.flush();
  assert.equal(late.getAttribute("data-sieve-l2"), "clean", "read by the model as well");
});
