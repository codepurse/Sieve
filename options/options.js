// Sieve settings page.
// Writes settings to chrome.storage.local; the content script and service
// worker watch those keys and update their behavior automatically.

// Mirrors the popup: the service worker persists this and (for gambling) applies
// it to the live rules. Other modules just react to the storage change.
const SET_MODULE_STATE = "SET_MODULE_STATE";

// --- input normalizers / validators -------------------------------------

// A name in another script, the way browsers and block rules spell it:
// "münchen.de" is "xn--mnchen-3ya.de". Anything else comes back untouched.
function asciiHost(host) {
  if (!/[^\x00-\x7f]/.test(host)) return host;
  try {
    return new URL(`http://${host}`).hostname;
  } catch {
    return host; // not a host at all; the validator says so
  }
}

// Reduce user input to a bare, matchable domain, whatever it was copied from:
// no scheme, sign-in, port, path or "#…", no "*." or "www." in front, and no
// dot at the end.
function normalizeDomain(input) {
  const host = String(input || "")
    .trim()
    .toLowerCase()
    .replace(/^([a-z][a-z0-9+.-]*:)?\/\//, "")
    .split(/[/?#]/)[0]
    .split("@")
    .pop()
    .replace(/:\d*$/, "")
    .replace(/^(\*?\.)+/, "")
    .replace(/^www\./, "")
    .replace(/\.+$/, "");
  return asciiHost(host);
}
// Labels that could be a real name, ending in one with a letter in it — or a
// plain IP address. "1.5" is neither.
function isValidDomain(domain) {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(domain)) return true;
  const labels = domain.split(".");
  return (
    labels.length > 1 &&
    labels.every((label) => /^[a-z0-9-]+$/.test(label) && !/^-|-$/.test(label)) &&
    /[a-z]/.test(labels[labels.length - 1])
  );
}

// --- blocked-sites entries ------------------------------------------------
//
// The blocked-sites list is not a plain list of domains. An entry can be a
// wildcard, a whole top-level domain, a regex over the address, a regex over
// the page title, or a note — see the "Blocked-site entries" section of
// common/keyword-pattern.js, which the settings page, the service worker and
// the content script all share so that all three agree on what a line means.

function normalizeBlockEntry(input) {
  const raw = String(input || "").trim();
  if (!raw) return "";
  const parsed = KeywordPattern.parseListEntry(raw);
  // Notes and both regex forms are stored exactly as typed: lower-casing a
  // pattern, or stripping a "www." out of one, would change what it means.
  if (parsed.kind === "comment" || parsed.kind === "url" || parsed.kind === "title") return raw;
  // The rest are canonicalised, so "https://WWW.Example.com/" and "example.com"
  // are recognised as the same entry rather than saved twice.
  if (parsed.kind === "tld") return "." + parsed.tld;
  if (parsed.kind === "wildcard") {
    // A sign-in in front or a "#…" behind is how some addresses get copied. A
    // site never sees either, so an entry that kept one would match nothing.
    const cleaned = KeywordPattern.parseListEntry(
      raw.replace(/#.*$/, "").replace(/^([a-z][a-z0-9+.-]*:)?(\/\/)?[^/?]*@/i, "")
    );
    const { host, path } = cleaned.kind === "wildcard" ? cleaned : parsed;
    return host + path;
  }
  return raw;
}

// Chrome enforces an address pattern through declarativeNetRequest, whose regex
// dialect is RE2, not JavaScript's: /example(?=\.com)/ is a perfectly valid JS
// pattern that Chrome will not accept. Asking it here means the user hears
// about that now, while the pattern is still in front of them, instead of the
// line sitting in their list looking fine and never blocking anything.
async function checkBlockEntry(entry) {
  const result = KeywordPattern.validateListEntry(entry);
  if (!result.ok) return result.error;
  if (result.kind !== "url") return "";
  try {
    const parsed = KeywordPattern.parseListEntry(entry);
    const supported = await chrome.declarativeNetRequest.isRegexSupported({
      regex: parsed.body,
      isCaseSensitive: false,
    });
    if (supported && supported.isSupported) return "";
    return (
      "Chrome cannot block pages with this pattern" +
      (supported && supported.reason ? " (" + String(supported.reason).toLowerCase() + ")" : "") +
      ". Lookahead and backreferences are the usual cause — a title/…/ pattern accepts them."
    );
  } catch (_) {
    return ""; // if the check itself is unavailable, don't stand in the user's way
  }
}

// A custom word: lowercase, single token of letters.
function normalizeWord(input) {
  return input.trim().toLowerCase();
}
function isValidWord(word) {
  return /^[a-z][a-z'-]+$/.test(word);
}

// --- storage helpers ------------------------------------------------------

async function getList(key) {
  const stored = await chrome.storage.local.get({ [key]: [] });
  return stored[key];
}
async function setList(key, list) {
  await chrome.storage.local.set({ [key]: list });
}

// Change one entry of a key that holds many (every cleaned-up site, every
// Doomscroll limit): read it fresh, change that entry, write it back. The page
// used to write back the copy it read when it opened, which quietly undid
// whatever a second settings tab had changed since. One at a time, so two quick
// clicks cannot read the same copy.
let storedUpdates = Promise.resolve();
function updateStored(key, change) {
  const run = storedUpdates.then(async () => {
    const stored = (await chrome.storage.local.get({ [key]: {} }))[key];
    const value = stored && typeof stored === "object" ? { ...stored } : {};
    change(value);
    await chrome.storage.local.set({ [key]: value });
  });
  storedUpdates = run.catch(() => {});
  return run;
}

// Keep a control in step with its key. The popup, the block page and a second
// settings tab write the same ones, and a switch that still says ON for
// something already off asks for the PIN to turn it off again. `apply` gets the
// new value, or the key's default when it was removed.
function followKey(key, apply) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes[key]) return;
    const { newValue } = changes[key];
    apply(newValue === undefined ? optionsDefaults()[key] : newValue);
  });
}

// --- a reusable "add/remove list" section (domains or words) -------------

function renderList(listEl, items) {
  listEl.textContent = "";
  if (items.length === 0) {
    const empty = document.createElement("li");
    empty.className = "empty";
    empty.textContent = "Nothing added yet.";
    listEl.appendChild(empty);
    return;
  }
  for (const item of items) {
    const li = document.createElement("li");
    // A note (a "#" or "!" line in the blocked-sites list) is a heading for the
    // entries under it, not an entry, so it is styled as one — and it still has
    // its own remove button, because it is still a line the user can delete.
    if (typeof KeywordPattern !== "undefined" && KeywordPattern.isCommentEntry(item)) {
      li.className = "note";
    }
    const span = document.createElement("span");
    span.textContent = item;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "remove";
    btn.textContent = "✕";
    btn.title = `Remove ${item}`;
    btn.setAttribute("aria-label", `Remove ${item}`);
    btn.dataset.item = item;
    li.append(span, btn);
    listEl.appendChild(li);
  }
}

// --- bulk entry: paste a list, import a file, export one ------------------
//
// Adding entries one at a time through a single input and an Add button is fine
// for one domain and painful for fifty. A user who keeps his own lists asked to
// paste them in instead, which is the natural way to fill these.
//
// Built here rather than in options.html because all four lists share the same
// markup (an .add-row, an error line, a <ul>), so one implementation keeps them
// identical and there is no fourfold copy to drift.

const MAX_IMPORT_BYTES = 1024 * 1024;

// One entry per line. Quoted fields keep their commas, so a phrase survives a
// round trip through a spreadsheet; an unquoted line is taken whole, because
// someone typing "hello, world" means one phrase.
function parseEntryList(text) {
  const source = String(text || "").replace(/^﻿/, ""); // strip BOM (Excel)
  const entries = [];
  let i = 0;
  while (i < source.length) {
    if (source[i] === "\r" || source[i] === "\n") { i++; continue; }
    let value = "";
    if (source[i] === '"') {
      i++;
      for (; i < source.length; i++) {
        if (source[i] === '"') {
          if (source[i + 1] === '"') { value += '"'; i++; continue; }
          i++;
          break;
        }
        value += source[i];
      }
      while (i < source.length && source[i] !== "\r" && source[i] !== "\n") i++;
    } else {
      const end = source.indexOf("\n", i);
      value = end === -1 ? source.slice(i) : source.slice(i, end);
      i = end === -1 ? source.length : end + 1;
    }
    const trimmed = value.trim();
    if (trimmed) entries.push(trimmed);
  }
  return entries;
}

function serializeEntryList(entries) {
  return entries
    .map((e) => (/[",\r\n]/.test(e) ? '"' + String(e).replace(/"/g, '""') + '"' : e))
    .join("\r\n");
}

// Case-insensitive de-duplication, A-Z, first spelling kept. Every consumer of
// these lists lower-cases before matching, so "Example.com" and "example.com"
// are the same entry.
function tidyEntryList(entries) {
  const seen = new Set();
  const out = [];
  for (const entry of entries) {
    const key = String(entry).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out.sort((a, b) => String(a).localeCompare(String(b), undefined, { sensitivity: "base" }));
}

function downloadTextFile(filename, text) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

// Names a change to several entries at once: "a, b and c", always in the same
// order. A cool-off request is filed under that name, so it has to stand for
// exactly these entries. Past ten the rest are counted, and a short code worked
// out from the whole list keeps two long lists apart.
const MAX_NAMED = 10;
function nameAll(items) {
  const all = [...new Set(items.map((item) => String(item).toLowerCase()))].sort();
  if (all.length === 1) return all[0];
  if (all.length <= MAX_NAMED) return `${all.slice(0, -1).join(", ")} and ${all[all.length - 1]}`;
  let code = 0x811c9dc5;
  for (const ch of all.join("\n")) code = Math.imul(code ^ ch.codePointAt(0), 0x01000193);
  return `${all.slice(0, MAX_NAMED).join(", ")} and ${all.length - MAX_NAMED} more (list ${(code >>> 0).toString(16)})`;
}

// The block page asks in these same words (pages/blocked.js), so a cool-off
// started there can be finished here, and the other way round.
function allowAction(domains) {
  return `Allow ${nameAll(domains)} and stop blocking ${domains.length === 1 ? "it" : "them"}`;
}

// gateAddAction(entries) / gateRemoveAction(entry): when set, that mutation
// WEAKENS protection (e.g. allowlisting a site, or un-blocking one) and must
// pass the Guardian gate under the name they return, which says what it is for:
// a finished cool-off unlocks that and nothing else. The opposite mutation
// strengthens protection and is always free. Mirrors the "allow this site" gate
// on the blocked page (pages/blocked.js).
// gateCritical: these are decisive changes, so the access code guards them too.
// checkValue: a section whose entries are richer than one shape (the
// blocked-sites list) supplies its own check, which returns the REASON a line
// is refused rather than a single catch-all message — being told "invalid" when
// the real answer is "that flag would make the pattern match every other time"
// is what makes a list like this infuriating to fill in. It may be async: the
// blocked list asks Chrome whether it can actually use an address pattern.
//
// tidy: how the saved list is de-duplicated and sorted. The default sorts the
// whole list A-Z; the blocked list passes a note-aware sort, so a heading stays
// above the entries it heads.
function setupSection({ storageKey, inputId, addBtnId, listId, errorId, normalize, validate, invalidMsg, initialItems, gateAddAction, gateRemoveAction, gateCritical, allowRegex, checkValue, tidy, bulkHint }) {
  const input = document.getElementById(inputId);
  const addBtn = document.getElementById(addBtnId);
  const listEl = document.getElementById(listId);
  const errorEl = document.getElementById(errorId);
  const tidyList = tidy || tidyEntryList;
  const unlock = (action) => SieveGuardian.confirmUnlock(action, { critical: !!gateCritical });

  // Draws the list unless it is already what's on the page: our own writes come
  // back through followKey below, and redrawing then would drop the focus.
  let shown = null;
  function show(items) {
    const list = Array.isArray(items) ? items : [];
    const next = JSON.stringify(list);
    if (next === shown) return;
    shown = next;
    renderList(listEl, list);
  }

  async function refresh() {
    show(await getList(storageKey));
  }

  // Which of these are not in the list yet. Only those would change anything.
  async function notYetListed(entries) {
    const seen = new Set((await getList(storageKey)).map((e) => String(e).toLowerCase()));
    return entries.filter((e) => {
      const key = String(e).toLowerCase();
      return !seen.has(key) && !!seen.add(key);
    });
  }

  // A /regex/ entry is checked by KeywordPattern rather than the section's own
  // validator, which would reject the slashes. Returns an error string, or "".
  async function checkEntry(value) {
    if (allowRegex && typeof KeywordPattern !== "undefined" && KeywordPattern.isRegexEntry(value)) {
      const result = KeywordPattern.validateEntry(value);
      return result.ok ? "" : result.error;
    }
    if (checkValue) return await checkValue(value);
    return validate(value) ? "" : invalidMsg;
  }

  // Every change to the list: read it fresh, change it, save it, draw it.
  // Resolves how many entries longer it got. One at a time, because two sites
  // added in quick succession each read the list before the other was in it, and
  // the second one saved took the first one out again.
  let listChanges = Promise.resolve();
  function changeList(edit) {
    const run = listChanges.then(async () => {
      const before = await getList(storageKey);
      const after = edit(before);
      if (after.length !== before.length) await setList(storageKey, after);
      await refresh();
      return after.length - before.length;
    });
    listChanges = run.catch(() => {});
    return run;
  }

  async function add() {
    // Taken out of the box at once, so the next one can be typed while this is
    // being saved: a browser busy with block rules takes seconds over that, and
    // the two came out as one entry. Anything that stops it puts it back.
    const typed = String(input.value || "");
    input.value = "";
    const giveBack = (why) => {
      errorEl.textContent = why;
      if (!input.value) input.value = typed;
    };
    // Regex entries keep their case and slashes; normalize() is for literals.
    const raw = typed.trim();
    const isRegex = allowRegex && typeof KeywordPattern !== "undefined" && KeywordPattern.isRegexEntry(raw);
    const value = isRegex ? raw : normalize(typed);
    const error = await checkEntry(value);
    if (error) {
      giveBack(error);
      return;
    }
    errorEl.textContent = "";
    // Gate weakening adds (e.g. allowlisting a site) behind the PIN.
    if (gateAddAction && (await notYetListed([value])).length && !(await unlock(gateAddAction([value])))) {
      giveBack("");
      return;
    }
    // tidyList so this route and "Add all" agree: case-insensitive
    // de-duplication (adding "Example.com" when "example.com" is already there
    // is not a new entry) and a locale A-Z sort rather than raw code points,
    // which put every capital ahead of every lowercase letter.
    try {
      await changeList((list) => tidyList(list.concat([value])));
    } catch (err) {
      console.error("[Sieve] could not save a list:", err);
      giveBack(SWITCH_FAILED);
    }
  }

  async function remove(item) {
    // Gate weakening removes (e.g. un-blocking a site) behind the PIN.
    if (gateRemoveAction && !(await unlock(gateRemoveAction(item)))) return;
    const at = [...listEl.querySelectorAll(".remove")].findIndex((b) => b.dataset.item === item);
    errorEl.textContent = "";
    try {
      await changeList((list) => list.filter((x) => x !== item));
    } catch (err) {
      console.error("[Sieve] could not save a list:", err);
      errorEl.textContent = SWITCH_FAILED;
      return;
    }
    // The button that was pressed is gone. Go on from the entry that took its
    // place, or from the box when the list is empty.
    const left = listEl.querySelectorAll(".remove");
    (left[Math.min(Math.max(at, 0), left.length - 1)] || input).focus();
  }

  // Add many at once. Invalid lines are reported rather than silently dropped —
  // pasting 50 domains and being told "38 added" with no explanation of the
  // other 12 is worse than useless.
  async function addMany(rawEntries) {
    const accepted = [];
    const rejected = [];
    for (const raw of rawEntries) {
      const trimmed = String(raw || "").trim();
      const isRegex =
        allowRegex && typeof KeywordPattern !== "undefined" && KeywordPattern.isRegexEntry(trimmed);
      const value = isRegex ? trimmed : normalize(raw);
      if (value && !(await checkEntry(value))) accepted.push(value);
      else rejected.push(raw);
    }
    if (accepted.length === 0) {
      return { added: 0, duplicates: 0, rejected };
    }
    // One gate for the whole batch, not one prompt per entry. It names the ones
    // that are new.
    const fresh = gateAddAction ? await notYetListed(accepted) : [];
    if (fresh.length && !(await unlock(gateAddAction(fresh)))) {
      return { added: 0, duplicates: 0, rejected, cancelled: true };
    }
    const added = await changeList((list) => tidyList(list.concat(accepted)));
    return { added, duplicates: accepted.length - added, rejected };
  }

  // Build the paste/import/export panel next to this list's add row.
  function buildBulkPanel() {
    const addRow = input.closest(".add-row") || input.parentNode;
    if (!addRow || !addRow.parentNode) return;

    const details = document.createElement("details");
    details.className = "bulk";

    const summary = document.createElement("summary");
    summary.textContent = "Paste a list, import or export";
    details.appendChild(summary);

    const textarea = document.createElement("textarea");
    textarea.className = "input bulk-text";
    // A list pasted in here goes through exactly the same validation a typed
    // entry does, so the box says what it will accept rather than leaving the
    // user to discover it one rejected line at a time.
    textarea.placeholder = bulkHint || "One per line, or paste a whole list here";
    textarea.setAttribute("aria-label", "Entries to add, one per line");
    // Tall enough to show the whole hint: a placeholder that lists the accepted
    // forms is no use if the box clips the last two of them.
    textarea.rows = Math.max(6, textarea.placeholder.split("\n").length);
    details.appendChild(textarea);

    const row = document.createElement("div");
    row.className = "add-row bulk-actions";

    const addAllBtn = document.createElement("button");
    addAllBtn.className = "btn btn-primary";
    addAllBtn.textContent = "Add all";

    const importBtn = document.createElement("button");
    importBtn.className = "btn";
    importBtn.textContent = "Import";

    const exportBtn = document.createElement("button");
    exportBtn.className = "btn";
    exportBtn.textContent = "Export";

    const fileInput = document.createElement("input");
    fileInput.type = "file";
    fileInput.accept = ".csv,.txt,text/csv,text/plain";
    fileInput.hidden = true;

    row.append(addAllBtn, importBtn, exportBtn, fileInput);
    details.appendChild(row);

    const status = document.createElement("p");
    status.className = "hint bulk-status";
    status.setAttribute("role", "status");
    details.appendChild(status);

    addRow.parentNode.insertBefore(details, addRow.nextSibling);

    addAllBtn.addEventListener("click", async () => {
      const entries = parseEntryList(textarea.value);
      if (entries.length === 0) {
        status.textContent = "Nothing to add — paste some entries first.";
        return;
      }
      let result;
      try {
        result = await addMany(entries);
      } catch (err) {
        console.error("[Sieve] could not save a list:", err);
        status.textContent = SWITCH_FAILED;
        return;
      }
      if (result.cancelled) {
        status.textContent = "Cancelled — nothing was added.";
        return;
      }
      const parts = [`Added ${result.added}`];
      if (result.duplicates > 0) parts.push(`${result.duplicates} already in your list`);
      if (result.rejected.length > 0) {
        const sample = result.rejected.slice(0, 3).join(", ");
        parts.push(
          `${result.rejected.length} skipped as invalid (${sample}${result.rejected.length > 3 ? "…" : ""})`
        );
      }
      status.textContent = parts.join(" · ");
      if (result.added > 0) textarea.value = "";
    });

    // Import fills the box rather than writing straight to storage: the entries
    // are visible before they take effect, and "Add all" still applies the same
    // validation and PIN gate a typed entry would.
    importBtn.addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      try {
        if (typeof file.size === "number" && file.size > MAX_IMPORT_BYTES) {
          status.textContent = "That file is too large (max 1 MB).";
          return;
        }
        const text = await file.text();
        const imported = parseEntryList(text);
        if (imported.length === 0) {
          status.textContent = "No entries found in that file.";
          return;
        }
        const merged = tidyList(parseEntryList(textarea.value).concat(imported));
        textarea.value = merged.join("\n");
        status.textContent = `Loaded ${imported.length} from the file — review, then Add all.`;
      } catch (err) {
        console.error("[Sieve] list import failed:", err);
        status.textContent = "Could not read that file.";
      } finally {
        e.target.value = ""; // allow re-importing the same file
      }
    });

    exportBtn.addEventListener("click", async () => {
      const list = await getList(storageKey);
      if (list.length === 0) {
        status.textContent = "Nothing to export yet.";
        return;
      }
      const date = new Date().toISOString().split("T")[0];
      downloadTextFile(`sieve-${storageKey}-${date}.csv`, serializeEntryList(list));
      status.textContent = `Exported ${list.length}.`;
    });
  }

  addBtn.addEventListener("click", add);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") add();
  });
  listEl.addEventListener("click", (e) => {
    if (e.target.classList.contains("remove")) remove(e.target.dataset.item);
  });
  buildBulkPanel();

  // Initial paint comes from the page's one batched snapshot — no extra storage
  // read here. The add/remove handlers still re-read (via refresh) on their own.
  show(initialItems);
  followKey(storageKey, show); // e.g. a site allowed from the block page
}

// --- single-value controls (radio group, checkbox) ----------------------

function setupRadioGroup(name, storageKey, currentValue) {
  const radios = document.querySelectorAll(`input[name="${name}"]`);
  const check = (value) => radios.forEach((radio) => (radio.checked = radio.value === value));
  radios.forEach((radio) => {
    radio.addEventListener("change", () => {
      if (radio.checked) chrome.storage.local.set({ [storageKey]: radio.value });
    });
  });
  check(currentValue);
  followKey(storageKey, check);
}

// A radio group that runs from weaker to stronger (`order`). Moving down it
// weakens protection, so it goes through the lock under the name actionFor()
// gives that level; moving up is free.
function setupLadder(name, storageKey, order, currentValue, actionFor) {
  const radios = document.querySelectorAll(`input[name="${name}"]`);
  const known = (value) => (order.includes(value) ? value : optionsDefaults()[storageKey]);
  let current = known(currentValue);

  function check(value) {
    radios.forEach((radio) => {
      radio.checked = radio.value === value;
    });
  }

  radios.forEach((radio) => {
    radio.addEventListener("change", async () => {
      if (!radio.checked) return;
      const next = radio.value;
      const weaker = order.indexOf(next) < order.indexOf(current);
      if (weaker && !(await SieveGuardian.confirmUnlock(actionFor(next)))) {
        check(current);
        return;
      }
      current = next;
      chrome.storage.local.set({ [storageKey]: next });
    });
  });
  check(current);
  followKey(storageKey, (value) => {
    current = known(value);
    check(current);
  });
}

// Appearance: match the system, or always light or dark. Not a protection, so
// no Guardian gate. common/theme.js does the work; this keeps the radios and
// the "now dark" hint beside "Match my system" honest.
function setupAppearance(store) {
  const T = window.SieveTheme;
  const radios = document.querySelectorAll('input[name="uiTheme"]');
  const systemHint = document.getElementById("ui-theme-system");
  if (!T || radios.length === 0) return;

  function check(theme) {
    radios.forEach((radio) => {
      radio.checked = radio.value === theme;
    });
  }

  const dark = window.matchMedia("(prefers-color-scheme: dark)");
  function showSystem() {
    if (systemHint) systemHint.textContent = dark.matches ? "now dark" : "now light";
  }
  dark.addEventListener("change", showSystem);
  showSystem();

  radios.forEach((radio) => {
    radio.addEventListener("change", () => {
      if (radio.checked) T.save(radio.value);
    });
  });
  // Changed in another settings window: follow it.
  T.onChange(check);

  check(T.normalize(store.uiTheme));
}

// Christmas: snow and lights, by themselves from 1 December to 1 January
// (common/season.js; common/christmas.js draws them). The switch shows whether
// it is on now: off before December unless switched on, on through it unless
// switched off. Only how pages look, so no Guardian gate, as for the theme.
// The localStorage copy lets the popup and the blocked page make room for the
// lights in their first paint, as the theme's copy does.
function setupChristmas(store) {
  const S = window.SieveSeason;
  const toggle = document.getElementById("christmas-toggle");
  if (!S || !toggle) return;
  let choice = S.normalize(store[S.KEY]);
  const show = () => {
    toggle.checked = S.isOn(choice, new Date());
  };
  toggle.addEventListener("change", () => {
    choice = S.choose(toggle.checked, new Date());
    try {
      if (choice) localStorage.setItem(S.CACHE_KEY, JSON.stringify(choice));
      else localStorage.removeItem(S.CACHE_KEY);
    } catch {
      /* storage blocked — each page then waits for chrome.storage */
    }
    chrome.storage.local.set({ [S.KEY]: choice });
  });
  // Turned off from the popup, or in another settings window: follow it.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes[S.KEY]) return;
    choice = S.normalize(changes[S.KEY].newValue);
    show();
  });
  // It comes on by itself at midnight on 1 December, page open or not.
  setInterval(show, 60000);
  show();
}

// `actionName`, when given, marks this as a protection switch: turning it OFF
// goes through the Guardian gate (asks for the PIN when one is set).
function setupCheckbox(id, storageKey, currentValue, actionName) {
  const save = (on) => chrome.storage.local.set({ [storageKey]: on });
  wireSwitch(document.getElementById(id), storageKey, currentValue, actionName, save);
}

// Everything a switch does: show its state, ask the lock before going OFF, save,
// go back and say so if saving fails, and follow the key when something else
// changes it. `onShow` is for what hangs off the switch, such as the ones under it.
function wireSwitch(el, storageKey, currentValue, actionName, save, onShow = () => {}) {
  const show = (on) => {
    el.checked = !!on;
    onShow(!!on);
  };
  el.addEventListener("change", async () => {
    // Read before the lock asks: a change from elsewhere can move the switch
    // while its dialog is open.
    const on = el.checked;
    if (actionName && !(await SieveGuardian.gateToggleOff(el, actionName))) return;
    show(on);
    if (!(await saveSwitch(el, on, save))) onShow(el.checked);
  });
  show(currentValue);
  followKey(storageKey, show);
}

const SWITCH_FAILED = "That didn't go through, so nothing changed. Try again.";

// Save a switch's new state. If that fails, the switch goes back to where it
// was and its row says so. Resolves whether it was saved.
async function saveSwitch(el, on, save) {
  showSwitchProblem(el, "");
  try {
    await save(on);
    return true;
  } catch (err) {
    console.error("[Sieve] could not save a setting:", err);
    if (el.checked === on) el.checked = !on;
    showSwitchProblem(el, SWITCH_FAILED);
    return false;
  }
}

// One line under a switch's description; "" clears it.
function showSwitchProblem(el, text) {
  const row = el.closest(".switch-row");
  const box = row && row.querySelector(".switch-label");
  if (!box) return;
  let note = box.querySelector(".error");
  if (!note) {
    if (!text) return;
    note = svEl("span", "error");
    note.setAttribute("role", "alert");
    box.append(note);
  }
  note.textContent = text;
}

// Ask the service worker to switch a module on or off. It saves the setting
// first and applies it second, so when it reports a failure the setting is put
// back as well: what is saved, shown and enforced should be the same thing.
async function setModuleState(key, enabled) {
  let reply;
  try {
    reply = await chrome.runtime.sendMessage({ type: SET_MODULE_STATE, key, enabled });
  } catch (err) {
    reply = { error: String((err && err.message) || err) };
  }
  if (reply && reply.ok) return;
  const stored = await chrome.storage.local.get(key);
  if (stored[key] === enabled) await chrome.storage.local.set({ [key]: !enabled });
  throw new Error(`${key}: ${(reply && reply.error) || "no answer from the service worker"}`);
}

// --- wire everything up ---------------------------------------------------

// Every storage key the page reads on load, with its default. We fetch them all
// in ONE chrome.storage.local.get below instead of letting each control do its
// own round-trip. The page used to fire ~25 separate reads (several chained
// sequentially), which is what made refreshing feel slow and made the toggles
// visibly flip on one group at a time. Built at call time (not at module load)
// because it references DARK_PATTERN_TYPES, which is declared further down.
function optionsDefaults() {
  const d = {
    // Module master switches — the same keys and defaults the toolbar popup
    // uses (popup/popup.js), so the two surfaces always agree.
    badLanguageEnabled: true,
    gamblingEnabled: true,
    toxicHiderEnabled: true,
    doomscrollEnabled: false,
    popupHijackEnabled: false,
    // Bad Language Filter
    replacementStyle: "blanks",
    familySafe: false,
    customWords: [],
    // Gambling Blocker — opt-in prediction-markets sub-toggle
    predictionMarketEnabled: false,
    // URL Shortener Resolver — advanced setting, default ON
    urlShortenerResolverEnabled: true,
    // Global "Blocked sites" + "Allowlist"
    customBlocks: [],
    allowlist: [],
    // Financial Protection
    fpScamEnabled: false,
    fpTradingEnabled: false,
    fpMlmEnabled: false,
    fpScamListUpdatedAt: 0,
    fpScamListCount: 0,
    // Safety Shield toggles
    ssPiracyEnabled: false,
    ssSafetyEnabled: false,
    ssCryptojackingEnabled: false,
    ssAiSlopEnabled: false,
    ssFraudEnabled: false,
    ssGoreShockEnabled: false,
    ssDatingEnabled: false,
    // Game Blocker — four independent groups, all opt-in
    ssGamePortalsEnabled: false,
    ssGameStoresEnabled: false,
    ssGamePlatformsEnabled: false,
    ssGameStreamingEnabled: false,
    // AI Blocker — three independent groups, all opt-in
    ssAiChatbotsEnabled: false,
    ssAiWritingEnabled: false,
    ssAiCompanionsEnabled: false,
    // Ad Blocker (BETA) — independent opt-in mechanisms behind one switch
    ssAdNetworkEnabled: false,
    ssYouTubeAdsEnabled: false,
    // Set by content/youtube-ads-bridge.js while YouTube's video ads are being
    // fast-forwarded instead of removed: { since, until, reason }.
    ssYouTubeAdsFallback: null,
    ssFacebookAdsEnabled: false,
    ssAntiAdblockEnabled: false,
    ssAdSlotCollapseEnabled: false,
    ssFloatVideoEnabled: false,
    // Safety Shield "last updated" meta
    ssPiracyUpdatedAt: 0, ssPiracyCount: 0,
    ssPhishingUpdatedAt: 0, ssPhishingCount: 0,
    ssMalwareUpdatedAt: 0, ssMalwareCount: 0,
    ssCryptojackingUpdatedAt: 0, ssCryptojackingCount: 0,
    ssAiSlopUpdatedAt: 0, ssAiSlopCount: 0,
    ssFraudUpdatedAt: 0, ssFraudCount: 0,
    // Toxic Comment Hider
    toxicSensitivity: "moderate",
    toxicCustomWords: [],
    toxicModelEnabled: false,
    toxicModelReady: false,
    toxicSiteToggles: {},
    // Doomscroll Stopper
    doomscrollSites: {},
    doomscrollStats: {},
    doomscrollCustomSites: [],
    // Its countdown bubble — on by default, see content/doomscroll.js.
    doomscrollCountdown: true,
    doomscrollCountdownCorner: "bottom-left",
    doomscrollCountdownSize: "medium",
    // Site Cleanup — per-site page surgery, e.g. { youtube: { enabled, … } }
    siteCleanup: {},
    // Guardian — presence of a hash means a PIN is set
    guardianPinHash: "",
    // Cool-off — the wait in hours (0 = off); see common/cooloff.js
    cooloffConfig: { hours: 0 },
    // Appearance — "auto" | "light" | "dark", dark until chosen; see common/theme.js
    uiTheme: "dark",
    // Christmas — null follows the calendar (1 December to 1 January), or a
    // choice forced for one Christmas, { on, season }; see common/season.js
    uiChristmas: null,
    // Search Result Filter — rules carry their own colour; see setupSearchFilter
    searchFilterEnabled: false,
    searchFilterRules: [],
    searchFilterColors: [],
    searchFilterHideBlocked: true,
    searchFilterHideCount: false,
    // Subscribed lists' metadata only; each list's rules live under their own
    // key, which this page never reads (background/search-filter-subscriptions.js).
    searchFilterSubscriptions: [],
    // Dark Pattern Blocker — master + cookie-autoreject tally (per-type keys added below)
    darkPatternsEnabled: true,
    cookieAutoRejectStats: null,
    // How firmly it answers what it finds; see the ladder in content/dark-patterns.js
    tellsStrictness: "balanced",
    // Usage Insights — opt-in screen-time tracking, and how long to keep it
    usageEnabled: false,
    usageRetentionDays: 30,
    // What's New — version whose release notes the user has already seen
    seenWhatsNewVersion: "",
    // Warden band on the Overview — folded to its one-line bar by the ×
    wardenFolded: false,
    // On X, the maker's social account, under Warden — folded the same way
    xNoteFolded: false,
    // The Seal (common/seal.js), and Sieve Pro: the licence (common/pro.js),
    // the urge screen and streaks (pro/streaks.js), and the note about a
    // voice message (pro/voice.js). The urge screen's photo has its own key,
    // read separately, and the sound lives in IndexedDB, so this batch never
    // carries an image or a recording.
    proLicence: null,
    proSeal: null,
    proUrge: {},
    proHabits: {},
    habitAttempts: {},
    proVoice: null,
    // Plans, things to do instead, and the heads-up (pro/coach.js).
    proPlans: null,
    proInstead: null,
    proHeadsUp: null,
    // Your popup: its lead and its arrangement (pro/popup.js).
    proPopup: null,
  };
  for (const t of DARK_PATTERN_TYPES) {
    d[t.key] = t.default !== undefined ? t.default : true;
  }
  return d;
}

document.addEventListener("DOMContentLoaded", async () => {
  // A full-screen "Loading…" veil (shown by the `preload` class on <html>) covers
  // the page until the saved state is read and applied — so on refresh the user
  // sees a clean loading state, never the momentary all-toggles-off default.
  const startedAt = performance.now();

  let store;
  try {
    // One batched read for the whole page (down from ~25 separate reads).
    store = await chrome.storage.local.get(optionsDefaults());
  } catch (err) {
    console.error("[Sieve] options: could not read settings — showing defaults.", err);
    store = optionsDefaults();
  }
  const readMs = Math.round(performance.now() - startedAt);

  try {
    await applyStoredSettings(store);
  } catch (err) {
    console.error("[Sieve] options: failed while applying settings.", err);
  } finally {
    // Reveal the page no matter what — never leave the veil stuck. State above was
    // applied with transitions disabled (preload), so nothing visibly flips on.
    requestAnimationFrame(() => document.documentElement.classList.remove("preload"));
    enhanceSwitchRows(); // name every switch by its row, and make the row clickable
    const nav = setupNav(); // one section per view, routed by the URL hash
    SieveFinder.setup(nav); // "Find a setting" (Ctrl K) across every section; finder.js
    // How long the load actually took — if it's still slow, the `read` figure
    // tells us whether chrome.storage.local is the bottleneck.
    console.debug(`[Sieve] options ready in ${Math.round(performance.now() - startedAt)}ms (settings read ${readMs}ms).`);
  }
});

function setupBadLanguage(store) {
  setupRadioGroup("replacementStyle", "replacementStyle", store.replacementStyle);
  setupCheckbox("family-safe", "familySafe", store.familySafe, "Turn off Family-Safe mode");
  setupSection({
    storageKey: "customWords",
    inputId: "word-input",
    addBtnId: "word-add",
    listId: "word-list",
    errorId: "word-error",
    normalize: normalizeWord,
    validate: isValidWord,
    invalidMsg: "Enter a single word (letters only), or a pattern like /w[o0]rd/.",
    initialItems: store.customWords,
    // Word lists accept /regex/ entries; the site lists cannot, because their
    // blocking runs through declarativeNetRequest.
    allowRegex: true,
    gateRemoveAction: (word) => `Stop masking “${word}”`,
  });
}

// Global "Blocked sites" + "Allowlist" — both apply to EVERY blocker.
function setupBlockedSites(store) {
  setupSection({
    storageKey: "customBlocks",
    inputId: "block-input",
    addBtnId: "block-add",
    listId: "block-list",
    errorId: "block-error",
    normalize: normalizeBlockEntry,
    // Five forms, not one, so the section asks KeywordPattern instead of a
    // shape test — and reports the reason a line was refused.
    checkValue: checkBlockEntry,
    validate: () => true,
    invalidMsg: "",
    tidy: KeywordPattern.tidyListEntries, // keeps a note above the entries it heads
    bulkHint:
      "One entry per line — any of the forms above:\n" +
      "example.com\n" +
      "*.example.com\n" +
      "example.com/adult/*\n" +
      ".xyz\n" +
      "/example\\.(net|org)/\n" +
      "title/Example Domain/\n" +
      "# a note, ignored when matching",
    initialItems: store.customBlocks,
    // Un-blocking a site weakens protection → gate. Adding a block strengthens it.
    gateRemoveAction: (entry) => `Remove ${entry} from your Blocked list`,
    gateCritical: true,
  });
}

function setupAllowlist(store) {
  setupSection({
    storageKey: "allowlist",
    inputId: "allow-input",
    addBtnId: "allow-add",
    listId: "allow-list",
    errorId: "allow-error",
    normalize: normalizeDomain,
    validate: isValidDomain,
    invalidMsg: "Please enter a valid domain (e.g. example.com).",
    initialItems: store.allowlist,
    // Allowlisting a site bypasses every blocker → weakens protection → gate.
    gateAddAction: allowAction,
    gateCritical: true,
  });
}

// Apply every control's state from the one batched snapshot, then wire its
// change/onChanged listeners. Each helper reads only from `store` — no further
// storage round-trips — so this runs synchronously except for the Doomscroll
// site list, which comes from a small bundled JSON file.
async function applyStoredSettings(store) {
  // Each part on its own. A value in storage that one of them cannot read used
  // to stop everything after it, and that included the locks: Guardian, the
  // cool-off and the Seal sat there unwired.
  const part = async (setup, ...args) => {
    try {
      await setup(...args);
    } catch (err) {
      console.error(`[Sieve] options: ${setup.name} failed.`, err);
    }
  };

  // Each module's own on/off switch — until now only in the toolbar popup.
  part(setupModuleMasters, store);
  part(setupBadLanguage, store);

  // Gambling Blocker — second, opt-in (default OFF) sub-toggle. Writes
  // predictionMarketEnabled; the service worker watches that key. Turning it OFF
  // weakens protection, so it goes through the Guardian PIN gate.
  part(setupCheckbox, "prediction-market-toggle", "predictionMarketEnabled", store.predictionMarketEnabled, "Turn off Prediction-markets blocking");

  part(setupBlockedSites, store);
  part(setupAllowlist, store);

  // Remaining sections all read from the snapshot only, so they apply state
  // synchronously too (each still wires its own change/onChanged listeners).
  part(setupFinancialProtection, store); // Phase 5 — scam + trading + mlm opt-in toggles
  part(setupSafetyShield, store);        // piracy + malware/phishing + … opt-in toggles
  part(setupGameBlocker, store);         // game portals/stores/platforms/streaming toggles
  part(setupAiBlocker, store);           // AI chatbots / writing & homework / companions toggles
  part(setupAdTrackerBlocker, store);    // Ads (BETA) — bundled ad-network tier + page clean-up

  // URL Shortener Resolver — advanced setting, default ON. Turning it OFF
  // weakens protection, so it goes through the Guardian PIN gate like other
  // protection toggles.
  part(setupCheckbox, "url-shortener-resolver-toggle", "urlShortenerResolverEnabled", store.urlShortenerResolverEnabled, "Turn off URL Shortener Resolver");
  part(setupAppearance, store);          // light / dark / match the system
  part(setupChristmas, store);           // snow and lights, 1 December to 1 January

  part(setupSearchFilter, store);        // hide / colour-code search results
  part(setupWhatsNew, store);            // release notes bundled with the extension
  part(setupSiteCleanup, store);         // per-site page cleanup (YouTube)
  part(setupToxicHider, store);          // Module 4A
  part(setupGuardian, store);            // self-lock PIN status panel
  part(setupAccessCode);                 // optional second layer over that PIN
  part(setupCooloff, store);             // a wait before any weakening change unlocks
  part(setupSeal, store);                // lock protection until a date (free)
  part(setupPro, store);                 // Sieve Pro: licence, urge screen, streaks
  part(setupDarkPatterns, store);        // Module 3A — relocated from the popup
  part(setupToxicSites, store);          // per-site toggles — relocated from the popup

  // The maker's Christmas note above it, until New Year's Day; after setupPro,
  // which decides whether there is a Supporter page to point at.
  part(setupHoliday);

  // Warden — the pine band at the top of the Overview, and its Product Hunt row.
  part(setupWarden, store);
  part(setupWardenLaunch);

  // On X — the maker's social account, under Warden.
  part(setupXNote, store);

  // Protection Dashboard — today / week stats from the shared stats store.
  await part(setupDashboard, store);

  // Usage Insights — the screen-time report. Its chart drawing lives in its own
  // module, loaded on demand like the shared stats store above.
  await part(setupUsageSection, store);

  // Doomscroll needs the bundled site list (a fast, local fetch).
  await part(setupDoomscroll, store);

  // Announcement — the sidebar note, fetched from the repo over the network.
  // Fire-and-forget so a slow/failed fetch never delays revealing the page.
  part(setupAnnouncement);
}

// ===========================================================================
// Navigation — one section per view.
//
// The page used to be a single scroll of eleven sections, over a thousand
// lines long, with a scroll-spy keeping the sidebar in step. Now each section
// is its own view and the URL hash says which: #section-blocking opens Site
// blocking, and a hash that names something INSIDE a section (#allowlist)
// opens that section and brings the thing into view. So every in-page link,
// the back button and a bookmarked URL all work with no extra wiring.
// (Inline page scripts are blocked by the extension CSP, so this lives here.)
// ===========================================================================

function setupNav() {
  const main = document.getElementById("main");
  const sections = Array.from(document.querySelectorAll("main > .section"));
  const links = Array.from(document.querySelectorAll(".nav-link[data-target]"));
  if (!sections.length) return null;

  const baseTitle = document.title;
  const strip = window.matchMedia("(max-width: 880px)");
  let current = null;
  let linkFrom = null; // the section an in-page link was followed from

  const sectionFor = (el) => (el ? (el.classList.contains("section") ? el : el.closest(".section")) : null);

  // A brief mark on whatever a link or the finder brought you to.
  function locate(el) {
    el.classList.remove("is-located");
    void el.offsetWidth; // restart the animation if it is already running
    el.classList.add("is-located");
    setTimeout(() => el.classList.remove("is-located"), 1900);
  }

  function focusQuietly(el) {
    if (!el) return;
    if (!el.hasAttribute("tabindex")) el.setAttribute("tabindex", "-1");
    el.focus({ preventScroll: true });
  }

  function show(section, target) {
    // Where the reader is coming from. Following a "#…" link resets focus to
    // the body before hashchange fires, so the click handler below records
    // the link's section; anything else still focused is read here, before it
    // is hidden and loses focus too.
    const focusedBefore = document.activeElement;
    const leavingFrom =
      linkFrom || (focusedBefore && focusedBefore !== document.body ? focusedBefore.closest(".section") : null);
    linkFrom = null;
    if (section !== current) {
      for (const s of sections) s.hidden = s !== section;
      current = section;
      for (const link of links) {
        const on = link.dataset.target === section.id;
        link.classList.toggle("active", on);
        if (on) link.setAttribute("aria-current", "page");
        else link.removeAttribute("aria-current");
      }
      const heading = section.querySelector(".section-title");
      document.title = heading ? `${heading.textContent.trim()} — Sieve` : baseTitle;
      window.scrollTo(0, 0);
      // On a narrow window the index is a scrolling strip; keep the current
      // tab in view rather than leaving it scrolled off to one side.
      const active = links.find((l) => l.classList.contains("active"));
      if (active && strip.matches) active.scrollIntoView({ block: "nearest", inline: "center" });
    }

    if (target && target !== section) {
      // Anything inside a closed disclosure has to be opened to be seen.
      for (let n = target.parentElement; n && n !== section; n = n.parentElement) {
        if (n.tagName === "DETAILS") n.open = true;
      }
      requestAnimationFrame(() => {
        target.scrollIntoView({ block: "center" });
        locate(target);
      });
    } else if (target === section) {
      window.scrollTo(0, 0);
    }

    // A link inside a section that just closed would leave focus nowhere;
    // put it where the reader now is. (On first load nothing is focused and
    // nothing should be — the page simply opens.)
    if (leavingFrom && leavingFrom !== section) {
      focusQuietly(target && target !== section ? target : section.querySelector(".section-title") || main);
    }
  }

  function route() {
    // Not a place: it asks for the finder (finder.js), over whatever is open.
    if (location.hash === SieveFinder.HASH && current) return;
    let target = null;
    try {
      const id = decodeURIComponent(location.hash.slice(1));
      target = id ? document.getElementById(id) : null;
    } catch (_) {
      target = null; // a malformed hash just opens the first section
    }
    const section = sectionFor(target) || sections[0];
    show(section, sectionFor(target) ? target : null);
  }

  window.addEventListener("hashchange", route);

  // Following a link to where you already are does not change the hash, so no
  // hashchange fires; route it by hand so it still scrolls and marks.
  document.addEventListener("click", (e) => {
    const a = e.target.closest && e.target.closest('a[href^="#"]');
    if (!a) return;
    // "Skip to settings" is about focus, not a place: #main holds every section,
    // so routing it opened the first one, whichever you were reading.
    if (a.hash === "#main") {
      e.preventDefault();
      main.focus();
      return;
    }
    linkFrom = a.closest(".section"); // null for the sidebar, which stays put
    if (a.getAttribute("href") !== location.hash || !location.hash) return;
    e.preventDefault();
    route();
  });

  route();

  return {
    currentId: () => current.id,
    // Open the section an element lives in and bring the element into view.
    // Pushes a history entry, so Back returns to where the reader was.
    goTo(el) {
      const section = sectionFor(el);
      if (!section) return;
      if (location.hash !== `#${section.id}`) history.pushState(null, "", `#${section.id}`);
      show(section, el === section ? null : el);
      focusQuietly(
        el === section
          ? section.querySelector(".section-title")
          : el.querySelector(".switch input, input, select, button") || el
      );
    },
  };
}

// ===========================================================================
// Switch rows — name each switch by its row.
//
// A row is a label and a description beside a switch, but the checkbox inside
// the switch had no text of its own, so a screen reader announced every one
// of the sixty-odd switches on this page as just "checkbox". This gives each
// one its row's label as its name and the description as its description,
// marks it as a switch, and makes the label text a hit target too — a larger
// one than the switch itself. Run once after every row (including the ones
// options.js builds) is on the page; rows already done are skipped.
// ===========================================================================

let switchRowSeq = 0;

function enhanceSwitchRows(root = document) {
  for (const row of root.querySelectorAll(".switch-row")) {
    if (row.dataset.enhanced) continue;
    const input = row.querySelector(".switch input");
    const labelBox = row.querySelector(".switch-label");
    const label = labelBox && labelBox.querySelector(".label");
    if (!input || !label) continue;
    row.dataset.enhanced = "1";

    const seq = ++switchRowSeq;
    if (!label.id) label.id = `switch-label-${seq}`;
    input.setAttribute("aria-labelledby", label.id);
    input.setAttribute("role", "switch");

    const described = Array.from(labelBox.querySelectorAll(".description, .meta")).map((d, i) => {
      if (!d.id) d.id = `switch-desc-${seq}-${i}`;
      return d.id;
    });
    if (described.length) input.setAttribute("aria-describedby", described.join(" "));

    labelBox.classList.add("is-clickable");
    labelBox.addEventListener("click", (e) => {
      if (e.target.closest("a, button, input, select, textarea")) return;
      if (input.disabled) return;
      input.click(); // fires change, so the Guardian gate runs exactly as for the switch
    });
  }
}

// ===========================================================================
// Module master switches. Five modules — Bad Language, Gambling, Toxic
// Comments, Doomscroll, Popup Hijack — could only be switched on or off from
// the toolbar popup, so their sections here showed settings with no way to
// tell whether the module was running at all. Same key, same message, same
// Guardian gate as the popup, and each follows the other live.
// ===========================================================================

const MODULE_MASTERS = [
  { id: "gambling-master-toggle", key: "gamblingEnabled", name: "the Gambling Blocker" },
  { id: "bad-language-master-toggle", key: "badLanguageEnabled", name: "the Bad Language Filter" },
  { id: "toxic-hider-master-toggle", key: "toxicHiderEnabled", name: "the Toxic Comment Hider" },
  { id: "doomscroll-master-toggle", key: "doomscrollEnabled", name: "the Doomscroll Stopper" },
  { id: "popup-hijack-master-toggle", key: "popupHijackEnabled", name: "the Popup & Click Hijack Blocker" },
];

function setupModuleMasters(store) {
  for (const m of MODULE_MASTERS) {
    const el = document.getElementById(m.id);
    if (!el) continue;
    wireSwitch(el, m.key, store[m.key], `Turn off ${m.name}`, (on) => setModuleState(m.key, on));
  }
}

// ===========================================================================
// What's New — the release notes themselves live in common/changelog.js and
// are rendered by pages/release-notes.html. All this page owns is the sidebar
// card that opens them: it names the version, says how many entries those
// notes carry, and wears a New badge until they have been looked at.
// ===========================================================================

function setupWhatsNew(store) {
  const link = document.getElementById("whatsnew-link");
  if (!link) return;

  const current = chrome.runtime.getManifest().version;
  const releases = typeof SIEVE_CHANGELOG !== "undefined" ? SIEVE_CHANGELOG : [];

  // The notes for the version actually running, falling back to the newest
  // entry so an unreleased entry still describes the card during development.
  const release = releases.find((r) => r.version === current) || releases[0];
  const sub = document.getElementById("whatsnew-sub");
  if (sub && release) {
    const count = release.items.length;
    sub.textContent = `v${release.version} — ${count} ${count === 1 ? "change" : "changes"}`;
  }

  const pill = document.getElementById("whatsnew-pill");
  const unread = store.seenWhatsNewVersion !== current;
  if (pill) pill.hidden = !unread;
  if (unread) link.classList.add("is-unread");

  // Opening the page counts as reading them; the page records this too, for
  // when it is reached some other way.
  link.addEventListener("click", () => {
    if (pill) pill.hidden = true;
    link.classList.remove("is-unread");
    chrome.storage.local.set({ seenWhatsNewVersion: current });
  });
}

// Small element helper — mirrors dsEl() in the Doomscroll section.
function svEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

// ===========================================================================
// Site Cleanup — hide parts of a site you still want to use. Each site is a
// card of grouped switches; a per-site content script turns them into classes
// on <html> and that site's stylesheet does the hiding (content/site-cleanup.js
// + youtube-clean.css, content/google-clean.js + google-clean.css).
//
// Everything defaults to OFF: switching one on strengthens protection (free),
// switching it off weakens it (Guardian PIN gate), same as every other module.
// Settings live under ONE nested key so more sites don't mean dozens of new
// storage keys: siteCleanup: { youtube: { enabled, hideShorts, … }, google: { … } }
// ===========================================================================

const SITE_CLEANUP_SITES = [
  {
    id: "youtube",
    name: "YouTube",
    masterLabel: "Clean up YouTube",
    masterDesc: "Master switch for everything below",
    groups: [
      {
        title: "Feeds & pages",
        items: [
          { key: "hideHome", label: "Hide home feed", find: "homepage front page", desc: "Empties the home page — search and subscriptions still work" },
          { key: "hideShorts", label: "Hide Shorts", find: "reels vertical", desc: "Removes Shorts shelves and the sidebar entry; a Shorts link opens in the normal player instead of the swipe feed" },
          { key: "hideSubscriptions", label: "Hide Subscriptions", desc: "Empties the Subscriptions feed and removes its sidebar entry" },
          { key: "hideMixes", label: "Hide mixes & radio playlists", desc: "Drops the auto-generated endless playlists from results and recommendations" },
          { key: "hideSearchExtras", label: "Hide search filler", desc: "Removes “People also search for” and “Related to your search” from results" },
          { key: "hideSearchSuggestions", label: "Hide search suggestions", find: "autocomplete", desc: "Drops the dropdown under the search box, and stops YouTube being asked for it — nothing you type is sent off to have a list built from your history. Typing and searching work as normal" },
        ],
      },
      {
        title: "Restricted Mode",
        items: [
          { key: "restrictedMode", label: "Turn on Restricted Mode", desc: "YouTube's own filter for mature videos, signed in or out, and locked: YouTube's menu says your network administrator turned it on, and its switch there can't be used. Comments are hidden while it's on", shadowedBy: "restrictedModeStrict" },
          { key: "restrictedModeStrict", label: "Make it strict", desc: "Google's stricter level: fewer videos get through. Covers the switch above" },
        ],
      },
      {
        title: "Sidebar",
        items: [
          { key: "hideExplore", label: "Hide Explore", desc: "Removes the Explore section — Music, Movies, Gaming, News, Sports and the rest" },
          { key: "hideSigninPromo", label: "Hide the sign-in prompt", desc: "Removes the “Sign in to like videos, comment, and subscribe” box you see when signed out. The Sign in button in the top bar stays" },
          { key: "hideMoreFromYouTube", label: "Hide “More from YouTube”", desc: "Removes the links to YouTube Premium, Music, Kids and Studio" },
          { key: "hideSidebarFooter", label: "Hide the sidebar footer", desc: "Removes the About, Press, Copyright, Terms and Privacy links at the bottom" },
        ],
      },
      {
        title: "On a video page",
        items: [
          { key: "hideRecommended", label: "Hide recommended videos", find: "suggested related sidebar", desc: "Clears the up-next list beside a video. Live chat and playlists stay" },
          { key: "hideComments", label: "Hide comments", desc: "Hides the comment section entirely — the Toxic Comment Hider then skips YouTube, since there's nothing left to read" },
          { key: "hideDescription", label: "Hide the description", desc: "Leaves just the video and its title" },
          { key: "hideChannelInfo", label: "Hide the channel row", desc: "Removes the avatar, channel name and subscribe button under the video" },
          { key: "hideActionButtons", label: "Hide the action buttons", find: "likes", desc: "Removes the like, dislike, share and save row" },
          { key: "hideLiveChat", label: "Hide live chat", desc: "Collapses the chat panel on live streams and premieres" },
          { key: "hideMerch", label: "Hide merch & tickets", desc: "Removes merchandise, ticket and offer shelves" },
        ],
      },
      {
        title: "In the player",
        items: [
          { key: "disableEndCards", label: "Hide end cards", find: "end screen", desc: "Removes the video suggestions laid over the last seconds of a video, and the wall of them once it ends. The “Up next” countdown belongs to autoplay — turn that off below" },
          { key: "hideInfoCards", label: "Hide info cards", desc: "Removes the “i” teaser and its pop-out panel during playback" },
          { key: "disableAutoplay", label: "Turn off autoplay", find: "auto play next", desc: "Flips YouTube's own autoplay switch off when a video opens. Depends on YouTube's player controls, so it's the one setting here that can break when YouTube changes" },
        ],
      },
      {
        title: "Appearance",
        items: [
          { key: "hideThumbnails", label: "Hide thumbnails", desc: "Blanks video thumbnails; titles stay readable. Channel avatars are left alone" },
          { key: "blurThumbnails", label: "Blur thumbnails", desc: "A softer alternative to hiding them", shadowedBy: "hideThumbnails" },
          { key: "hideTopBar", label: "Hide the top bar", desc: "Removes the masthead, including the search box" },
          { key: "hideNotificationBell", label: "Hide the notification bell", desc: "Keeps the top bar but drops the bell and its red dot", shadowedBy: "hideTopBar" },
          { key: "blackAndWhite", label: "Black & white", find: "grayscale greyscale gray grey monochrome", desc: "Drains the colour from every YouTube page, the video included" },
        ],
      },
    ],
  },
  {
    // content/google-clean.js + content/google-clean.css; "webOnly" is the one
    // switch that is not a class — background/google-web-only.js redirects to
    // Google's Web tab instead. Everything under it is a box the Web tab never
    // shows, hence shadowedBy.
    id: "google",
    name: "Google Search",
    masterLabel: "Clean up Google Search",
    masterDesc: "Master switch for everything below",
    groups: [
      {
        title: "Results",
        items: [
          { key: "webOnly", label: "Show web results only", desc: "Opens every search on Google's Web tab: a plain list of links, without the AI Overview or any of the boxes below. Images, News and the other tabs still work" },
        ],
      },
      {
        title: "AI",
        items: [
          { key: "hideAiOverview", label: "Hide AI Overviews", find: "gemini summary", desc: "Removes the AI-written answer above the results, and the ones Google puts further down. The results themselves are untouched", shadowedBy: "webOnly" },
          { key: "hideAiMode", label: "Hide AI Mode", desc: "Removes the AI Mode tab and the AI Mode button in the search box. A link into AI Mode from somewhere else still opens it" },
        ],
      },
      {
        title: "Boxes in the results",
        items: [
          { key: "hidePeopleAlsoAsk", label: "Hide “People also ask”", desc: "Removes the list of questions that keeps growing as you open it", shadowedBy: "webOnly" },
          { key: "hideForums", label: "Hide “Discussions and forums”", desc: "Removes the box of Reddit and forum threads. A thread that ranks on its own still shows as a normal result", shadowedBy: "webOnly" },
          { key: "hideShortVideos", label: "Hide short videos", desc: "Removes the row of TikToks, Shorts and Reels", shadowedBy: "webOnly" },
          { key: "hideVideos", label: "Hide the video row", desc: "Removes the row of videos. The Videos tab still works", shadowedBy: "webOnly" },
          { key: "hideTopStories", label: "Hide Top stories", desc: "Removes the news row. The News tab still has it all", shadowedBy: "webOnly" },
          { key: "hideProducts", label: "Hide product grids", desc: "Removes the grids of products, prices and nearby shops. The Shopping tab still works", shadowedBy: "webOnly" },
          { key: "hideRelatedSearches", label: "Hide “People also search for”", desc: "Removes the related searches in and under the results", shadowedBy: "webOnly" },
        ],
      },
    ],
  },
  {
    // content/reddit-clean.js + content/reddit-clean.css. hideVoteCounts and
    // hideTrending reach inside Reddit's components through an adopted sheet;
    // hideAnswers does both (the page, and the search box's Ask row).
    id: "reddit",
    name: "Reddit",
    masterLabel: "Clean up Reddit",
    masterDesc: "Master switch for everything below",
    groups: [
      {
        title: "Feeds",
        items: [
          { key: "hideHomeFeed", label: "Hide the home feed", desc: "Empties Home, Popular, All and News. Search, your communities and their threads still work" },
          { key: "hideTrending", label: "Hide trending searches", desc: "Clicking into the search box no longer lists what's trending. Suggestions as you type still work" },
          { key: "hideCommunitySuggestions", label: "Hide community suggestions", desc: "Removes Popular Communities from the sidebar and empties the Explore page" },
        ],
      },
      {
        title: "On a thread",
        items: [
          { key: "hideRelatedPosts", label: "Hide “More posts you may like”", desc: "Removes the related posts beside a thread and under its comments. The thread and its comments stay" },
          { key: "hideVoteCounts", label: "Hide vote counts", find: "karma upvotes score", desc: "Hides the score between the vote arrows on posts and comments. Voting still works" },
        ],
      },
      {
        title: "AI",
        items: [
          { key: "hideAnswers", label: "Hide Reddit Answers", desc: "Removes the AI answer above search results, the “People also ask about” box beside a thread, and the Ask button in the search box" },
        ],
      },
      {
        title: "Prompts",
        items: [
          { key: "hideSignupPrompts", label: "Hide sign-up prompts", find: "login register", desc: "Removes the “Join” panel and Google's sign-in pop-up you see when signed out. The Log In button stays" },
        ],
      },
    ],
  },
];

// One switch row in a Site Cleanup card, matching the markup used by the
// Dark Pattern Blocker's rows.
function scRow(label, desc, find) {
  const row = svEl("div", "switch-row");
  if (find) row.dataset.find = find; // other names for it; see finder.js
  const text = svEl("div", "switch-label");
  text.append(svEl("span", "label", label));
  if (desc) text.append(svEl("span", "description", desc));

  const input = document.createElement("input");
  input.type = "checkbox";
  const toggle = svEl("label", "switch");
  toggle.append(input, svEl("span", "slider"));

  row.append(text, toggle);
  return { row, input };
}

function setupSiteCleanup(store) {
  const all = store.siteCleanup || {};

  for (const site of SITE_CLEANUP_SITES) {
    const host = document.getElementById(`sc-${site.id}-body`);
    if (!host) continue;

    host.textContent = ""; // re-rendering replaces the rows, never doubles them
    let settings = all[site.id] || {};
    const subs = []; // { key, label, input, group }

    // One setting of one site; everything else in the key stays as it is stored.
    const persist = (key) => (on) =>
      updateStored("siteCleanup", (sites) => {
        sites[site.id] = { ...sites[site.id], [key]: on };
      });

    // Master switch.
    const masterField = svEl("div", "field");
    const master = scRow(site.masterLabel, site.masterDesc);
    master.row.classList.add("is-master");
    masterField.append(master.row);
    host.append(masterField);

    // Grouped sub-switches.
    for (const group of site.groups) {
      const field = svEl("div", "field sc-group");
      field.append(svEl("h3", "field-title", group.title));
      for (const item of group.items) {
        const { row, input } = scRow(item.label, item.desc, item.find);
        field.append(row);
        subs.push({ ...item, input, group: field });
      }
      host.append(field);
    }

    // Sub-switches only mean anything while the master is on. Hiding a thumbnail
    // outright also makes blurring it moot, so that pair is mutually exclusive.
    function show() {
      const on = !!settings.enabled;
      master.input.checked = on;
      for (const s of subs) {
        s.input.checked = !!settings[s.key];
        const shadowed = !!s.shadowedBy && !!settings[s.shadowedBy];
        s.input.disabled = !on || shadowed;
        s.group.classList.toggle("is-off", !on);
      }
    }

    function wire(input, key, action) {
      input.addEventListener("change", async () => {
        const on = input.checked;
        if (!(await SieveGuardian.gateToggleOff(input, action))) return;
        const saved = await saveSwitch(input, on, persist(key));
        if (saved) settings = { ...settings, [key]: on };
        show();
      });
    }
    wire(master.input, "enabled", `Turn off ${site.name} cleanup`);
    for (const s of subs) wire(s.input, s.key, `Turn off “${s.label}” on ${site.name}`);

    show();
    followKey("siteCleanup", (sites) => {
      settings = (sites && sites[site.id]) || {};
      show();
    });
  }
}

// ===========================================================================
// Toxic Comment Hider (Module 4A) — sensitivity + custom words.
// ===========================================================================

function setupToxicHider(store) {
  setupLadder(
    "toxicSensitivity",
    "toxicSensitivity",
    ["light", "moderate", "strict"],
    store.toxicSensitivity,
    (level) => `Set toxic comment hiding to ${level[0].toUpperCase()}${level.slice(1)}`
  );
  setupSection({
    storageKey: "toxicCustomWords",
    inputId: "toxic-word-input",
    addBtnId: "toxic-word-add",
    listId: "toxic-word-list",
    errorId: "toxic-word-error",
    normalize: (s) => s.trim().toLowerCase(),
    // A word or short phrase: letters plus spaces, apostrophes or hyphens,
    // with at least two actual letters. Leetspeak is generated by the filter,
    // so users add plain words here.
    validate: (w) => /^[a-z][a-z' -]*$/.test(w) && w.replace(/[^a-z]/g, "").length >= 2,
    invalidMsg: "Enter a word or phrase (letters, spaces, ' or -), or a pattern like /w[o0]rd/.",
    initialItems: store.toxicCustomWords,
    allowRegex: true,
    gateRemoveAction: (word) => `Stop hiding comments with “${word}”`,
  });
  setupToxicModel(store);
}

// --- Optional Layer-2 model: download, progress, cache, fallback -----------

async function setupToxicModel(store) {
  const toggle = document.getElementById("toxic-model-toggle");
  const statusEl = document.getElementById("toxic-model-status");

  // If the cache helper didn't load for any reason, fail safe: leave the word
  // list working and disable just this optional control.
  if (typeof SieveModelCache === "undefined" || !self.caches) {
    toggle.disabled = true;
    statusEl.textContent = "Smart detection unavailable in this browser.";
    return;
  }

  // Firefox has no offscreen documents, which is where the model runs, so there
  // it was 55 MB downloaded for a switch that said on and did nothing. A model
  // fetched before this was fixed can still be removed.
  if (IS_FIREFOX) {
    toggle.checked = false;
    toggle.disabled = true;
    statusEl.textContent = "Not available in Firefox. The word list still works.";
    if (store.toxicModelEnabled) await chrome.storage.local.set({ toxicModelEnabled: false });
    const leftover = document.getElementById("toxic-model-remove");
    leftover.hidden = !store.toxicModelReady;
    leftover.addEventListener("click", async () => {
      await SieveModelCache.clear();
      await chrome.storage.local.set({ toxicModelReady: false });
      leftover.hidden = true;
    });
    return;
  }

  const progressEl = document.getElementById("toxic-model-progress");
  const barFill = document.getElementById("toxic-model-bar-fill");
  const progressText = document.getElementById("toxic-model-progress-text");
  const removeBtn = document.getElementById("toxic-model-remove");

  const setStatus = (text, kind) => {
    statusEl.textContent = text;
    statusEl.dataset.kind = kind || "";
  };
  const showProgress = (show) => {
    progressEl.hidden = !show;
  };
  const setProgress = (fraction) => {
    const pct = Math.round(fraction * 100);
    barFill.style.width = pct + "%";
    progressText.textContent = pct + "%";
  };

  let busy = false;

  // Reconcile the UI with the persisted model state. We trust the lightweight
  // `toxicModelReady` flag here instead of scanning the whole Cache API on every
  // page open — enumerating a downloaded 55 MB model's weight shards via
  // cache.match() was a major source of the slow load. The flag is written only
  // after a successful download (and cleared on remove/failure); if it ever goes
  // stale (e.g. the browser evicts the cache), the toggle-ON handler below calls
  // isReady() and re-downloads, so correctness self-heals at the moment of use.
  // Turns a download failure into something the user can act on. The three
  // causes need three different responses, and "try again" only helps one:
  //   - the request never left the browser  -> a VPN, DNS filter or shield
  //   - the server answered with an error    -> genuinely retry later
  //   - the browser refused to store it      -> free up disk space
  function describeDownloadFailure(err) {
    const message = String((err && err.message) || err || "");

    // fetch() rejects with a TypeError when the request is blocked before it
    // reaches the network, which is what a DNS filter or browser shield does.
    // Only a fetch rejection means "blocked". A bare TypeError is not enough:
    // a coding mistake throws one too, and reporting that as a network problem
    // sends the user chasing their VPN over a bug in this extension.
    if (/failed to fetch|networkerror|load failed|network request failed/i.test(message)) {
      return `Download blocked before it reached the network. A VPN, custom DNS or browser shield is usually the cause — allow storage.googleapis.com and try again. (${message})`;
    }
    if (/quota|storage|exceeded/i.test(message) || (err && err.name === "QuotaExceededError")) {
      return "Not enough storage to save the model (it needs about 55 MB). Free up disk space and try again.";
    }
    const http = /HTTP (\d{3})/.exec(message);
    if (http) {
      return `The server refused the download (HTTP ${http[1]}). This is not on your end — please try again later.`;
    }
    if (/caches|indexeddb|securityerror/i.test(message)) {
      return "This browser would not let the extension store the model. Check that site data is not blocked for extensions.";
    }
    const name = (err && err.name) ? err.name : "Error";
    return `Download failed (${name}: ${message || "no message"}). Still protected by the word list.`;
  }

  async function render(snapshot) {
    // Initial render uses the page's batched snapshot; later renders (after a
    // toggle/remove) pass nothing and read the two flags fresh.
    const { toxicModelEnabled, toxicModelReady } = snapshot || await chrome.storage.local.get({
      toxicModelEnabled: false,
      toxicModelReady: false,
    });

    if (toxicModelReady) {
      toggle.checked = toxicModelEnabled;
      removeBtn.hidden = false;
      setStatus(
        toxicModelEnabled
          ? "Model ready — smart detection is on."
          : "Downloaded. Turn on to use it.",
        toxicModelEnabled ? "ready" : "idle"
      );
    } else {
      // Not downloaded → it can't be active. Heal a stale "enabled" flag.
      if (toxicModelEnabled) {
        await chrome.storage.local.set({ toxicModelEnabled: false });
      }
      toggle.checked = false;
      removeBtn.hidden = true;
      setStatus("Off — using the word list only.", "idle");
    }
    showProgress(false);
  }

  toggle.addEventListener("change", async () => {
    if (busy) return;

    // Turning OFF: weakens protection, so gate it behind the Guardian PIN.
    // (The cache is kept either way, so re-enabling stays instant.)
    if (!toggle.checked) {
      if (!(await SieveGuardian.gateToggleOff(toggle, "Turn off smart toxic detection"))) return;
      await chrome.storage.local.set({ toxicModelEnabled: false });
      await render();
      return;
    }

    // Turning ON: ready instantly if cached, otherwise download.
    if (await SieveModelCache.isReady()) {
      await chrome.storage.local.set({ toxicModelEnabled: true, toxicModelReady: true });
      await render();
      return;
    }

    busy = true;
    toggle.disabled = true;
    removeBtn.hidden = true;
    showProgress(true);
    setProgress(0);
    setStatus("Downloading… (about 55 MB, one time)", "busy");
    try {
      await SieveModelCache.download(({ fraction }) => setProgress(fraction));
      await chrome.storage.local.set({ toxicModelEnabled: true, toxicModelReady: true });
      setStatus("Model ready — smart detection is on.", "ready");
      showProgress(false);
      toggle.checked = true;
      removeBtn.hidden = false;
    } catch (err) {
      console.error("[Sieve] toxicity model download failed:", err);
      await chrome.storage.local.set({ toxicModelEnabled: false, toxicModelReady: false });
      toggle.checked = false;
      showProgress(false);
      // "Try again" was the only guidance, and retrying does not help when the
      // cause is a VPN, a DNS filter or a full disk. Users reported being stuck
      // on this with no way to find out why, so name the likely cause.
      setStatus(describeDownloadFailure(err), "error");
    } finally {
      busy = false;
      toggle.disabled = false;
    }
  });

  removeBtn.addEventListener("click", async () => {
    if (busy) return;
    // Removing the model turns smart detection off + deletes the download — the
    // same weakening the toggle-off gates, so it needs the PIN too.
    if (!(await SieveGuardian.confirmUnlock("Remove smart toxic detection", { critical: true }))) return;
    await SieveModelCache.clear();
    await chrome.storage.local.set({ toxicModelEnabled: false, toxicModelReady: false });
    await render();
  });

  await render(store);
  followKey("toxicModelEnabled", (on) => {
    if (!busy && !!on !== toggle.checked) render();
  });
}

// ===========================================================================
// Financial Protection (Phase 5) — three independent, opt-in toggles.
// All default OFF. Each toggle just writes its own storage key; the service
// worker (background/financial-protection.js) watches those keys and adds or
// removes the scam / trading / mlm rule group accordingly. The allowlist is
// shared with the gambling blocker, so nothing extra is needed here for it.
// ===========================================================================

function setupFinancialProtection(store) {
  setupCheckbox("fp-scam-toggle", "fpScamEnabled", store.fpScamEnabled, "Turn off Scam-site blocking");
  setupCheckbox("fp-trading-toggle", "fpTradingEnabled", store.fpTradingEnabled, "Turn off Trading-site blocking");
  setupCheckbox("fp-mlm-toggle", "fpMlmEnabled", store.fpMlmEnabled, "Turn off MLM-site blocking");
  renderScamListUpdated(store);

  // Keep the "last updated" line current while this page stays open — e.g. when
  // turning the scam blocker on kicks off the first fetch in the background.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && (changes.fpScamListUpdatedAt || changes.fpScamListCount)) {
      renderScamListUpdated();
    }
  });
}

// Format a ms-epoch timestamp for display, or "never" if unset.
function fpFormatTime(ms) {
  if (!ms) return "never";
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return "unknown";
  }
}

// Show "Scam list last updated: <time> (<count> domains)" under the scam toggle.
async function renderScamListUpdated(store) {
  const el = document.getElementById("fp-scam-updated");
  if (!el) return;
  // Initial call passes the batched snapshot; the onChanged listener passes
  // nothing and reads the two values fresh.
  const { fpScamListUpdatedAt, fpScamListCount } = store || await chrome.storage.local.get({
    fpScamListUpdatedAt: 0,
    fpScamListCount: 0,
  });
  el.textContent = fpScamListUpdatedAt
    ? `Scam list last updated: ${fpFormatTime(fpScamListUpdatedAt)} (${fpScamListCount.toLocaleString()} domains)`
    : "Scam list last updated: never";
}

// ===========================================================================
// Safety Shield — four independent, opt-in toggles, all default OFF. Each toggle
// just writes its own storage key; the service worker (background/safety-shield.js)
// watches those keys and adds/removes the matching rule group. The single
// "malware & phishing" toggle (ssSafetyEnabled) governs BOTH the phishing and
// malware lists; the "cryptojacking" toggle (ssCryptojackingEnabled) governs the
// merged miner list; the "AI content farms" toggle (ssAiSlopEnabled) governs the
// ai-slop list. The allowlist is shared with the gambling blocker, so nothing
// extra is needed here for it.
// ===========================================================================

function setupSafetyShield(store) {
  setupCheckbox("ss-piracy-toggle", "ssPiracyEnabled", store.ssPiracyEnabled, "Turn off Piracy-site blocking");
  setupCheckbox("ss-safety-toggle", "ssSafetyEnabled", store.ssSafetyEnabled, "Turn off Malware & phishing blocking");
  setupCheckbox("ss-cryptojacking-toggle", "ssCryptojackingEnabled", store.ssCryptojackingEnabled, "Turn off Cryptojacking blocking");
  setupCheckbox("ss-aislop-toggle", "ssAiSlopEnabled", store.ssAiSlopEnabled, "Turn off AI content-farm blocking");
  setupCheckbox("ss-fraud-toggle", "ssFraudEnabled", store.ssFraudEnabled, "Turn off Fraud-site blocking");
  // Gore / shock sites — static bundled list (no "last updated" line). Writes
  // ssGoreShockEnabled; background/safety-shield.js watches that key. Turning it
  // OFF weakens protection, so it goes through the Guardian PIN gate like the rest.
  setupCheckbox("ss-goreshock-toggle", "ssGoreShockEnabled", store.ssGoreShockEnabled, "Turn off Gore/shock-site blocking");
  // Dating sites — static bundled list (no "last updated" line), same pattern as
  // gore/shock. Writes ssDatingEnabled; background/safety-shield.js watches it.
  setupCheckbox("ss-dating-toggle", "ssDatingEnabled", store.ssDatingEnabled, "Turn off Dating-site blocking");
  renderSafetyShieldUpdated(store);

  // Keep the "last updated" lines current while this page stays open — turning a
  // blocker on kicks off its first fetch in the background, which lands here.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (
      changes.ssPiracyUpdatedAt || changes.ssPiracyCount ||
      changes.ssPhishingUpdatedAt || changes.ssPhishingCount ||
      changes.ssMalwareUpdatedAt || changes.ssMalwareCount ||
      changes.ssCryptojackingUpdatedAt || changes.ssCryptojackingCount ||
      changes.ssAiSlopUpdatedAt || changes.ssAiSlopCount ||
      changes.ssFraudUpdatedAt || changes.ssFraudCount
    ) {
      renderSafetyShieldUpdated();
    }
  });
}

// ===========================================================================
// Game Blocker — four independent, opt-in groups over the curated bundled list
// in data/game-sites.json. Each toggle writes its own ss…Enabled key and
// background/safety-shield.js watches them, rebuilding only that group's DNR
// band. Static lists, so there is no "last updated" line to render. Turning a
// group OFF weakens a block the user set for themselves, so each goes through
// the Guardian PIN gate exactly like the gore/shock and dating toggles.
// ===========================================================================

function setupGameBlocker(store) {
  setupCheckbox("ss-game-portals-toggle", "ssGamePortalsEnabled", store.ssGamePortalsEnabled, "Turn off Browser game portal blocking");
  setupCheckbox("ss-game-stores-toggle", "ssGameStoresEnabled", store.ssGameStoresEnabled, "Turn off Game download store blocking");
  setupCheckbox("ss-game-platforms-toggle", "ssGamePlatformsEnabled", store.ssGamePlatformsEnabled, "Turn off Game platform blocking");
  setupCheckbox("ss-game-streaming-toggle", "ssGameStreamingEnabled", store.ssGameStreamingEnabled, "Turn off Game streaming & esports blocking");
}

// ===========================================================================
// AI Blocker — three independent, opt-in groups over the curated bundled list
// in data/ai-sites.json. Same shape as the Game Blocker above: each toggle
// writes its own ss…Enabled key and background/safety-shield.js watches them,
// rebuilding only that group's DNR band. Static lists, so there is no "last
// updated" line to render. Turning a group OFF weakens a block the user set for
// themselves, so each goes through the Guardian PIN gate like every other
// protection toggle; turning one ON is free.
//
// NB the neighbouring key that is NOT one of these: ssAiSlopEnabled, the Safety
// Shield's "AI content farms" toggle. That one blocks sites whose pages are
// AI-generated spam and belongs to a fetched, auto-updating list; these three
// block the AI tools themselves and are curated. They share nothing but a name.
// ===========================================================================

function setupAiBlocker(store) {
  setupCheckbox("ss-ai-chatbots-toggle", "ssAiChatbotsEnabled", store.ssAiChatbotsEnabled, "Turn off AI chatbot & assistant blocking");
  setupCheckbox("ss-ai-writing-toggle", "ssAiWritingEnabled", store.ssAiWritingEnabled, "Turn off AI writing & homework tool blocking");
  setupCheckbox("ss-ai-companions-toggle", "ssAiCompanionsEnabled", store.ssAiCompanionsEnabled, "Turn off AI companion & roleplay chat blocking");
}

// Show "last updated" under each Safety Shield toggle. Piracy has one list; the
// "malware & phishing" toggle covers two lists, so we show the most recent of
// the two updates and their combined domain count.
async function renderSafetyShieldUpdated(store) {
  const piracyEl = document.getElementById("ss-piracy-updated");
  const safetyEl = document.getElementById("ss-safety-updated");
  const cryptojackingEl = document.getElementById("ss-cryptojacking-updated");
  const aiSlopEl = document.getElementById("ss-aislop-updated");
  const fraudEl = document.getElementById("ss-fraud-updated");
  // Initial call passes the batched snapshot; the onChanged listener passes
  // nothing and reads these fresh.
  const s = store || await chrome.storage.local.get({
    ssPiracyUpdatedAt: 0, ssPiracyCount: 0,
    ssPhishingUpdatedAt: 0, ssPhishingCount: 0,
    ssMalwareUpdatedAt: 0, ssMalwareCount: 0,
    ssCryptojackingUpdatedAt: 0, ssCryptojackingCount: 0,
    ssAiSlopUpdatedAt: 0, ssAiSlopCount: 0,
    ssFraudUpdatedAt: 0, ssFraudCount: 0,
  });

  if (piracyEl) {
    piracyEl.textContent = s.ssPiracyUpdatedAt
      ? `Piracy list last updated: ${fpFormatTime(s.ssPiracyUpdatedAt)} (${s.ssPiracyCount.toLocaleString()} domains)`
      : "Piracy list last updated: never";
  }

  if (safetyEl) {
    const latest = Math.max(s.ssPhishingUpdatedAt, s.ssMalwareUpdatedAt);
    const total = s.ssPhishingCount + s.ssMalwareCount;
    safetyEl.textContent = latest
      ? `Safety lists last updated: ${fpFormatTime(latest)} (${total.toLocaleString()} domains)`
      : "Safety lists last updated: never";
  }

  if (cryptojackingEl) {
    cryptojackingEl.textContent = s.ssCryptojackingUpdatedAt
      ? `Cryptojacking list last updated: ${fpFormatTime(s.ssCryptojackingUpdatedAt)} (${s.ssCryptojackingCount.toLocaleString()} domains)`
      : "Cryptojacking list last updated: never";
  }

  if (aiSlopEl) {
    aiSlopEl.textContent = s.ssAiSlopUpdatedAt
      ? `AI content-farm list last updated: ${fpFormatTime(s.ssAiSlopUpdatedAt)} (${s.ssAiSlopCount.toLocaleString()} domains)`
      : "AI content-farm list last updated: never";
  }

  if (fraudEl) {
    fraudEl.textContent = s.ssFraudUpdatedAt
      ? `Fraud list last updated: ${fpFormatTime(s.ssFraudUpdatedAt)} (${s.ssFraudCount.toLocaleString()} domains)`
      : "Fraud list last updated: never";
  }
}

// ===========================================================================
// Ad Blocker (BETA) — the ad-network domain list in data/tracker-domains.json
// (EasyList), plus the in-page mechanisms below, behind one switch. Writes
// ssAdNetworkEnabled; background/ad-tracker-blocker.js watches that key and
// rebuilds its own DNR band. A static list, so there is no "last updated" line
// to render — same as the gore/shock, dating and game tiers.
//
// There was a tracker group (EasyPrivacy, ssAdTrackerEnabled) beside it until
// 1.5.1. It went because tracking is privacy work done out of sight, not mess
// on the page; background/retired-tracker-blocker.js clears what it left.
//
// Turning it OFF weakens protection the user set for themselves, so it goes
// through the Guardian PIN gate exactly like every other protection toggle.
// Turning it ON is free.
// ===========================================================================

// The five keys the one switch drives. Order is cosmetic; they are written
// together in a single storage.set so the five background modules react to one
// change event rather than five.
//
//   ssAdNetworkEnabled    ad-network domains (EasyList)  → ad-tracker-blocker.js
//   ssYouTubeAdsEnabled   the MAIN-world scriptlet       → youtube-ads.js
//   ssFacebookAdsEnabled  the scripts and stylesheet     → facebook-ads.js
//   ssAntiAdblockEnabled  the detector answer + wall sweep → anti-adblock.js
//   ssAdSlotCollapseEnabled  hides the empty boxes left behind → ad-slot-collapse.js
//
// They stay separate keys on purpose. Each background module still watches only
// its own and knows nothing about the others, so merging the UI needed no
// migration, cannot half-apply, and can be split back into separate switches
// later by editing markup alone — which is also how a fifth mechanism was added
// here without touching any of the first four, and how the tracker group left
// in 1.5.1 without touching the rest. Keep this list in step with
// ADBLOCK_SWITCH_KEYS in common/adblock-switch.js.
//
// NOT in this list, though it sits in the same section: ssFloatVideoEnabled.
// The floating-video un-sticker has its own card and its own switch, because it
// is not ad blocking — the player it moves is the site's own furniture, served
// from the site's own address, and someone may well want their ads blocked
// without their video players rearranged, or the other way round. Splitting it
// out cost exactly the markup this comment predicted it would.
const ADBLOCK_KEYS = [
  "ssAdNetworkEnabled",
  "ssYouTubeAdsEnabled",
  "ssFacebookAdsEnabled",
  "ssAntiAdblockEnabled",
  "ssAdSlotCollapseEnabled",
];

function setupAdTrackerBlocker(store) {
  const master = document.getElementById("adblock-master-toggle");

  // ON if ANY of them is on, rather than only when all of them are.
  //
  // That matters for a profile upgraded from the version that had four separate
  // switches, where two might be on and two off — and for every profile that
  // upgrades into a release adding a fifth key, which starts life false. Reading
  // "all of them" would show this as OFF while blocking was demonstrably still
  // happening, and a switch that says off while the feature is on is worse than
  // a switch that rounds up. The first time it is touched they are all written
  // together and the split state is gone.
  if (master) {
    const keys = {};
    const show = () => {
      master.checked = ADBLOCK_KEYS.some((k) => keys[k]);
    };
    for (const k of ADBLOCK_KEYS) {
      keys[k] = !!store[k];
      followKey(k, (on) => {
        keys[k] = !!on;
        show();
      });
    }
    show();
    master.addEventListener("change", async () => {
      const on = master.checked;
      // Turning it OFF weakens protection the user set for themselves, so it
      // goes through the Guardian PIN gate like every other protection toggle.
      // gateToggleOff waves through the ON direction itself, and reverts the
      // checkbox for us when the PIN is refused.
      if (!(await SieveGuardian.gateToggleOff(master, "Turn off ad blocking"))) return;
      const patch = {};
      for (const k of ADBLOCK_KEYS) patch[k] = on;
      await saveSwitch(master, on, () => chrome.storage.local.set(patch));
    });
  }

  // The blocked-request counters read declarativeNetRequest.getMatchedRules,
  // which Firefox keeps behind the extensions.dnr.feedback pref — so on Firefox
  // the ad-network request row in the Protection Dashboard never moves. The blocking is
  // unaffected; only the tally is unreadable. Reveal the explanation rather than
  // leave someone reading a zero as a broken blocker.
  // (See the header of background/ad-tracker-stats.js.)
  const countNote = document.getElementById("ad-tracker-count-note");
  if (countNote && IS_FIREFOX) countNote.hidden = false;

  showYouTubeFallback(store.ssYouTubeAdsFallback);

  // Its own switch, its own key, and the Guardian gate on the way down like
  // every other protection toggle. Nothing about it is wired to the master
  // switch above.
  setupCheckbox(
    "float-video-toggle",
    "ssFloatVideoEnabled",
    store.ssFloatVideoEnabled,
    "Turn off floating-video un-sticking"
  );
}

// While YouTube's video ads are being fast-forwarded rather than removed, say
// so and say why. YouTube refused to play, and refused every other way of
// asking for the video too, so removing ads any longer would only keep videos
// from playing. A muted ad racing by at 16x otherwise looks exactly like a
// blocker that broke.
// (The switch itself happens inside the page; see STRATEGY in
// content/youtube-ads.js. This only reports it.)
function showYouTubeFallback(fb) {
  const note = document.getElementById("yt-ads-fallback-note");
  if (!note) return;
  note.textContent = "";
  note.hidden = true;
  if (!fb || typeof fb.until !== "number" || fb.until <= Date.now()) return;

  const day = (ms) => new Date(ms).toLocaleDateString(undefined, { month: "long", day: "numeric" });
  const what =
    fb.reason === "block"
      ? `YouTube stopped playing videos on ${day(fb.since)} because it detected the ad blocker, and refused every other way Sieve asked for them.`
      : `YouTube warned about the ad blocker on ${day(fb.since)}.`;
  note.append(
    svEl("strong", "", what + " "),
    `So until ${day(fb.until)}, Sieve lets YouTube's video ads load and fast-forwards them — muted, at 16× — instead of removing them, which keeps your videos playing. After that it goes back to removing them. Ads in your feed and search results are still removed throughout.`
  );
  note.hidden = false;
}

// ===========================================================================
// Guardian Lock (self-lock PIN) — set / change / remove the PIN.
// ===========================================================================

// Any 4 or more characters. This deliberately accepts far more than digits.
//
// It used to be /^\d{4,}$/. A user explained why that was wrong: he writes his
// lock as sentences about the consequences of relapsing, keeps them on paper so
// they cannot be pasted, and has to read and retype the whole thing to get in.
// The typing is the point — it forces a pause to think. Sieve rejected it
// outright, and told him only that a PIN must be digits.
//
// Nothing downstream cared: the Guardian core hashes whatever string it is
// given (salt + value, SHA-256), so letters, spaces and punctuation have always
// worked once past this check.
const MIN_LOCK_LENGTH = 4;

function isValidPin(pin) {
  // Counted without the spaces around it, because that is how it is kept: four
  // spaces used to pass here and set a PIN that an empty box opened.
  return typeof pin === "string" && pin.trim().length >= MIN_LOCK_LENGTH;
}

// Access code settings. Only shown while a PIN is set, because the code is a
// second layer over the PIN rather than a lock of its own — offering it in
// Personal mode would promise protection it cannot give.
async function setupAccessCode() {
  const field = document.getElementById("access-code-field");
  const enabledEl = document.getElementById("access-code-enabled");
  const scopeEl = document.getElementById("access-code-scope-all");
  const lengthEl = document.getElementById("access-code-length");
  const optionsEl = document.getElementById("access-code-options");
  const statusEl = document.getElementById("access-code-status");
  const AC = window.SieveAccessCode;
  if (!field || !AC) return;

  async function render() {
    const pinSet = await SieveGuardian.isEnabled();
    field.hidden = !pinSet;
    if (!pinSet) return;
    const config = await AC.getConfig();
    enabledEl.checked = config.enabled;
    scopeEl.checked = config.scope === "all";
    lengthEl.value = String(config.length);
    // Reveal the sub-settings instead of disabling them. Greyed-out controls
    // that cannot be clicked and do not say why read as a broken page.
    if (optionsEl) optionsEl.hidden = !config.enabled;
    statusEl.textContent = config.enabled
      ? `On — ${config.length} characters, ${config.scope === "all" ? "on every change" : "decisive changes only"}.`
      : "Off — your PIN alone protects these settings. Turn it on to choose the length and when it is asked for.";
  }

  enabledEl.addEventListener("change", async () => {
    const config = await AC.getConfig();
    // Turning it ON tightens protection and is free. Turning it OFF removes a
    // deterrent, so it must survive the deterrent itself.
    if (config.enabled && !enabledEl.checked) {
      const ok = await SieveGuardian.confirmUnlock("Turn off the access code", { critical: true });
      if (!ok) {
        enabledEl.checked = true;
        return;
      }
    }
    await AC.setConfig({ ...config, enabled: enabledEl.checked });
    await render();
  });

  scopeEl.addEventListener("change", async () => {
    const config = await AC.getConfig();
    // Narrowing the scope means fewer moments guarded — gated. Widening is free.
    if (config.scope === "all" && !scopeEl.checked) {
      const ok = await SieveGuardian.confirmUnlock("Ask for the code less often", { critical: true });
      if (!ok) {
        scopeEl.checked = true;
        return;
      }
    }
    await AC.setConfig({ ...config, scope: scopeEl.checked ? "all" : "critical" });
    await render();
  });

  lengthEl.addEventListener("change", async () => {
    const config = await AC.getConfig();
    const next = AC.normalizeConfig({ length: Number(lengthEl.value) }).length;
    // A shorter code is a weaker deterrent, so shortening is gated.
    if (config.enabled && next < config.length) {
      const ok = await SieveGuardian.confirmUnlock(`Shorten the access code to ${next} characters`, { critical: true });
      if (!ok) {
        lengthEl.value = String(config.length);
        return;
      }
    }
    await AC.setConfig({ ...config, length: next });
    await render();
  });

  // The panel only exists while a PIN does, so follow that flag rather than
  // reaching into setupGuardian's render. Setting or clearing the PIN in the
  // card above shows or hides this one without a reload.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.guardianPinHash) render();
  });

  await render();
  return render;
}

async function setupGuardian(store) {
  const statusBadge = document.getElementById("guardian-status");
  const setupBox = document.getElementById("guardian-setup");
  const manageBox = document.getElementById("guardian-manage");

  const newPin = document.getElementById("guardian-new");
  const confirmPin = document.getElementById("guardian-confirm");
  const enableBtn = document.getElementById("guardian-enable");
  const setupError = document.getElementById("guardian-setup-error");

  const currentPin = document.getElementById("guardian-current");
  const changePin = document.getElementById("guardian-change");
  const changeConfirm = document.getElementById("guardian-change-confirm");
  const updateBtn = document.getElementById("guardian-update");
  const disableBtn = document.getElementById("guardian-disable");
  const manageError = document.getElementById("guardian-manage-error");

  // Show the right panel (set up vs manage) for the current state. The initial
  // call reads the PIN state from the batched snapshot; the button handlers call
  // render() with no argument and re-check live via SieveGuardian.
  async function render(snapshot) {
    const on = snapshot ? !!snapshot.guardianPinHash : await SieveGuardian.isEnabled();
    statusBadge.textContent = on ? "On" : "Off";
    statusBadge.classList.toggle("on", on);
    setupBox.hidden = on;
    manageBox.hidden = !on;
    setupError.textContent = "";
    manageError.textContent = "";
    newPin.value = confirmPin.value = currentPin.value = changePin.value = changeConfirm.value = "";
  }

  enableBtn.addEventListener("click", async () => {
    if (!isValidPin(newPin.value)) {
      setupError.textContent = "Use at least 4 characters — letters, numbers, spaces or whole sentences all work.";
      return;
    }
    if (newPin.value !== confirmPin.value) {
      setupError.textContent = "PINs don't match.";
      return;
    }
    if ((await SieveGuardian.setPin(newPin.value)) === false) {
      // Set somewhere else while this form was open. Only its owner may change it.
      await render();
      manageError.textContent = "A PIN is already set. To change it, type the current one first.";
      return;
    }
    await render();
  });

  updateBtn.addEventListener("click", async () => {
    if (!(await SieveGuardian.verify(currentPin.value))) {
      manageError.textContent = await SieveGuardian.refusal();
      return;
    }
    if (!isValidPin(changePin.value)) {
      manageError.textContent = "Use at least 4 characters — letters, numbers, spaces or whole sentences all work.";
      return;
    }
    if (changePin.value !== changeConfirm.value) {
      manageError.textContent = "New PINs don't match.";
      return;
    }
    if ((await SieveGuardian.setPin(changePin.value, currentPin.value)) === false) {
      manageError.textContent = await SieveGuardian.refusal();
      return;
    }
    await render();
  });

  disableBtn.addEventListener("click", async () => {
    // PIN first, then the access code, then the cool-off: neither a wrong PIN
    // nor a wrong code should start a wait.
    if (!(await SieveGuardian.verify(currentPin.value))) {
      manageError.textContent = await SieveGuardian.refusal();
      return;
    }
    if (!(await SieveGuardian.requireAccessCode("Remove your PIN", { critical: true }))) return;
    if (!(await SieveGuardian.requireCooloff("Remove your PIN"))) return;
    if (!(await SieveGuardian.clearPin(currentPin.value))) {
      manageError.textContent = await SieveGuardian.refusal();
      return;
    }
    await render();
  });

  await render(store);
  // Set, changed or removed in another tab: a form still offering "Set a PIN"
  // over one that exists is how it used to get replaced.
  followKey("guardianPinHash", () => render());
}

// Cool-off settings: the wait itself, and the changes currently asked for.
// Unlike the access code this is shown in Personal mode too — the wait is the
// lock that still works for someone with nobody to hold a PIN for them.
function setupCooloff(store) {
  const CO = window.SieveCooloff;
  const badge = document.getElementById("cooloff-badge");
  const delayEl = document.getElementById("cooloff-delay");
  const statusEl = document.getElementById("cooloff-status");
  const requestsField = document.getElementById("cooloff-requests-field");
  const listEl = document.getElementById("cooloff-requests");
  if (!CO || !delayEl) return;

  function renderConfig(config) {
    const on = config.hours > 0;
    badge.textContent = on ? "On" : "Off";
    badge.classList.toggle("on", on);
    delayEl.value = String(config.hours);
    statusEl.textContent = on
      ? `On — a ${CO.delayLabel(config.hours)} wait before anything that weakens your protection.`
      : "Off — changes apply as soon as they are confirmed.";
  }

  function requestRow(request, now) {
    const li = document.createElement("li");
    const text = document.createElement("div");
    text.className = "cooloff-text";
    const action = document.createElement("span");
    action.className = "cooloff-action";
    action.textContent = request.action || request.key;
    const when = document.createElement("span");
    when.className = "cooloff-when";
    if (CO.stateOf(request, now) === "ready") {
      li.classList.add("is-ready");
      when.textContent = `Unlocked — until ${CO.formatWhen(request.expiresAt)}`;
    } else {
      when.textContent = `Unlocks in ${CO.formatDuration(request.readyAt - now)} · ${CO.formatWhen(request.readyAt)}`;
    }
    text.append(action, when);

    // Calling a request off keeps protection where it is, so no gate.
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "btn btn-quiet";
    cancel.textContent = "Cancel";
    cancel.setAttribute("aria-label", `Cancel: ${request.action || request.key}`);
    cancel.addEventListener("click", async () => {
      await CO.cancel(request.key);
      await renderRequests();
    });

    li.append(text, cancel);
    return li;
  }

  async function renderRequests() {
    const now = Date.now();
    const requests = await CO.listRequests(now);
    requestsField.hidden = requests.length === 0;
    listEl.textContent = "";
    for (const request of requests) listEl.appendChild(requestRow(request, now));
  }

  delayEl.addEventListener("change", async () => {
    const config = await CO.getConfig();
    const next = CO.normalizeConfig({ hours: Number(delayEl.value) }).hours;
    // A longer wait is free. A shorter one, or none, weakens the lock, so it
    // goes through the gate — and so has to wait out the current cool-off.
    if (next < config.hours) {
      // Put the select back first: the gate may show the wait dialog, and the
      // page should not claim a change that has not happened.
      delayEl.value = String(config.hours);
      const action = next === 0 ? "Turn off the cool-off" : `Shorten the cool-off to a ${CO.delayLabel(next)} wait`;
      if (!(await SieveGuardian.confirmUnlock(action, { critical: true }))) return;
    }
    await CO.setConfig({ hours: next });
    // With no wait, open requests mean nothing; left in place, a stale one
    // could pre-unlock a change if a cool-off were set again tomorrow.
    if (next === 0) await CO.clearRequests();
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes[CO.CONFIG_KEY]) renderConfig(CO.normalizeConfig(changes[CO.CONFIG_KEY].newValue));
    if (changes[CO.REQUESTS_KEY]) renderRequests();
  });

  // The countdowns are coarse (minutes), so once a minute keeps them honest
  // and moves a request to "Unlocked" when its wait ends.
  setInterval(renderRequests, 60 * 1000);

  renderConfig(CO.normalizeConfig(store.cooloffConfig));
  renderRequests();
}

// ===========================================================================
// The Seal — lock protection until a date (common/seal.js). Free, like every
// other protection. Starting or extending a seal strengthens protection, so
// neither goes through the Guardian gate; there is no control that shortens
// one. Refusing weakening changes while it runs happens in the gate itself
// (common/guardian-prompt.js), so this group only starts, shows and extends.
// ===========================================================================

const SEAL_DAY_MS = 24 * 60 * 60 * 1000;
const SVG_NS = "http://www.w3.org/2000/svg";

// The witness's QR code, drawn as one SVG path (common/qr.js). Always dark
// on white, whatever the page's theme: that is what a camera reads.
function drawSealQr(container, text) {
  const qr = window.SieveQr.encode(text);
  const span = qr.size + 8; // the four-module quiet zone on each side
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${span} ${span}`);
  svg.setAttribute("shape-rendering", "crispEdges");
  svg.setAttribute("aria-hidden", "true");
  const paper = document.createElementNS(SVG_NS, "rect");
  paper.setAttribute("width", String(span));
  paper.setAttribute("height", String(span));
  paper.setAttribute("fill", "#ffffff");
  const ink = document.createElementNS(SVG_NS, "path");
  ink.setAttribute("d", window.SieveQr.toPath(qr));
  ink.setAttribute("fill", "#000000");
  svg.append(paper, ink);
  container.replaceChildren(svg);
}

// Print one part of the seal (its key, or the witness's sheet) and nothing
// else on the page (options.css, html.print-seal).
function printSealPart(el) {
  const root = document.documentElement;
  el.classList.add("is-printing");
  root.classList.add("print-seal");
  window.addEventListener(
    "afterprint",
    () => {
      root.classList.remove("print-seal");
      el.classList.remove("is-printing");
    },
    { once: true },
  );
  window.print();
}

function setupSeal(store) {
  const S = window.SieveSeal;
  const badge = document.getElementById("seal-badge");
  const boxes = {
    start: document.getElementById("seal-start"),
    confirm: document.getElementById("seal-confirm"),
    key: document.getElementById("seal-key-box"),
    running: document.getElementById("seal-running"),
  };
  const lengthEl = document.getElementById("seal-length");
  const beginBtn = document.getElementById("seal-begin");
  const confirmText = document.getElementById("seal-confirm-text");
  const cancelBtn = document.getElementById("seal-cancel");
  const goBtn = document.getElementById("seal-go");
  const witnessBox = document.getElementById("seal-witness");
  const witnessHead = document.getElementById("seal-witness-print-head");
  const qrBox = document.getElementById("seal-qr");
  const secretEl = document.getElementById("seal-secret");
  const recoveryList = document.getElementById("seal-recovery");
  const codeInput = document.getElementById("seal-witness-code");
  const codeError = document.getElementById("seal-witness-error");
  const printWitnessBtn = document.getElementById("seal-print-witness");
  const keyBox = boxes.key;
  const keyEl = document.getElementById("seal-key");
  const printHead = document.getElementById("seal-print-head");
  const printBtn = document.getElementById("seal-print");
  const doneBtn = document.getElementById("seal-key-done");
  const runningText = document.getElementById("seal-running-text");
  const runningHint = document.getElementById("seal-running-hint");
  const extendLength = document.getElementById("seal-extend-length");
  const extendBtn = document.getElementById("seal-extend");

  let current = S.stateOf(store.proSeal) === "sealed" ? S.normalizeSeal(store.proSeal) : null;
  // "start" | "confirm" | "key". The key stays on screen until it is put away,
  // even though the seal is already running underneath it.
  let mode = "start";
  // The witness's key and recovery codes while pairing, and only then: never
  // stored until their app shows a code that works, and wiped from the page
  // once the seal starts or the pairing is called off.
  let pairing = null;

  const exitChosen = () => {
    const picked = document.querySelector('input[name="sealExit"]:checked');
    return picked ? picked.value : "witness";
  };

  function show(name) {
    for (const [k, box] of Object.entries(boxes)) box.hidden = k !== name;
  }

  function clearPairing() {
    pairing = null;
    qrBox.replaceChildren();
    secretEl.textContent = "";
    recoveryList.replaceChildren();
    witnessHead.textContent = "";
    codeInput.value = "";
    codeError.textContent = "";
    witnessBox.hidden = true;
    printWitnessBtn.hidden = true;
  }

  function render() {
    const now = Date.now();
    const sealed = !!current && now < current.until;
    // A running seal is a protection switched on, so it is the green badge.
    badge.textContent = sealed ? "On" : "Off";
    badge.classList.toggle("on", sealed);
    if (mode === "key") return show("key");
    if (sealed) {
      mode = "start";
      const days = Math.ceil((current.until - now) / SEAL_DAY_MS);
      runningText.textContent =
        `Sealed until ${S.formatWhen(current.until)} — ${days === 1 ? "1 day" : `${days} days`} to go.`;
      if (current.exit === "witness") {
        const left = current.witness.recovery.filter((r) => !r.used).length;
        runningHint.textContent =
          "Your witness holds the way out. To end it early, try any protected change, choose " +
          `“Ask your witness” and type the code their app shows (or one of their ${left} recovery codes). ` +
          "Your PIN and cool-off apply again after it.";
      } else {
        runningHint.textContent =
          "Your printed key is the way out. To end it early, try any protected change and choose " +
          "“Use emergency key”. Your PIN and cool-off apply again after it.";
      }
      return show("running");
    }
    show(mode === "confirm" ? "confirm" : "start");
  }

  beginBtn.addEventListener("click", () => {
    const until = Date.now() + Number(lengthEl.value) * SEAL_DAY_MS;
    const exit = exitChosen();
    confirmText.textContent =
      `Seal your protection until ${S.formatWhen(until)}? Until then you will not be able to ` +
      "switch a blocker off, allow a site, remove your PIN or shorten your cool-off. " +
      (exit === "witness" ? "Only a code from your witness will end it early." : "Only the emergency key will end it early.");
    clearPairing();
    if (exit === "witness") {
      pairing = S.pairWitness();
      drawSealQr(qrBox, pairing.uri);
      secretEl.textContent = window.SieveTotp.formatSecret(pairing.secret);
      for (const code of pairing.recoveryCodes) {
        const li = document.createElement("li");
        li.textContent = code;
        recoveryList.appendChild(li);
      }
      witnessHead.textContent =
        `Sieve · you are the witness for a seal that ends ${S.formatWhen(until)}. When they ask, ` +
        "read them the six digits your authenticator app shows for “Sieve: Seal”, or one of these codes.";
      witnessBox.hidden = false;
      printWitnessBtn.hidden = false;
    }
    mode = "confirm";
    render();
    (exit === "witness" ? codeInput : goBtn).focus();
  });

  cancelBtn.addEventListener("click", () => {
    clearPairing();
    mode = "start";
    render();
    beginBtn.focus();
  });

  goBtn.addEventListener("click", async () => {
    const days = Number(lengthEl.value);
    goBtn.disabled = true;
    let result;
    try {
      result = pairing ? await S.startWithWitness(days, pairing, codeInput.value) : await S.start(days);
    } catch (err) {
      console.warn("[Sieve] could not start the seal:", err);
      result = { ok: false };
    }
    goBtn.disabled = false;
    if (result.reason === "wrong-code") {
      codeError.textContent = "That code doesn't match. Check the app shows “Sieve: Seal”, and type the newest code.";
      codeInput.select();
      return;
    }
    if (!result.ok) {
      clearPairing();
      mode = "start";
      render();
      return;
    }
    if (pairing) {
      // Running now; the witness's key and codes leave the page.
      clearPairing();
      mode = "start";
      render();
      return;
    }
    keyEl.textContent = result.key;
    printHead.textContent =
      `Sieve · emergency key for the seal that ends ${S.formatWhen(result.until)}. ` +
      "Typing it into Sieve ends the seal early.";
    mode = "key";
    render();
    doneBtn.focus();
  });

  codeInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") goBtn.click();
  });

  // Print one part of the seal alone, not the settings page around it.
  printBtn.addEventListener("click", () => printSealPart(keyBox));
  printWitnessBtn.addEventListener("click", () => printSealPart(witnessBox));

  doneBtn.addEventListener("click", () => {
    // Gone from the page as well as from storage: it was shown once.
    keyEl.textContent = "";
    printHead.textContent = "";
    mode = "start";
    render();
  });

  extendBtn.addEventListener("click", async () => {
    try {
      await S.extend(Number(extendLength.value));
    } catch (err) {
      console.warn("[Sieve] could not extend the seal:", err);
    }
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes[S.SEAL_KEY]) return;
    const next = changes[S.SEAL_KEY].newValue;
    current = S.stateOf(next) === "sealed" ? S.normalizeSeal(next) : null;
    render();
  });

  // Days to go, and the moment a seal ends.
  setInterval(render, 60 * 1000);

  return { render };
}

// ===========================================================================
// Sieve Pro — the licence box, and the section the Pro features live in.
// Everything that protects stays free and open source, the Seal included. The
// Pro features (the urge screen, streaks) are not: a store build copies them
// from a private repository over the empty stand-ins in pro/ (see
// pro/README.md). An open-source build keeps the stand-ins, so this section is
// taken out of the page, and every protection works exactly the same.
//
// In a store build the groups are shown to everyone and work only with a
// licence.
// ===========================================================================

function proShortDate(ms) {
  try {
    return new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
  } catch {
    return new Date(ms).toDateString();
  }
}

function setupPro(store) {
  const P = window.SievePro;
  // pro/features.js names the features this build carries: null in an
  // open-source build, where pro/settings.js is an empty stand-in as well.
  const carried = Array.isArray(window.SieveProFeatures) && window.SieveProFeatures.length > 0;
  if (!P || !carried || !window.SieveProSettings) {
    // Gone before setupNav and the finder run, so no link, search or deep
    // link can open a section with nothing in it.
    const section = document.getElementById("section-pro");
    if (section) section.remove();
    return;
  }

  let pro = P.isProState(store.proLicence);
  // Bought, but Polar has not confirmed it in 30 days: nothing offers it for sale.
  let paused = P.isPaused(store.proLicence);

  // The lower price while it lasts, by its name, and when it ends; then the
  // full price.
  const price = P.price();
  for (const el of document.querySelectorAll(".pro-price")) el.textContent = price.label;
  const launch = document.getElementById("pro-launch");
  if (launch && price.launch) {
    const day = price.lastDay.toLocaleDateString(undefined, { day: "numeric", month: "long" });
    launch.textContent = ` (a ${price.name} until ${day}, then ${price.regular})`;
    launch.hidden = false;
  }
  // The button says it too: "$19.24 Christmas price", then "$34.99 once". So
  // does the plate in the index.
  for (const id of ["pro-buy-terms", "nav-pro-terms"]) {
    const terms = document.getElementById(id);
    if (terms && price.launch) terms.textContent = price.name;
  }

  // The plate at the end of the index. It appears once Pro is on sale, or once
  // a key is stored, so a build shipped before the shop opens shows nobody a
  // dead end. Until Supporter is yours it says what it is for; then it thanks
  // you, numbered with the end of your key (the part Settings already shows).
  // Paused, it says so, and never asks to be bought again.
  function renderPlate(raw) {
    const licence = P.normalizeLicence(raw);
    const on = P.isProState(licence);
    const held = P.isPaused(licence);
    document.getElementById("nav-pro").hidden = !(P.isConfigured() || licence);
    document.getElementById("nav-pro-invite").hidden = on || held;
    document.getElementById("nav-pro-thanks").hidden = !on;
    document.getElementById("nav-pro-paused").hidden = !held;
    const no = on || held ? licence.displayKey.split("-").pop().replace(/[^A-Za-z0-9]/g, "") : "";
    for (const el of document.querySelectorAll(".nav-pro-no")) el.textContent = no ? `No. ${no}` : "";
  }

  // The line under each Supporter group while it is asleep offers to unlock
  // it, as written in the page; paused, it says why instead.
  const asWritten = new Map();
  function sayWhy(note) {
    if (!asWritten.has(note)) asWritten.set(note, [...note.childNodes].map((n) => n.cloneNode(true)));
    if (!paused) {
      note.replaceChildren(...asWritten.get(note).map((n) => n.cloneNode(true)));
      return;
    }
    const why = document.createElement("a");
    why.href = "#pro-card";
    why.textContent = "Why";
    note.replaceChildren("Paused until Sieve can confirm your key with Polar. ", why);
  }

  // Each Pro group returns its render(pro); this page needs no list of them.
  const groups = Object.values(window.SieveProSettings.setup(store) || {});
  enhanceSwitchRows(document.getElementById("section-pro"));

  function applyPro() {
    for (const card of document.querySelectorAll(".pro-feature")) {
      card.classList.toggle("is-locked", !pro);
      const note = card.querySelector(".pro-note");
      if (note) {
        note.hidden = pro;
        sayWhy(note);
      }
      for (const control of card.querySelectorAll(".pro-control")) control.disabled = !pro;
    }
    for (const group of groups) if (group && typeof group.render === "function") group.render(pro);
  }

  setupLicence(store, (next, raw) => {
    pro = next;
    paused = P.isPaused(raw);
    applyPro();
    renderPlate(raw);
  });
  applyPro();
  renderPlate(store.proLicence);
}

function setupLicence(store, onChange) {
  const P = window.SievePro;
  const badge = document.getElementById("pro-badge");
  const buyActions = document.getElementById("pro-buy-actions");
  const buyLink = document.getElementById("pro-buy");
  const buyField = document.getElementById("pro-buy-field");
  const ownedField = document.getElementById("pro-owned-field");
  const ownedText = document.getElementById("pro-owned-text");
  const checkedEl = document.getElementById("pro-checked");
  const keyInput = document.getElementById("pro-key");
  const activateBtn = document.getElementById("pro-activate");
  const errorEl = document.getElementById("pro-error");
  const forgetBtn = document.getElementById("pro-forget");
  const forgetError = document.getElementById("pro-forget-error");
  const forgetHint = document.getElementById("pro-forget-hint");
  const portalLink = document.getElementById("pro-portal");
  const recheckBtn = document.getElementById("pro-recheck");
  const recheckError = document.getElementById("pro-recheck-error");

  if (P.checkoutUrl()) {
    buyLink.href = P.checkoutUrl();
    buyActions.hidden = false;
  }
  portalLink.href = P.portalUrl();

  const CONSENT_MSG = "Firefox asks before Sieve sends the key to Polar to check it. Press Activate again and choose Allow.";

  let renders = 0;

  function render(raw) {
    const licence = P.normalizeLicence(raw);
    const on = P.isProState(licence);
    const paused = P.isPaused(licence);
    const asked = ++renders;
    badge.textContent = on ? "Supporter" : paused ? "Paused" : "Free";
    badge.classList.toggle("badge-new", on);
    buyField.hidden = on || paused;
    ownedField.hidden = !licence;
    recheckBtn.hidden = !paused;
    if (!paused) recheckError.textContent = "";
    if (!licence) return;
    const key = licence.displayKey;
    if (on) {
      const places = licence.limit
        ? ` It works in up to ${licence.limit} browsers at once; this one is “${P.deviceLabel()}”.`
        : "";
      ownedText.textContent = `You're a Supporter, with key ${key}.${places} Thank you for supporting Sieve.`;
    } else if (paused) {
      ownedText.textContent =
        `Supporter is paused: Sieve hasn't been able to confirm key ${key} with Polar since ` +
        `${proShortDate(licence.checkedAt)}. It comes back by itself the next time Polar answers, ` +
        "with everything you set up still here.";
      // In Firefox the reason may be its own consent, taken back since.
      P.hasConsent().then((ok) => {
        if (!ok && asked === renders) {
          ownedText.textContent =
            `Supporter is paused: Firefox no longer lets Sieve send key ${key} to Polar, so it ` +
            "can't be confirmed. Press Check again and choose Allow. Everything you set up is still here.";
        }
      });
    } else if (P.awaitsCheck(licence)) {
      ownedText.textContent =
        `Key ${key} has not been confirmed by Polar in this browser, so Supporter stays off until it is. ` +
        "Sieve checks it while these settings are open and you're online.";
    } else if (licence.status === "removed") {
      ownedText.textContent =
        `This browser's place on key ${key} was given back, so Supporter is off here. ` +
        "Enter the key again to take a place back, if one is free.";
    } else if (licence.status === "revoked" || licence.status === "disabled") {
      ownedText.textContent =
        `Key ${key} was refunded or turned off, so Supporter is off. ` +
        "A seal you already started still runs to its date.";
    } else {
      ownedText.textContent = `Key ${key} is not a Sieve Supporter key, so Supporter is off.`;
    }
    forgetHint.hidden = !((on || paused) && licence.activationId);
    checkedEl.textContent = licence.checkedAt ? `Last checked ${proShortDate(licence.checkedAt)}` : "";
  }

  async function activate() {
    const key = keyInput.value.trim();
    errorEl.textContent = "";
    if (!key) {
      errorEl.textContent = "Paste the licence key from your receipt email.";
      return;
    }
    // Firefox's question has to come straight from this click, before
    // anything else is awaited. Everywhere else it is a yes at once.
    const consent = P.askConsent();
    activateBtn.disabled = true;
    activateBtn.textContent = "Checking…";
    let result;
    try {
      result = (await consent) ? await P.activate(key) : { ok: false, offline: true, reason: "no-consent" };
    } catch {
      result = { ok: false, offline: true };
    }
    activateBtn.disabled = false;
    activateBtn.textContent = "Activate";
    if (result.ok) {
      keyInput.value = ""; // the storage listener below shows the rest
    } else if (result.reason === "not-configured") {
      errorEl.textContent = "Sieve Supporter is not on sale yet.";
    } else if (result.reason === "no-consent") {
      errorEl.textContent = CONSENT_MSG;
    } else if (result.offline) {
      errorEl.textContent = "Could not reach the licence check. Check your connection and try again.";
    } else if (result.status === "full") {
      const where = result.limit === 1 ? "one browser" : `${result.limit || "as many"} browsers`;
      errorEl.textContent =
        `That key is already in ${where}, as many as it allows. Remove it from one of them first: ` +
        "in Sieve's settings there, or on your purchases page.";
    } else if (result.status === "revoked" || result.status === "disabled") {
      errorEl.textContent = "That key was refunded or turned off.";
    } else {
      errorEl.textContent = "That key was not recognised. Check it against your receipt email.";
    }
  }

  activateBtn.addEventListener("click", activate);

  // Paused: ask Polar now rather than waiting for the timer. Firefox's
  // question, if its consent was taken back, has to come from this click.
  recheckBtn.addEventListener("click", async () => {
    recheckError.textContent = "";
    const consent = P.askConsent();
    recheckBtn.disabled = true;
    recheckBtn.textContent = "Checking…";
    let result;
    try {
      result = (await consent) ? await P.refreshIfDue() : { checked: false, offline: true, reason: "no-consent" };
    } catch {
      result = { checked: false, offline: true };
    }
    recheckBtn.disabled = false;
    recheckBtn.textContent = "Check again";
    if (result.checked) return; // the storage listener below shows the rest
    recheckError.textContent =
      result.reason === "no-consent"
        ? "Firefox asks before Sieve sends the key to Polar. Press Check again and choose Allow."
        : "Still no answer from Polar. Check your connection, or whether a blocker or firewall on this computer stops api.polar.sh, and try again.";
  });
  keyInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") activate();
  });

  // Pro going away weakens no protection, so taking the key out is not gated.
  forgetBtn.addEventListener("click", async () => {
    forgetError.textContent = "";
    forgetBtn.disabled = true;
    let result;
    try {
      result = await P.release();
    } catch {
      result = { ok: false, offline: true };
    }
    forgetBtn.disabled = false;
    if (!result.ok) {
      forgetError.textContent =
        result.reason === "no-consent"
          ? "Firefox no longer lets Sieve send the key, so this browser keeps its place. Allow it in Firefox's add-on settings, or free the place on your purchases page."
          : "Could not reach the licence check, so this browser keeps its place. Try again when you're online.";
    }
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes[P.LICENCE_KEY]) return;
    const next = changes[P.LICENCE_KEY].newValue;
    render(next);
    onChange(P.isProState(next), next);
  });

  render(store.proLicence);
  // The weekly re-check: a no-op on most loads, and never in the page's way.
  P.refreshIfDue().catch((err) => console.warn("[Sieve] licence check failed:", err));
}

// ===========================================================================
// Doomscroll Stopper (Module 2A) — per-site tracking, limits, today's stats.
// ===========================================================================

const DS_SITE_DEFAULTS = { enabled: false, timeLimitMinutes: 15 };

// Local date "YYYY-MM-DD" — matches the content script and service worker.
function dsTodayStr() {
  const d = new Date();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${m}-${day}`;
}

// Tiny element builder.
function dsEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

// Clamp a number input to a non-negative integer (0 = this limit is off).
function dsClampInt(value) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// One number field with its unit after it — "[ 15 ] min a day" — so a list of
// sites reads as a column of limits rather than the same label repeated on
// every row. The input carries the full name for assistive tech.
function dsLimitField(unitText, value, accessibleName) {
  const wrap = dsEl("label", "ds-limit");
  const input = document.createElement("input");
  input.type = "number";
  input.min = "0";
  input.value = String(value);
  input.className = "ds-limit-input";
  if (accessibleName) input.setAttribute("aria-label", accessibleName);
  wrap.append(input, dsEl("span", "ds-limit-label", unitText));
  return { wrap, input };
}

// Build one site's row: enable checkbox, today's time, and the two limits.
// Custom (user-added) sites also get a remove button; built-in ones don't.
function dsRenderSite(site, settings, minutesToday, onRemove) {
  const row = dsEl("div", "ds-site");

  const head = dsEl("div", "ds-site-head");
  const nameLabel = dsEl("label", "ds-site-toggle");
  const toggle = document.createElement("input");
  toggle.type = "checkbox";
  toggle.checked = settings.enabled;
  nameLabel.append(toggle, dsEl("span", "ds-site-name", site.name));
  head.append(nameLabel);
  head.append(dsEl("span", "ds-site-stat", `${minutesToday} min today`));
  if (onRemove) {
    const removeBtn = dsEl("button", "ds-site-remove", "✕");
    removeBtn.type = "button";
    removeBtn.title = `Stop tracking ${site.name}`;
    removeBtn.setAttribute("aria-label", `Stop tracking ${site.name}`);
    removeBtn.addEventListener("click", () => onRemove(site));
    head.append(removeBtn);
  }
  row.append(head);

  const limits = dsEl("div", "ds-limits");
  const time = dsLimitField("min a day", settings.timeLimitMinutes, `Daily limit for ${site.name}, in minutes`);
  limits.append(time.wrap);
  row.append(limits);

  // Track the last committed limit so we can tell whether an edit weakens it.
  // (0 = "limit off"; a larger number = more lenient — see content/doomscroll.js.)
  let lastLimit = dsClampInt(time.input.value);

  // This site's entry only, and only what changed in it.
  function persist(changed) {
    return updateStored("doomscrollSites", (sites) => {
      sites[site.id] = { ...DS_SITE_DEFAULTS, ...sites[site.id], ...changed };
    });
  }
  function applyDim() {
    row.classList.toggle("is-off", !toggle.checked);
    time.input.disabled = !toggle.checked;
  }

  const offAction = `Turn off Doomscroll limits on ${site.name}`;
  toggle.addEventListener("change", async () => {
    const on = toggle.checked;
    // Turning a site's limit off weakens protection — gate it behind the PIN.
    if (!(await SieveGuardian.gateToggleOff(toggle, offAction))) return;
    toggle.checked = on;
    applyDim();
    await saveSwitch(toggle, on, (enabled) => persist({ enabled }));
    applyDim();
  });
  time.input.addEventListener("change", async () => {
    const next = dsClampInt(time.input.value);
    // Weakening = turning the limit off (→0) or raising it. Strengthening is free.
    // No limit at all is the same change as the switch above, so it goes by the
    // same name; a raise is named with the new limit, and unlocks that one only.
    const weakens = next === 0 ? lastLimit !== 0 : lastLimit !== 0 && next > lastLimit;
    const action = next === 0 ? offAction : `Raise the Doomscroll limit on ${site.name} to ${next} minutes a day`;
    if (weakens && !(await SieveGuardian.confirmUnlock(action, { critical: next === 0 }))) {
      time.input.value = String(lastLimit); // revert (programmatic set won't re-fire change)
      return;
    }
    lastLimit = next;
    time.input.value = String(next);
    persist({ timeLimitMinutes: next });
  });
  applyDim();

  // The same settings, changed in another tab. Updated in place, so the row
  // someone is tabbing through stays; a number half typed here is left alone.
  function show(latest) {
    toggle.checked = !!latest.enabled;
    const untouched = dsClampInt(time.input.value) === lastLimit;
    lastLimit = dsClampInt(latest.timeLimitMinutes);
    if (untouched) time.input.value = String(lastLimit);
    applyDim();
  }
  return { row, show };
}

// Today's total may be stored as { minutes, px } or, in older data, a number.
function dsMinutesToday(stats, siteId, today) {
  const entry = (stats[siteId] || {})[today];
  return entry && typeof entry === "object" ? entry.minutes || 0 : entry || 0;
}

// Drop everything a removed custom site left behind: its limit, its history, any
// break taken from it and any "stopped for today" flag. Otherwise re-adding the same domain later would
// silently resurrect an old limit the user has long forgotten setting.
async function dsForgetSite(siteId) {
  for (const key of ["doomscrollSites", "doomscrollStats", "doomscrollStoppedDates", "doomscrollBreaks"]) {
    await updateStored(key, (sites) => {
      delete sites[siteId];
    });
  }
}

// Load the tracked sites — built-in plus the user's own — render a row each,
// and show today's stats. The "Add your own site" field writes
// doomscrollCustomSites; the service worker watches that key and registers the
// tracker on the new domain, so nothing here has to think about injection.
async function setupDoomscroll(store) {
  const list = document.getElementById("ds-sites");
  const input = document.getElementById("ds-custom-input");
  const addBtn = document.getElementById("ds-custom-add");
  const errorEl = document.getElementById("ds-custom-error");

  const builtin = await SieveDoomscrollSites.loadBuiltin();

  // Per-site settings and today's stats come from the page's batched snapshot.
  let allSettings = store.doomscrollSites || {};
  const rows = new Map(); // site id -> its row's show()
  const stats = store.doomscrollStats;
  const today = dsTodayStr();

  // Seeded from the page's batched snapshot, then kept in step with storage so a
  // second settings tab (or the removal below) is reflected without a reload.
  let customDomains = store.doomscrollCustomSites;

  async function remove(site) {
    // Un-tracking a site removes a limit → weakens protection → gate it.
    if (!(await SieveGuardian.confirmUnlock(`Stop tracking ${site.name}`, { critical: true }))) return;
    customDomains = (await getList("doomscrollCustomSites")).filter(
      (d) => SieveDoomscrollSites.CUSTOM_PREFIX + d !== site.id
    );
    await chrome.storage.local.set({ doomscrollCustomSites: customDomains });
    await dsForgetSite(site.id);
    delete stats[site.id];
    render();
    input.focus(); // the button that was pressed is gone
  }

  function render() {
    const custom = customDomains.map(SieveDoomscrollSites.customConfig);
    list.textContent = "";
    rows.clear();
    const addRow = (site, onRemove) => {
      const minutes = dsMinutesToday(stats, site.id, today);
      const { row, show } = dsRenderSite(site, settingsOf(site.id), Math.round(minutes), onRemove);
      rows.set(site.id, show);
      list.append(row);
    };
    for (const site of builtin) addRow(site);
    for (const site of custom) addRow(site, remove);
  }

  const settingsOf = (id) => ({ ...DS_SITE_DEFAULTS, ...allSettings[id] });

  function add() {
    const domain = normalizeDomain(input.value || "");
    if (!isValidDomain(domain)) {
      errorEl.textContent = "Please enter a valid domain (e.g. example.com).";
      return;
    }
    // A built-in feed already has a row above, with its own limit. Adding it by
    // hand would make a second row that quietly competes with the first.
    const clash = SieveDoomscrollSites.findBuiltin(builtin, domain);
    if (clash) {
      errorEl.textContent = `${clash.name} is already in the list above.`;
      return;
    }
    if (customDomains.includes(domain)) {
      errorEl.textContent = `${domain} is already tracked.`;
      return;
    }
    errorEl.textContent = "";
    // Adding a site adds a limit — that strengthens protection, so it's free.
    customDomains = customDomains.concat([domain]).sort();
    chrome.storage.local.set({ doomscrollCustomSites: customDomains });
    input.value = "";
    render();
  }

  addBtn.addEventListener("click", add);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") add();
  });
  input.addEventListener("input", () => {
    errorEl.textContent = "";
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes.doomscrollCustomSites) return;
    customDomains = changes.doomscrollCustomSites.newValue || [];
    render();
  });
  followKey("doomscrollSites", (sites) => {
    allSettings = sites || {};
    for (const [id, show] of rows) show(settingsOf(id));
  });

  render();
  setupDsCountdown(store);
}

// The countdown bubble on tracked sites (content/countdown.js). Not a
// protection — the limit is enforced with it or without it — so, like
// Appearance, no Guardian gate.
function setupDsCountdown(store) {
  const toggle = document.getElementById("ds-countdown-toggle");
  const optionsEl = document.getElementById("ds-countdown-options");
  const corner = document.getElementById("ds-countdown-corner");
  const size = document.getElementById("ds-countdown-size");
  if (!toggle || !optionsEl || !corner || !size) return;

  // Corner and size show only while it is on, rather than sitting there greyed out.
  wireSwitch(
    toggle,
    "doomscrollCountdown",
    store.doomscrollCountdown !== false,
    "",
    (on) => chrome.storage.local.set({ doomscrollCountdown: on }),
    (on) => {
      optionsEl.hidden = !on;
    }
  );
  for (const [select, key] of [[corner, "doomscrollCountdownCorner"], [size, "doomscrollCountdownSize"]]) {
    select.value = store[key];
    select.addEventListener("change", () => chrome.storage.local.set({ [key]: select.value }));
    followKey(key, (value) => {
      select.value = value;
    });
  }
}

// ===========================================================================
// Search Result Filter — hide or colour-code results on the search page.
//
// The rule list is the interesting part. uBlacklist, where users know this
// feature from, writes the colour into the rule text ("@1*://*.example.com/*")
// because its rules live in one textarea. Sieve's lists are real rows, so the
// colour is a dropdown on the row: same capability, nothing to mistype.
//
// Guardian follows the usual rule — a change that means you see MORE of what you
// asked to hide needs the PIN, everything else is free. So removing a "Hide"
// rule, or turning one into a highlight, is gated; adding rules and picking
// colours is not, because a colour is a preference, not a protection.
// ===========================================================================

// Full-strength colours; content/search-filter.js tints them for the background
// and uses them at full strength for the edge. Chosen to stay distinguishable
// against both a light and a dark results page.
const SF_DEFAULT_COLORS = ["#2ea043", "#3b82f6", "#f59e0b"];
const SF_HIDE = 0;
const SF_SUBS_MESSAGE = "SIEVE_SF_SUBS"; // background/search-filter-subscriptions.js

// "3 h ago". Coarse on purpose: a list is checked once a day.
function sfAgo(timestamp) {
  const minutes = Math.round((Date.now() - timestamp) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

// The line under a list's name: what it holds and how fresh it is, or why the
// last update failed — and that the rules from before still apply.
function sfSubStatus(sub) {
  if (sub.error) {
    return sub.updatedAt
      ? `Couldn't update: ${sub.error}. Still using the copy from ${sfAgo(sub.updatedAt)}.`
      : `Couldn't update: ${sub.error}.`;
  }
  const count = (n, one, many) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
  const parts = [count(sub.hostCount || 0, "site", "sites")];
  if (sub.patternCount) parts.push(count(sub.patternCount, "pattern", "patterns"));
  if (sub.skipped) parts.push(`${count(sub.skipped, "line", "lines")} skipped`);
  if (sub.truncated) parts.push("cut off at 500,000 entries");
  if (sub.updatedAt) parts.push(`updated ${sfAgo(sub.updatedAt)}`);
  if (sub.enabled === false) parts.push("off");
  return parts.join(" · ");
}

function sfEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function sfColorLabel(index) {
  return index === SF_HIDE ? "Hide" : `Colour ${index}`;
}

// A <select> can't paint its own options, so the swatch sits beside it and
// mirrors the choice. "Hide" gets no colour, which is the point of it.
function sfPaintSwatch(swatch, index, colors) {
  const isHide = index === SF_HIDE;
  swatch.style.background = isHide ? "transparent" : colors[index - 1] || "transparent";
  swatch.classList.toggle("is-hide", isHide);
}

function sfBuildSelect(colors, value) {
  const select = sfEl("select", "input sf-select");
  const options = [SF_HIDE, ...colors.map((_, i) => i + 1)];
  for (const index of options) {
    const option = document.createElement("option");
    option.value = String(index);
    option.textContent = sfColorLabel(index);
    select.append(option);
  }
  // A rule pointing at a colour that has since gone falls back to Hide rather
  // than silently doing nothing.
  select.value = options.includes(value) ? String(value) : String(SF_HIDE);
  return select;
}

function setupSearchFilter(store) {
  const master = document.getElementById("search-filter-toggle");
  if (!master) return;
  const hideBlocked = document.getElementById("search-filter-hide-blocked-toggle");
  const hideCount = document.getElementById("search-filter-hide-count-toggle");
  const paletteEl = document.getElementById("search-filter-palette");
  const paletteError = document.getElementById("search-filter-palette-error");
  const addColorBtn = document.getElementById("search-filter-add-color");
  const input = document.getElementById("search-filter-input");
  const addSelect = document.getElementById("search-filter-color");
  const addBtn = document.getElementById("search-filter-add");
  const errorEl = document.getElementById("search-filter-error");
  const listEl = document.getElementById("search-filter-list");

  let colors = store.searchFilterColors.length ? store.searchFilterColors.slice() : SF_DEFAULT_COLORS.slice();
  let rules = store.searchFilterRules.slice();

  const saveColors = () => chrome.storage.local.set({ searchFilterColors: colors });
  const saveRules = () => chrome.storage.local.set({ searchFilterRules: rules });

  // --- master switches ----------------------------------------------------

  // Hiding the count takes away the way back to a hidden result, so it is the
  // stronger setting: on is free, and bringing the count back asks for the lock.
  for (const [el, key, action] of [
    [master, "searchFilterEnabled", "Turn off the Search Result Filter"],
    [hideBlocked, "searchFilterHideBlocked", "Show blocked sites in search results again"],
    [hideCount, "searchFilterHideCount", "Show the count of hidden results again"],
  ]) {
    wireSwitch(el, key, store[key], action, (on) => setModuleState(key, on));
  }

  // --- palette ------------------------------------------------------------

  function renderPalette() {
    paletteEl.textContent = "";
    colors.forEach((value, i) => {
      const row = sfEl("div", "sf-color");
      row.append(sfEl("span", "sf-color-name", sfColorLabel(i + 1)));

      const picker = document.createElement("input");
      picker.type = "color";
      picker.className = "sf-color-input";
      picker.value = value;
      picker.setAttribute("aria-label", `${sfColorLabel(i + 1)} colour`);
      // "input" rather than "change" so the results page follows the picker live.
      picker.addEventListener("input", () => {
        colors[i] = picker.value;
        saveColors();
        renderRules(); // the row swatches use these colours
        renderSubs();
      });

      const removeBtn = sfEl("button", "remove", "✕");
      removeBtn.type = "button";
      removeBtn.title = `Remove ${sfColorLabel(i + 1)}`;
      removeBtn.setAttribute("aria-label", `Remove ${sfColorLabel(i + 1)}`);
      removeBtn.addEventListener("click", () => removeColor(i));

      row.append(picker, removeBtn);
      paletteEl.append(row);
    });
    if (!colors.length) paletteEl.append(sfEl("p", "empty", "No colours yet — every rule can only hide."));
    renderAddSelect();
    renderSubs();
  }

  // Removing a colour that rules or lists still point at would quietly change
  // what they do, so it is refused with the count instead. Renumbering the
  // survivors would be worse: everything below the gap would change colour.
  function removeColor(index) {
    const colorIndex = index + 1;
    const rulesUsing = rules.filter((r) => r.color === colorIndex).length;
    const listsUsing = subs.filter((s) => Number(s.color) === colorIndex).length;
    if (rulesUsing + listsUsing > 0) {
      const what = [];
      if (rulesUsing) what.push(`${rulesUsing} ${rulesUsing === 1 ? "rule" : "rules"}`);
      if (listsUsing) what.push(`${listsUsing} ${listsUsing === 1 ? "list" : "lists"}`);
      paletteError.textContent =
        `${sfColorLabel(colorIndex)} is used by ${what.join(" and ")}. ` +
        `Change ${rulesUsing + listsUsing === 1 ? "it" : "them"} first.`;
      return;
    }
    paletteError.textContent = "";
    colors.splice(index, 1);
    // Rules and lists above the gap shift down with it, so they keep the
    // colour they show.
    rules = rules.map((r) => (r.color > colorIndex ? { ...r, color: r.color - 1 } : r));
    for (const sub of subs) {
      if (Number(sub.color) > colorIndex) askSubs({ action: "update", id: sub.id, changes: { color: Number(sub.color) - 1 } });
    }
    saveColors();
    saveRules();
    renderPalette();
    renderRules();
  }

  addColorBtn.addEventListener("click", () => {
    paletteError.textContent = "";
    colors.push(SF_DEFAULT_COLORS[colors.length % SF_DEFAULT_COLORS.length]);
    saveColors();
    renderPalette();
  });

  // --- the "what to do" dropdown on the add row ---------------------------

  function renderAddSelect() {
    const previous = addSelect.value;
    addSelect.textContent = "";
    for (const index of [SF_HIDE, ...colors.map((_, i) => i + 1)]) {
      const option = document.createElement("option");
      option.value = String(index);
      option.textContent = sfColorLabel(index);
      addSelect.append(option);
    }
    if (previous && [...addSelect.options].some((o) => o.value === previous)) addSelect.value = previous;
  }

  // --- rules --------------------------------------------------------------

  function renderRules() {
    listEl.textContent = "";
    if (!rules.length) {
      listEl.append(sfEl("li", "empty", "Nothing added yet."));
      return;
    }
    rules.forEach((rule, i) => {
      const li = sfEl("li", "sf-rule");
      const swatch = sfEl("span", "sf-swatch");
      sfPaintSwatch(swatch, rule.color, colors);

      const pattern = sfEl("span", "sf-pattern", rule.pattern);

      const select = sfBuildSelect(colors, rule.color);
      select.setAttribute("aria-label", `What to do with ${rule.pattern}`);
      select.addEventListener("change", async () => {
        const next = Number(select.value);
        // Going from Hide to a colour means those results come back — that
        // weakens what the user set up, so it goes through the gate.
        if (rule.color === SF_HIDE && next !== SF_HIDE) {
          if (!(await SieveGuardian.confirmUnlock(`Stop hiding ${rule.pattern} in search results`))) {
            select.value = String(rule.color);
            return;
          }
        }
        rules[i] = { ...rule, color: next };
        saveRules();
        renderRules();
      });

      const removeBtn = sfEl("button", "remove", "✕");
      removeBtn.type = "button";
      removeBtn.title = `Remove ${rule.pattern}`;
      removeBtn.setAttribute("aria-label", `Remove ${rule.pattern}`);
      removeBtn.addEventListener("click", async () => {
        // Same reasoning: dropping a Hide rule puts those results back.
        if (rule.color === SF_HIDE) {
          if (!(await SieveGuardian.confirmUnlock(`Stop hiding ${rule.pattern} in search results`))) return;
        }
        rules = rules.filter((_, j) => j !== i);
        saveRules();
        renderRules();
      });

      li.append(swatch, pattern, select, removeBtn);
      listEl.append(li);
    });
  }

  function add() {
    const pattern = String(input.value || "").trim();
    const result = SieveSearchFilter.validate(pattern);
    if (!result.ok) {
      errorEl.textContent = result.error || "Please enter a site, a domain ending like .edu, or a /regex/.";
      return;
    }
    if (rules.some((r) => r.pattern.toLowerCase() === pattern.toLowerCase())) {
      errorEl.textContent = `${pattern} is already in the list.`;
      return;
    }
    errorEl.textContent = "";
    // Adding a rule is always free: hiding more is strengthening, and a colour
    // is a preference rather than a protection.
    rules = rules.concat([{ pattern, color: Number(addSelect.value) || SF_HIDE }]);
    saveRules();
    input.value = "";
    renderRules();
  }

  addBtn.addEventListener("click", add);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") add();
  });
  input.addEventListener("input", () => {
    errorEl.textContent = "";
  });

  // --- subscribed lists ---------------------------------------------------
  //
  // The service worker downloads, stores and refreshes them; this page asks it
  // to and draws what it writes to searchFilterSubscriptions. Subscribing hides
  // more, so it is free. Unsubscribing, switching a list off, or turning a Hide
  // list into a colour brings results back, so those ask for the lock.
  const subUrl = document.getElementById("sf-sub-url");
  const subColor = document.getElementById("sf-sub-color");
  const subAdd = document.getElementById("sf-sub-add");
  const subError = document.getElementById("sf-sub-error");
  const subList = document.getElementById("sf-sub-list");
  let subs = Array.isArray(store.searchFilterSubscriptions) ? store.searchFilterSubscriptions : [];
  const askSubs = (message) => chrome.runtime.sendMessage({ type: SF_SUBS_MESSAGE, ...message });

  function renderSubColor() {
    const previous = subColor.value;
    subColor.textContent = "";
    for (const index of [SF_HIDE, ...colors.map((_, i) => i + 1)]) {
      const option = document.createElement("option");
      option.value = String(index);
      option.textContent = sfColorLabel(index);
      subColor.append(option);
    }
    if (previous && [...subColor.options].some((o) => o.value === previous)) subColor.value = previous;
  }

  function renderSubs() {
    if (!subList) return;
    renderSubColor();
    subList.textContent = "";
    if (!subs.length) {
      subList.append(sfEl("li", "empty", "No lists yet."));
      return;
    }
    for (const sub of subs) {
      const color = Number(sub.color) || SF_HIDE;
      const li = sfEl("li", "sf-rule sf-sub");
      li.classList.toggle("is-off", sub.enabled === false);

      const swatch = sfEl("span", "sf-swatch");
      sfPaintSwatch(swatch, color, colors);

      const text = sfEl("div", "sf-sub-text");
      text.append(sfEl("span", "sf-sub-name", sub.name));
      text.append(sfEl("span", sub.error ? "sf-sub-meta is-error" : "sf-sub-meta", sfSubStatus(sub)));
      text.append(sfEl("span", "sf-sub-url", sub.url));

      const select = sfBuildSelect(colors, color);
      select.setAttribute("aria-label", `What to do with results from ${sub.name}`);
      select.addEventListener("change", async () => {
        const next = Number(select.value);
        if (color === SF_HIDE && next !== SF_HIDE) {
          if (!(await SieveGuardian.confirmUnlock(`Stop hiding results from ${sub.name}`))) {
            select.value = String(color);
            return;
          }
        }
        askSubs({ action: "update", id: sub.id, changes: { color: next } });
      });

      const update = sfEl("button", "btn btn-quiet", "Update");
      update.type = "button";
      update.setAttribute("aria-label", `Update ${sub.name} now`);
      update.addEventListener("click", async () => {
        update.disabled = true;
        update.textContent = "Updating…";
        await askSubs({ action: "refresh", id: sub.id });
        update.disabled = false;
        update.textContent = "Update";
      });

      const toggle = sfEl("label", "switch");
      const toggleInput = document.createElement("input");
      toggleInput.type = "checkbox";
      toggleInput.checked = sub.enabled !== false;
      toggleInput.setAttribute("aria-label", `Use ${sub.name}`);
      toggle.append(toggleInput, sfEl("span", "slider"));
      toggleInput.addEventListener("change", async () => {
        if (!(await SieveGuardian.gateToggleOff(toggleInput, `Turn off the list ${sub.name}`))) return;
        askSubs({ action: "update", id: sub.id, changes: { enabled: toggleInput.checked } });
      });

      const remove = sfEl("button", "remove", "✕");
      remove.type = "button";
      remove.title = `Unsubscribe from ${sub.name}`;
      remove.setAttribute("aria-label", `Unsubscribe from ${sub.name}`);
      remove.addEventListener("click", async () => {
        if (!(await SieveGuardian.confirmUnlock(`Unsubscribe from ${sub.name}`, { critical: true }))) return;
        askSubs({ action: "remove", id: sub.id });
      });

      li.append(swatch, text, select, update, toggle, remove);
      subList.append(li);
    }
  }

  async function subscribe() {
    const url = subUrl.value.trim();
    subError.textContent = "";
    if (!/^https?:\/\/\S+/i.test(url)) {
      subError.textContent = "Enter the full address of the list, starting with https://";
      return;
    }
    subAdd.disabled = true;
    subAdd.textContent = "Subscribing…";
    try {
      const result = await askSubs({ action: "add", url, color: Number(subColor.value) || SF_HIDE });
      if (result && result.ok) subUrl.value = "";
      else subError.textContent = (result && result.error) || "Could not subscribe to that list.";
    } finally {
      subAdd.disabled = false;
      subAdd.textContent = "Subscribe";
    }
  }

  if (subAdd) {
    subAdd.addEventListener("click", subscribe);
    subUrl.addEventListener("keydown", (e) => {
      if (e.key === "Enter") subscribe();
    });
    subUrl.addEventListener("input", () => {
      subError.textContent = "";
    });
  }

  // Keep a second settings tab (and the popup) in step.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes.searchFilterSubscriptions) {
      subs = changes.searchFilterSubscriptions.newValue || [];
      renderSubs();
    }
    if (changes.searchFilterColors) {
      colors = changes.searchFilterColors.newValue || [];
      renderPalette();
      renderRules();
    }
    if (changes.searchFilterRules) {
      rules = changes.searchFilterRules.newValue || [];
      renderRules();
    }
  });

  // A first run has no stored palette; persist the default so the content
  // script and this page agree about what "Colour 1" means.
  if (!store.searchFilterColors.length) saveColors();

  renderPalette();
  renderRules();
  renderSubs();
}

// ===========================================================================
// Dark Pattern Blocker (Module 3A) — master + per-type toggles.
// Moved here from the popup. Each toggle writes its own storage key (via the
// service worker); content/dark-patterns.js watches those keys and reacts.
// Turning a toggle OFF weakens protection, so it goes through the Guardian gate.
// ===========================================================================

const DARK_PATTERN_TYPES = [
  { key: "darkPatternTimersEnabled", id: "dark-pattern-timers-toggle", name: "fake countdown and deadline catching" },
  { key: "darkPatternGuiltCopyEnabled", id: "dark-pattern-guilt-copy-toggle", name: "guilt-trip copy rewriting" },
  { key: "darkPatternCheckboxesEnabled", id: "dark-pattern-checkboxes-toggle", name: "pre-ticked checkbox highlighting" },
  { key: "darkPatternCookiesEnabled", id: "dark-pattern-cookies-toggle", name: "cookie banner fixing" },
  // Opt-in, OFF by default (unlike the others). Sits under the same master
  // switch and reuses the same gate/persist plumbing; only its default differs.
  { key: "darkPatternCookieAutoRejectEnabled", id: "dark-pattern-cookie-autoreject-toggle", name: "auto-rejecting non-essential cookies", default: false },
  { key: "darkPatternScarcityEnabled", id: "dark-pattern-scarcity-toggle", name: "fake scarcity dimming" },
  { key: "darkPatternTrialsEnabled", id: "dark-pattern-trials-toggle", name: "free-trial warnings" },
  { key: "darkPatternSocialProofEnabled", id: "dark-pattern-social-proof-toggle", name: "fake popularity hiding" },
];

function setupDarkPatterns(store) {
  const master = document.getElementById("dark-patterns-toggle");
  if (!master) return;
  const subs = DARK_PATTERN_TYPES.map((t) => ({ ...t, el: document.getElementById(t.id) }));

  function setSubsDisabled(disabled) {
    for (const s of subs) if (s.el) s.el.disabled = disabled;
  }

  wireSwitch(
    master,
    "darkPatternsEnabled",
    store.darkPatternsEnabled,
    "Turn off the Dark Pattern Blocker",
    (on) => setModuleState("darkPatternsEnabled", on),
    (on) => setSubsDisabled(!on)
  );
  for (const s of subs) {
    if (s.el) wireSwitch(s.el, s.key, store[s.key], `Turn off ${s.name}`, (on) => setModuleState(s.key, on));
  }

  setupTellsStrictness(store);
  setupClaimMemory();

  // Live counter under the auto-reject toggle: "Auto-rejected cookies on X sites
  // this week". The tally is written by content/cookie-autoreject.js into
  // cookieAutoRejectStats; here we just render the current week's figure and keep
  // it fresh as more sites are handled. Week id = this week's Monday (matches the
  // driver), so a new week resets the number automatically.
  const countEl = document.getElementById("cookie-autoreject-count");
  if (countEl) {
    const thisWeekKey = () => {
      const d = new Date();
      d.setHours(0, 0, 0, 0);
      d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); // back to Monday
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, "0");
      const day = String(d.getDate()).padStart(2, "0");
      return `${y}-${m}-${day}`;
    };
    const render = (stats) => {
      const n = stats && stats.weekKey === thisWeekKey() ? stats.count || 0 : 0;
      countEl.textContent = `Auto-rejected cookies on ${n} ${n === 1 ? "site" : "sites"} this week`;
    };
    render(store.cookieAutoRejectStats);
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && changes.cookieAutoRejectStats) render(changes.cookieAutoRejectStats.newValue);
    });
  }
}

// How firmly the Dark Pattern Blocker answers what it finds: Gentle labels,
// Balanced fixes what's likely and covers what's proven, Firm covers anything
// likely. Moving GENTLER weakens protection, so it goes through the lock;
// moving firmer is free, like every other strengthening change.
const TELLS_STRICTNESS_ORDER = ["gentle", "balanced", "firm"];

function setupTellsStrictness(store) {
  setupLadder(
    "tellsStrictness",
    "tellsStrictness",
    TELLS_STRICTNESS_ORDER,
    store.tellsStrictness,
    (level) => `Set the Dark Pattern Blocker to ${level[0].toUpperCase()}${level.slice(1)}`
  );
}

// The Claim Ledger lives in the service worker (background/tells.js); this
// shows how much it holds and lets the user empty it. Forgetting is not gated:
// it costs Sieve its evidence, not the user any protection they switched on.
function setupClaimMemory() {
  const countEl = document.getElementById("claims-count");
  const forget = document.getElementById("claims-forget");
  if (!countEl || !forget) return;

  function render(n) {
    countEl.textContent =
      n === 0 ? "Remembering nothing yet" : `Remembering ${n} claim${n === 1 ? "" : "s"} from the last 30 days`;
    forget.disabled = n === 0;
  }

  chrome.runtime
    .sendMessage({ type: "sieve:claims-info" })
    .then((info) => render(info && typeof info.count === "number" ? info.count : 0))
    .catch(() => render(0));

  forget.addEventListener("click", async () => {
    forget.disabled = true;
    try {
      await chrome.runtime.sendMessage({ type: "sieve:claims-forget" });
      render(0);
      countEl.textContent = "Forgotten. Sieve starts again from your next visit.";
    } catch {
      forget.disabled = false;
    }
  });
}

// ===========================================================================
// Toxic Comment Hider — per-site toggles. Moved here from the popup; stored
// together in the toxicSiteToggles object (absent entry = on).
// ===========================================================================

const TOXIC_SITES = [
  { key: "youtube", id: "toxic-site-youtube", name: "YouTube" },
  { key: "reddit", id: "toxic-site-reddit", name: "Reddit" },
  { key: "twitter", id: "toxic-site-twitter", name: "X (Twitter)" },
  { key: "disqus", id: "toxic-site-disqus", name: "Disqus" },
];

function setupToxicSites(store) {
  const sites = TOXIC_SITES.map((s) => ({ ...s, el: document.getElementById(s.id) }));
  if (!sites.some((s) => s.el)) return;

  const show = (toggles) => {
    for (const s of sites) if (s.el) s.el.checked = !toggles || toggles[s.key] !== false; // absent = on
  };

  for (const s of sites) {
    if (!s.el) continue;
    s.el.addEventListener("change", async () => {
      const on = s.el.checked;
      if (!(await SieveGuardian.gateToggleOff(s.el, `Turn off toxic-comment hiding on ${s.name}`))) return;
      await saveSwitch(s.el, on, () =>
        updateStored("toxicSiteToggles", (toggles) => {
          toggles[s.key] = on;
        })
      );
    });
  }
  show(store.toxicSiteToggles);
  followKey("toxicSiteToggles", show);
}

// ===========================================================================
// Protection Dashboard — today / week stats from the shared stats store.
// ===========================================================================

// The dashboard is split into two labelled sections: things Sieve cleaned up on
// the page you were on, and whole websites it kept you off. Each row's `combine`
// lists every stats key that rolls into it (e.g. Malware & Phishing folds in the
// separately-recorded "cryptojacking" blocks so they aren't lost).
const DASHBOARD_GROUPS = [
  {
    title: "On-page protection",
    rows: [
      { key: "toxicComments", label: "Toxic comments" },
      { key: "darkPatterns", label: "Dark patterns" },
      { key: "popupHijacks", label: "Popup & click hijacks" },
      { key: "badLanguage", label: "Bad language", combine: ["badLanguage"] },
      { key: "cookieAutoReject", label: "Cookie banners auto-rejected", combine: ["cookieAutoReject"] },
      // Here rather than in "Ads", and the group comment below is
      // the reason: meters scale against the busiest row in their OWN section.
      // A page yields one or two floating players against thousands of blocked
      // requests, so sharing a section with the request counters would draw
      // this as a permanently empty meter.
      { key: "floatVideo", label: "Floating videos un-stuck" },
    ],
  },
  {
    // Its own section rather than rows inside "On-page protection", and not only
    // for tidiness: meters scale against the busiest row in their OWN section,
    // and a tier that stops thousands of requests a day would flatten every
    // other meter on the page to nothing if it shared one.
    // (A "Tracking requests" row, adTrackers, was here until tracker blocking
    // was removed in 1.5.1.)
    title: "Ads",
    rows: [
      { key: "adNetworks", label: "Ad-network requests" },
      { key: "youtubeAds", label: "YouTube ads" },
      { key: "facebookAds", label: "Facebook ads" },
      { key: "antiAdblock", label: "Ad-blocker walls cleared" },
      { key: "adSlots", label: "Empty ad slots hidden" },
    ],
  },
  {
    title: "Blocked websites",
    rows: [
      { key: "gambling", label: "Gambling & prediction markets", combine: ["gambling", "predictionMarkets"] },
      { key: "scam", label: "Financial scams", combine: ["scam", "fraud"] },
      { key: "trading", label: "Trading & MLM", combine: ["trading", "mlm"] },
      { key: "malware", label: "Malware & phishing", combine: ["malware", "cryptojacking"] },
      { key: "piracy", label: "Piracy & illegal streaming", combine: ["piracy"] },
      { key: "aiSlop", label: "AI content farms", combine: ["aiSlop"] },
      { key: "goreShock", label: "Gore & shock", combine: ["goreShock"] },
      { key: "dating", label: "Dating sites", combine: ["dating"] },
      // All four Game Blocker groups roll up into one row (blocked.js maps every
      // games-* category to the single "games" stats key).
      { key: "games", label: "Game sites", combine: ["games"] },
      // Same roll-up for the three AI Blocker groups (blocked.js maps every
      // ai-* category to the single "aiSites" stats key). Distinct from the
      // "AI content farms" row above, which counts blocked AI spam sites.
      { key: "aiSites", label: "AI tools", combine: ["aiSites"] },
      { key: "customBlocked", label: "Your blocked sites", combine: ["customBlocked"] },
      { key: "urlShortener", label: "Short links resolved and blocked", combine: ["urlShortener"] },
    ],
  },
];

function dashboardValue(stats, row) {
  const keys = row.combine || [row.key];
  return keys.reduce((sum, k) => sum + (stats[k] || 0), 0);
}

// Usage Insights — the report is a few hundred lines of chart drawing, so it
// lives in options/usage-insights.js and is imported on demand rather than
// parsed on every page load. A failure to load leaves the settings card usable
// and only costs the report below it.
async function setupUsageSection(store) {
  if (!document.getElementById("section-usage")) return;
  try {
    const mod = await import("./usage-insights.js");
    await mod.setupUsageInsights(store);
  } catch (err) {
    console.error("[Sieve] could not load the Usage Insights report", err);
    const report = document.getElementById("usage-report");
    if (report) {
      report.hidden = false;
      report.textContent = "";
      const note = document.createElement("div");
      note.className = "dashboard-empty";
      note.textContent = "Unable to load the screen-time report.";
      report.append(note);
    }
  }
}

// The Overview reads like the contents page of a report: one line per
// category, label · · · · count, where the dotted leader doubles as the meter —
// the filled holes are that row's share of the busiest row in its group. It is
// the landing view, so the breakdown is always shown rather than folded behind
// a click.
async function setupDashboard() {
  const numEl = document.getElementById("dashboard-total-num");
  const labelEl = document.getElementById("dashboard-total-label");
  const subEl = document.getElementById("dashboard-total-sub");
  const gridEl = document.getElementById("dashboard-grid");
  const tabsEl = document.getElementById("dashboard-tabs");
  if (!gridEl) return;

  let getStats;
  try {
    const statsMod = await import("../common/stats.js");
    getStats = statsMod.getStats;
  } catch (err) {
    console.error("[Sieve] Dashboard could not load stats module", err);
    gridEl.textContent = "";
    gridEl.append(svEl("div", "dashboard-empty", "Unable to load the activity totals."));
    if (tabsEl) tabsEl.hidden = true;
    return;
  }

  let currentPeriod = "today";

  // One ledger line. `max` is the busiest value in its group, so meters scale
  // within their own group.
  function renderItem(row, value, max) {
    const pct = max ? Math.max(4, Math.round((value / max) * 100)) : 0;
    const item = svEl("div", "dashboard-item");
    const bar = svEl("span", "dashboard-item-bar");
    bar.setAttribute("aria-hidden", "true");
    const fill = svEl("span", "dashboard-item-bar-fill");
    fill.style.width = `${pct}%`;
    bar.append(fill);
    item.append(
      svEl("span", "dashboard-item-label", row.label),
      bar,
      svEl("span", "dashboard-item-count", value.toLocaleString())
    );
    return item;
  }

  async function render() {
    const stats = await getStats(currentPeriod);
    const periodLabel = currentPeriod === "week" ? "this week" : "today";

    gridEl.textContent = "";
    let grandTotal = 0;
    let activeCount = 0;

    for (const group of DASHBOARD_GROUPS) {
      // Value per category, then split into "active" (>0, busiest first) and the
      // quiet remainder, which collapses into a single line.
      const rows = group.rows.map((row) => ({ row, value: dashboardValue(stats, row) }));
      const subtotal = rows.reduce((sum, r) => sum + r.value, 0);
      const active = rows.filter((r) => r.value > 0).sort((a, b) => b.value - a.value);
      const quiet = rows.length - active.length;
      const max = active.length ? active[0].value : 0;
      grandTotal += subtotal;
      activeCount += active.length;

      const groupEl = svEl("section", "dashboard-group");
      const head = svEl("div", "dashboard-group-head");
      const title = svEl("h2", "dashboard-group-title", group.title);
      head.append(title, svEl("span", "dashboard-group-total", subtotal.toLocaleString()));
      groupEl.setAttribute("aria-label", group.title);
      groupEl.append(head);

      const list = svEl("div", "dashboard-group-list");
      for (const { row, value } of active) list.append(renderItem(row, value, max));
      if (quiet > 0) {
        list.append(
          svEl(
            "p",
            "dashboard-quiet",
            active.length === 0
              ? `Nothing in this group ${periodLabel}.`
              : `${quiet} more ${quiet === 1 ? "category" : "categories"} with nothing to block ${periodLabel}.`
          )
        );
      }
      groupEl.append(list);
      gridEl.append(groupEl);
    }

    if (numEl) numEl.textContent = grandTotal.toLocaleString();
    if (labelEl) labelEl.textContent = `thing${grandTotal === 1 ? "" : "s"} blocked ${periodLabel}`;
    if (subEl) {
      subEl.textContent =
        grandTotal === 0
          ? "Nothing to block yet — you're all clear."
          : `Across ${activeCount} active ${activeCount === 1 ? "filter" : "filters"} ${periodLabel}.`;
    }
  }

  function setPeriod(period) {
    currentPeriod = period;
    if (tabsEl) {
      for (const btn of tabsEl.querySelectorAll(".dashboard-tab")) {
        const on = btn.dataset.period === period;
        btn.classList.toggle("active", on);
        btn.setAttribute("aria-selected", String(on));
      }
    }
    render();
  }

  if (tabsEl) {
    tabsEl.addEventListener("click", (e) => {
      const btn = e.target.closest(".dashboard-tab");
      if (!btn) return;
      setPeriod(btn.dataset.period);
    });
  }

  await render();

  // Refresh when the shared stats store changes.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.sieveStats) render();
  });
}

// ===========================================================================
// Christmas 2026 — the maker's note above Warden (markup in options.html).
// ===========================================================================

// Shown from 1 December through New Year's Day by this computer's calendar,
// the days of the Christmas price (SievePro.CONFIG.launch), and not outside
// them: it appears and goes by itself, with no update.
const HOLIDAY_STARTS = new Date(2026, 11, 1).getTime();
const HOLIDAY_ENDS = new Date(2027, 0, 2).getTime();

function setupHoliday(now = Date.now()) {
  const section = document.getElementById("holiday");
  const band = document.getElementById("holiday-band");
  const folded = document.getElementById("holiday-folded");
  const hideBtn = document.getElementById("holiday-hide");
  if (!section || !band || !folded || !hideBtn) return;
  if (now < HOLIDAY_STARTS || now >= HOLIDAY_ENDS) {
    section.remove();
    return;
  }

  // Open on every visit. The × folds it to its one-line bar for this visit
  // only, and the bar's "Show" opens it again; nothing is kept.
  function setFolded(isFolded) {
    band.hidden = isFolded;
    folded.hidden = !isFolded;
  }
  hideBtn.addEventListener("click", () => {
    setFolded(true);
    folded.focus();
  });
  folded.addEventListener("click", () => {
    setFolded(false);
    hideBtn.focus();
  });
  setFolded(false);

  // A build without Supporter has no Supporter page (setupPro removed it), so
  // nothing to point at, and no price to take 45% off.
  if (!document.getElementById("section-pro")) {
    const sieve = document.getElementById("holiday-gift-sieve");
    if (sieve) sieve.hidden = true;
  }

  // BlockNSFW's store differs per browser. Edge's user agent also carries
  // "Chrome/", so it is asked first; anything else is the Chrome Web Store.
  const blocknsfw = document.getElementById("holiday-blocknsfw");
  if (blocknsfw) {
    const ua = navigator.userAgent;
    const url = /Firefox\//.test(ua)
      ? blocknsfw.dataset.storeFirefox
      : /Edg\//.test(ua)
        ? blocknsfw.dataset.storeEdge
        : blocknsfw.dataset.storeChrome;
    if (url) blocknsfw.href = url;
  }
}

// ===========================================================================
// Warden — the pine band at the top of the Overview (markup in options.html).
// ===========================================================================

function setupWarden(store) {
  const band = document.getElementById("warden-band");
  const folded = document.getElementById("warden-folded");
  const hideBtn = document.getElementById("warden-hide");
  if (!band || !folded || !hideBtn) return;

  // The × folds the band to its one-line bar rather than removing it, and the
  // bar's "Show" opens it again. Either way the choice is kept for next time.
  function setFolded(isFolded) {
    band.hidden = isFolded;
    folded.hidden = !isFolded;
  }
  hideBtn.addEventListener("click", () => {
    setFolded(true);
    folded.focus();
    chrome.storage.local.set({ wardenFolded: true });
  });
  folded.addEventListener("click", () => {
    setFolded(false);
    hideBtn.focus();
    chrome.storage.local.set({ wardenFolded: false });
  });
  setFolded(!!store.wardenFolded);
}

// ===========================================================================
// On X — the maker's social account, under Warden (markup in options.html).
// ===========================================================================

function setupXNote(store) {
  const band = document.getElementById("x-note-band");
  const folded = document.getElementById("x-note-folded");
  const hideBtn = document.getElementById("x-note-hide");
  if (!band || !folded || !hideBtn) return;

  // Like Warden: the × folds it to its one-line bar, the bar's "Show" opens it
  // again, and either way the choice is kept for next time.
  function setFolded(isFolded) {
    band.hidden = isFolded;
    folded.hidden = !isFolded;
  }
  hideBtn.addEventListener("click", () => {
    setFolded(true);
    folded.focus();
    chrome.storage.local.set({ xNoteFolded: true });
  });
  folded.addEventListener("click", () => {
    setFolded(false);
    hideBtn.focus();
    chrome.storage.local.set({ xNoteFolded: false });
  });
  setFolded(!!store.xNoteFolded);
}

// --- Warden on Product Hunt --------------------------------------------------
// Launch day is Saturday 5 December 2026, from 12:01 AM Pacific (PST, UTC−8)
// until midnight Pacific, when Product Hunt's day ends. Before it, the row in
// the band says when; on the day, it asks for the upvote; after it, the row is
// gone, so an install still on this release never points at an old launch.
// The row and its link are in options.html; this picks the phase and its words.
const WARDEN_LAUNCH = {
  start: Date.UTC(2026, 11, 5, 8, 1), // 12:01 AM PST
  end: Date.UTC(2026, 11, 6, 8, 0), // midnight PST: launch day is over
};

function wardenLaunchPhase(now = Date.now()) {
  if (now < WARDEN_LAUNCH.start) return "soon";
  if (now < WARDEN_LAUNCH.end) return "live";
  return "over";
}

// "Saturday 4:01 PM" in the reader's time zone, or "" when that is Pacific
// anyway (the row already says 12:01 AM Pacific).
function wardenLaunchLocalTime(timeZone) {
  const opts = { weekday: "long", hour: "numeric", minute: "2-digit" };
  const here = new Intl.DateTimeFormat(undefined, { ...opts, timeZone }).format(WARDEN_LAUNCH.start);
  const pacific = new Intl.DateTimeFormat(undefined, { ...opts, timeZone: "America/Los_Angeles" }).format(WARDEN_LAUNCH.start);
  return here === pacific ? "" : here.replace(/\s/g, " "); // one piece: never "4:01 / PM"
}

function setupWardenLaunch(now = Date.now()) {
  const row = document.getElementById("warden-launch");
  if (!row) return;
  const phase = wardenLaunchPhase(now);
  row.hidden = phase === "over";
  if (phase === "over") return;

  const when = document.getElementById("warden-launch-when");
  const text = document.getElementById("warden-launch-text");
  const cta = document.getElementById("warden-launch-cta");
  const folded = document.getElementById("warden-folded-line");
  if (phase === "soon") {
    const local = wardenLaunchLocalTime();
    if (local && text) text.textContent += ` That's ${local} where you are.`;
    if (folded) folded.textContent = "On Product Hunt 5 December · open beta";
  } else {
    if (when) when.textContent = "Live on Product Hunt · today";
    if (text) text.textContent = "Warden is on Product Hunt today. An upvote helps more people find it.";
    if (cta) cta.textContent = "Upvote Warden";
    if (folded) folded.textContent = "Live on Product Hunt today · open beta";
  }
}

// ===========================================================================
// Announcement banner — a backend-free way to show a message to all users.
// Host a small JSON file in the repo and edit it to broadcast; the options page
// fetches it on open. No account, no database. Expected shape (all optional
// except `message`):
//   {
//     "id": "2026-07-release",     // change this whenever you post a NEW message
//     "active": true,               // set false to hide without deleting
//     "level": "info",              // info | update | warning (styles the accent)
//     "title": "Sieve 1.3 is out",
//     "message": "What's new: …",
//     "url": "https://…",           // optional call-to-action link (default / Chrome)
//     "urlFirefox": "https://…",    // optional override used only on Firefox —
//                                    // e.g. an addons.mozilla.org link when `url`
//                                    // points at the Chrome Web Store. Falls back
//                                    // to `url` when omitted.
//     "linkText": "Read more"
//   }
// ---------------------------------------------------------------------------
// Point this at the raw file in YOUR repo after pushing (replace the username).
// raw.githubusercontent.com serves the file directly; <all_urls> host permission
// lets the extension page fetch it.
const ANNOUNCEMENT_URL =
  "https://raw.githubusercontent.com/codepurse/Sieve/main/announcement.json";

// Firefox extension pages load from moz-extension://; every Chromium browser
// (Chrome, Edge, Brave, Opera) uses chrome-extension://. No special permission
// needed — this just reads the current page's own URL scheme.
const IS_FIREFOX = location.protocol === "moz-extension:";

async function setupAnnouncement() {
  const el = document.getElementById("announcement");
  if (!el) return;

  let data;
  try {
    const res = await fetch(ANNOUNCEMENT_URL, { cache: "no-cache" });
    if (!res.ok) return; // 404 (not posted yet) / server error → show nothing
    data = await res.json();
  } catch {
    return; // offline / blocked / malformed → fail silently, never nag
  }

  // No dismiss: the note sits in the sidebar's margin, out of the way, and
  // stays while the file says it is active. `active: false` is the off switch.
  if (!data || data.active === false || !data.message) return;

  const titleEl = document.getElementById("announcement-title");
  const textEl = document.getElementById("announcement-text");
  const linkEl = document.getElementById("announcement-link");

  // Text only (never innerHTML) — the message is trusted content, but rendering
  // it as text keeps the banner XSS-proof regardless of what's in the file.
  if (titleEl) {
    titleEl.textContent = data.title || "";
    titleEl.hidden = !data.title;
  }
  if (textEl) textEl.textContent = data.message;

  el.dataset.level = ["info", "update", "warning"].includes(data.level) ? data.level : "info";

  // Optional link — Firefox gets `urlFirefox` when provided (e.g. an AMO page
  // instead of a Chrome Web Store one), otherwise everyone gets `url`. Only
  // rendered if the resolved value is a real http(s) URL.
  const linkUrl = (IS_FIREFOX && data.urlFirefox) || data.url;
  if (linkEl && linkUrl && /^https?:\/\//i.test(String(linkUrl))) {
    linkEl.href = linkUrl;
    linkEl.textContent = data.linkText || "Learn more";
    linkEl.hidden = false;
  }

  el.hidden = false;
}
