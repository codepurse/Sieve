// test/stand-in-page.mjs
// Sieve — a page made of stand-ins, for the tests that run Sieve's own page
// scripts (options.js, popup.js, onboarding.js) in Node. Not a test itself.
//
// It is as small as those tests need: elements with children, classes, events
// and focus, and a chrome.storage that tells its listeners about each write the
// way the browser does, to the page that wrote it as well. It does not lay
// anything out and it does not parse HTML, so what a page LOOKS like is still
// for a real browser.

import vm from "node:vm";
import fs from "node:fs";

export const read = (p) =>
  fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

// Let every promise that can settle do so.
export const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};

// For what settle() cannot see coming, such as a PIN being hashed.
export async function until(done, what = "it") {
  for (let i = 0; i < 400; i++) {
    if (done()) return settle();
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`waited two seconds for ${what}`);
}

class El {
  constructor(page, tag) {
    this.page = page;
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.handlers = {};
    this.attributes = {};
    this.dataset = {};
    this.style = {};
    this.className = "";
    this.value = "";
    this.checked = false;
    this.disabled = false;
    this.hidden = false;
    this.text = "";
    const names = () => this.className.split(/\s+/).filter(Boolean);
    this.classList = {
      contains: (n) => names().includes(n),
      add: (...all) => all.forEach((n) => this.classList.toggle(n, true)),
      remove: (...all) => all.forEach((n) => this.classList.toggle(n, false)),
      toggle: (n, on = !names().includes(n)) => {
        this.className = [...names().filter((x) => x !== n), ...(on ? [n] : [])].join(" ");
        return on;
      },
    };
  }
  get textContent() {
    return this.text + this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("");
  }
  set textContent(value) {
    this.children = [];
    this.text = String(value);
  }
  append(...nodes) {
    for (const node of nodes) {
      if (node instanceof El) node.parentNode = this;
      this.children.push(node);
    }
  }
  appendChild(node) {
    this.append(node);
    return node;
  }
  after(node) {
    node.parentNode = this.parentNode;
  }
  insertBefore(node) {
    this.append(node);
    return node;
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }
  getAttribute(name) {
    return name in this.attributes ? this.attributes[name] : null;
  }
  removeAttribute(name) {
    delete this.attributes[name];
  }
  addEventListener(type, fn) {
    (this.handlers[type] ||= []).push(fn);
  }
  // "tag", ".class" or "#id"; nothing here needs more.
  matches(selector) {
    if (selector.startsWith(".")) return this.classList.contains(selector.slice(1));
    if (selector.startsWith("#")) return this.id === selector.slice(1);
    return this.tagName === selector.toUpperCase();
  }
  closest(selector) {
    for (let el = this; el; el = el.parentNode) if (el.matches(selector)) return el;
    return null;
  }
  querySelectorAll(selector) {
    const found = [];
    for (const child of this.children) {
      if (!(child instanceof El)) continue;
      if (child.matches(selector)) found.push(child);
      found.push(...child.querySelectorAll(selector));
    }
    return found;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
  focus() {
    this.page.focused = this;
  }
  scrollIntoView() {}
  // What the person does, and everything that follows from it.
  async fire(type, extra = {}) {
    for (const fn of this.handlers[type] || []) fn({ type, target: this, preventDefault() {}, ...extra });
    await settle();
  }
  async click() {
    await this.fire("click");
  }
  async set(value) {
    if (typeof value === "boolean") this.checked = value;
    else this.value = value;
    await this.fire("change");
  }
}

/**
 * @param {object} stored   what storage.local holds when the page opens
 * @param {object} globals  more names for the scripts to find
 */
export function makePage(stored = {}, globals = {}) {
  const page = {
    focused: null,
    storage: clone(stored),
    asked: [], // { name, critical }: every time the lock was asked
    answer: true, // what the lock says
    sent: [], // messages to the service worker
    reply: null, // (message) => what the service worker answers; null = it saves and says ok
    failWrites: false,
    writes: 0, // how many times something was saved
    byId: {},
    groups: {}, // name -> the radios querySelectorAll('input[name="…"]') finds
  };
  const listeners = [];

  page.write = async (changes) => {
    if (page.failWrites) throw new Error("disk full");
    page.writes++;
    const told = {};
    for (const [key, value] of Object.entries(clone(changes))) {
      if (JSON.stringify(page.storage[key]) === JSON.stringify(value)) continue;
      told[key] = { oldValue: clone(page.storage[key]), newValue: clone(value) };
      page.storage[key] = value;
    }
    if (Object.keys(told).length) queueMicrotask(() => listeners.forEach((fn) => fn(told, "local")));
  };
  page.remove = async (keys) => {
    const told = {};
    for (const key of [].concat(keys)) {
      if (key in page.storage) told[key] = { oldValue: page.storage[key] };
      delete page.storage[key];
    }
    if (Object.keys(told).length) queueMicrotask(() => listeners.forEach((fn) => fn(told, "local")));
  };

  const get = async (query) => {
    if (query === null || query === undefined) return clone(page.storage);
    if (typeof query === "string" || Array.isArray(query)) {
      return clone(Object.fromEntries([].concat(query).filter((k) => k in page.storage).map((k) => [k, page.storage[k]])));
    }
    return clone(Object.fromEntries(Object.entries(query).map(([k, d]) => [k, k in page.storage ? page.storage[k] : d])));
  };

  page.el = (tag, className = "", id = "") => {
    const el = new El(page, tag);
    el.className = className;
    if (id) {
      el.id = id;
      page.byId[id] = el;
    }
    return el;
  };
  // A switch in its row, the way options.html writes one.
  page.switch = (id) => {
    const row = page.el("div", "switch-row");
    const label = page.el("div", "switch-label");
    const input = page.el("input", "", id);
    input.type = "checkbox";
    row.append(label, input);
    return input;
  };
  page.radios = (name, values) => {
    page.groups[name] = values.map((value) => Object.assign(page.el("input"), { type: "radio", value }));
    return Object.fromEntries(page.groups[name].map((r) => [r.value, r]));
  };
  // Pick one of a group: the browser clears the others.
  page.pick = async (name, value) => {
    for (const radio of page.groups[name]) radio.checked = radio.value === value;
    await page.groups[name].find((r) => r.value === value).fire("change");
  };

  const confirmUnlock = async (name, opts) => {
    page.asked.push({ name, critical: !!(opts && opts.critical) });
    return page.answer;
  };

  const context = {
    console: { ...console, error() {}, warn() {}, debug() {} },
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    crypto: globalThis.crypto,
    TextEncoder,
    location: { protocol: "chrome-extension:", hash: "", search: "" },
    document: {
      handlers: {},
      documentElement: page.el("html"),
      body: page.el("body"),
      getElementById: (id) => page.byId[id] || null,
      createElement: (tag) => page.el(tag),
      createTextNode: (text) => text,
      querySelector: () => null,
      querySelectorAll: (selector) => {
        const name = /^input\[name="(.+)"\]$/.exec(selector);
        return name ? page.groups[name[1]] || [] : [];
      },
      addEventListener(type, fn) {
        (this.handlers[type] ||= []).push(fn);
      },
    },
    chrome: {
      storage: {
        local: { get, set: (changes) => page.write(changes), remove: (keys) => page.remove(keys) },
        onChanged: { addListener: (fn) => listeners.push(fn) },
      },
      runtime: {
        getURL: (p) => p,
        getManifest: () => ({ version: "0" }),
        sendMessage: async (message) => {
          page.sent.push(message);
          if (page.reply) return page.reply(message);
          if (message.type === "SET_MODULE_STATE") await page.write({ [message.key]: message.enabled });
          return { ok: true };
        },
      },
    },
    // The lock's own rules are in guardian-test and cooloff-test; here it only
    // has to say yes or no, and remember what it was asked.
    SieveGuardian: {
      confirmUnlock,
      requireAccessCode: confirmUnlock,
      requireCooloff: confirmUnlock,
      isEnabled: async () => !!page.storage.guardianPinHash,
      gateToggleOff: async (el, name) => {
        if (el.checked || (await confirmUnlock(name, { critical: true }))) return true;
        el.checked = true;
        return false;
      },
    },
    ...globals,
  };
  context.window = context;
  context.self = context;
  context.globalThis = context;
  page.context = vm.createContext(context);
  // Runs a script in the page; the value is its last expression.
  page.run = (code) => vm.runInContext(code, page.context);
  return page;
}
