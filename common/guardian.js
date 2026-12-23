// common/guardian.js
// Sieve — Guardian (self-lock PIN) core. Shared by the options page, the popup,
// and the content scripts. It is for everyone, not just parents: a PIN to lock
// your own settings against impulse, or to lock them for someone else.
//   - When a PIN is set, Sieve is in "Guardian mode": actions that WEAKEN the
//     protection (turning a module off, getting past the pause screen) require
//     the PIN. Strengthening protection is always free.
//   - With no PIN set, Sieve is in "Personal mode": everything is freely under
//     the user's own control.
// The PIN is never stored in the clear — only a salted SHA-256 hash is kept.

(() => {
  "use strict";

  // The service worker loads this too, to check a PIN for a page that cannot
  // (see verify), and a worker has no window.
  const root = typeof window !== "undefined" ? window : self;

  // Define the API once (content scripts of one extension share a world).
  if (root.SieveGuardian) return;

  const SALT_KEY = "guardianSalt";
  const HASH_KEY = "guardianPinHash";
  const TRIES_KEY = "guardianTries"; // { failures, lockedUntil }, only after a wrong PIN

  // Wrong PINs before entry locks, and how long: 5 minutes, then 10, and 15
  // from then on. The Seal's shape (common/seal.js) with a lower ceiling: this
  // slows guessing down, and must not keep the PIN's owner out for an evening.
  const TRIES = 5;
  const LOCK_MS = 5 * 60 * 1000;
  const MAX_LOCK_MS = 15 * 60 * 1000;

  function toHex(buffer) {
    return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  function randomHex(byteCount) {
    const arr = new Uint8Array(byteCount);
    crypto.getRandomValues(arr);
    return toHex(arr.buffer);
  }

  async function hashPin(pin, salt) {
    const data = new TextEncoder().encode(salt + ":" + pin);
    const digest = await crypto.subtle.digest("SHA-256", data);
    return toHex(digest);
  }

  // Is a PIN set (i.e. are we in Guardian mode)?
  async function isEnabled() {
    const stored = await chrome.storage.local.get(HASH_KEY);
    return !!stored[HASH_KEY];
  }

  // Applied on both setting and checking, so surrounding whitespace can never
  // decide whether someone gets into their own settings.
  //
  // This matters now that the lock may be a passphrase rather than digits. The
  // entry points disagreed: onboarding hashed `value.trim()` while the options
  // page, the unlock prompt and the pause overlay all used the raw value. A
  // passphrase set during onboarding with a trailing space — easy when it is a
  // sentence copied off paper — would then never verify again, locking the user
  // out of the settings they were trying to protect, with no recovery.
  //
  // Normalising in the core rather than at each call site means a future entry
  // point cannot reintroduce the mismatch. Existing digit-only PINs are
  // unaffected: the old validator rejected anything but digits, so no stored
  // hash can contain whitespace and trimming is a no-op for them.
  function normalize(pin) {
    return typeof pin === "string" ? pin.trim() : String(pin == null ? "" : pin).trim();
  }

  // --- wrong PINs -----------------------------------------------------------

  // How long the lock lasts after `failures` wrong PINs, or 0 when it does not
  // lock yet.
  function lockFor(failures) {
    if (failures === 0 || failures % TRIES !== 0) return 0;
    return Math.min(LOCK_MS * (failures / TRIES), MAX_LOCK_MS);
  }

  // A lock that ends further off than any lock lasts was left by a clock that
  // has since moved back; it reads as no lock rather than a longer one.
  function readTries(raw, now) {
    const failures = raw && Number.isFinite(raw.failures) && raw.failures > 0 ? Math.floor(raw.failures) : 0;
    const until = raw && Number.isFinite(raw.lockedUntil) ? raw.lockedUntil : 0;
    return { failures, lockedUntil: until > now && until - now <= MAX_LOCK_MS ? until : 0 };
  }

  // When PINs are taken again after too many wrong ones, or 0 when they are now.
  async function lockedUntil(now = Date.now()) {
    const stored = await chrome.storage.local.get(TRIES_KEY);
    return readTries(stored[TRIES_KEY], now).lockedUntil;
  }

  // What to tell someone whose PIN verify() just refused.
  async function refusal() {
    const now = Date.now();
    const until = await lockedUntil(now);
    if (!until) return "Incorrect PIN.";
    const minutes = Math.max(1, Math.ceil((until - now) / 60000));
    return `Too many wrong PINs. Try again in ${minutes} min${minutes === 1 ? "" : "s"}.`;
  }

  // --- the PIN --------------------------------------------------------------

  // Set the PIN, or change it, which takes the current one: without that,
  // anyone could write a PIN of their own over the lock. Resolves true when it
  // was stored; false for an empty PIN, or when `current` does not verify.
  async function setPin(pin, current) {
    const next = normalize(pin);
    if (!next || !(await verify(current))) return false;
    const salt = randomHex(16);
    const hash = await hashPin(next, salt);
    await chrome.storage.local.set({ [SALT_KEY]: salt, [HASH_KEY]: hash });
    return true;
  }

  // PINs are checked one at a time. Each check reads the count of wrong ones
  // and writes it back; two at once would both read the same count.
  let checking = Promise.resolve();

  // Check a PIN. Returns true when NO PIN is set (Personal mode = always allowed).
  // While entry is locked every PIN is refused, the right one included; see
  // refusal() for what to say.
  //
  // A page on plain http has no crypto.subtle, so there the service worker
  // checks the PIN. No answer from it throws, rather than reading as a wrong PIN.
  async function verify(pin) {
    if (!crypto.subtle) {
      const reply = await chrome.runtime.sendMessage({ type: "SIEVE_VERIFY_PIN", pin: normalize(pin) });
      if (!reply || typeof reply.ok !== "boolean") throw new Error("the PIN could not be checked");
      return reply.ok;
    }
    const run = checking.then(() => check(normalize(pin), Date.now()));
    checking = run.catch(() => {});
    return run;
  }

  async function check(pin, now) {
    const stored = await chrome.storage.local.get([SALT_KEY, HASH_KEY, TRIES_KEY]);
    if (!stored[HASH_KEY]) return true;
    // An empty box is not a guess.
    if (!stored[SALT_KEY] || !pin) return false;
    const tries = readTries(stored[TRIES_KEY], now);
    if (tries.lockedUntil) return false;
    if ((await hashPin(pin, stored[SALT_KEY])) === stored[HASH_KEY]) {
      if (stored[TRIES_KEY]) await chrome.storage.local.remove(TRIES_KEY);
      return true;
    }
    const failures = tries.failures + 1;
    const lock = lockFor(failures);
    await chrome.storage.local.set({ [TRIES_KEY]: { failures, lockedUntil: lock ? now + lock : 0 } });
    return false;
  }

  // Remove the PIN (turn off Guardian mode). Requires the current PIN.
  async function clearPin(pin) {
    if (!(await verify(pin))) return false;
    await chrome.storage.local.remove([SALT_KEY, HASH_KEY]);
    return true;
  }

  root.SieveGuardian = { isEnabled, setPin, verify, clearPin, lockedUntil, refusal };
})();
