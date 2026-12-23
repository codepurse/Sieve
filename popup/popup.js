// Sieve popup — controls the module toggles.
// Quick on/off lives here; the detailed per-module configuration (dark-pattern
// sub-types, toxic per-site toggles) lives on the options page.
// See options/options.js.

const SET_MODULE_STATE = "SET_MODULE_STATE";

// Settings › Supporter › Your popup shows this page in a frame, live, as
// popup.html?preview. There it speaks about the web page used last, since the
// tab it is in is the settings page, and it tells the frame its height.
const PREVIEW = new URLSearchParams(location.search).has("preview");

// The tab this popup speaks about: the one it opened over, or in the preview
// the web page used last. Asked once.
let pageTabAsked = null;
function pageTab() {
  if (!pageTabAsked) {
    pageTabAsked = (async () => {
      try {
        if (!PREVIEW) {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          return tab || null;
        }
        const tabs = (await chrome.tabs.query({})).filter((t) => /^https?:/.test(t.url || ""));
        tabs.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
        return tabs[0] || null;
      } catch {
        return null;
      }
    })();
  }
  return pageTabAsked;
}

// Show "On" / "Off" next to a module name.
function updateLabel(label, enabled) {
  label.textContent = enabled ? "On" : "Off";
  label.classList.toggle("is-on", enabled);
}

// Wire one module toggle: reflect the saved state, save + apply on change, and
// follow it when Settings changes it.
// Turning a module OFF is a protection-weakening action, so it goes through the
// Guardian gate (asks for the PIN when one is set); turning it ON is always free.
async function wireToggle(toggle, label, storageKey, moduleName, defaultEnabled = true) {
  const show = (on) => {
    toggle.checked = !!on;
    updateLabel(label, !!on);
  };

  toggle.addEventListener("change", async () => {
    // Read before the lock asks: a change from elsewhere can move the switch
    // while its dialog is open.
    const on = toggle.checked;
    if (!(await SieveGuardian.gateToggleOff(toggle, `Turn off ${moduleName}`))) return;
    show(on);
    showToggleProblem(toggle, "");
    if (await setModuleState(storageKey, on)) return;
    if (toggle.checked === on) show(!on);
    showToggleProblem(toggle, "That didn't go through, so nothing changed. Try again.");
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes[storageKey]) return;
    const { newValue } = changes[storageKey];
    show(newValue === undefined ? defaultEnabled : newValue);
  });

  const stored = await chrome.storage.local.get({ [storageKey]: defaultEnabled });
  show(stored[storageKey]);
}

// Ask the service worker to switch a module; resolves whether it did. It saves
// the setting first and applies it second, so after a failure the setting is
// put back too: what is saved, shown and enforced should be the same thing.
// (options.js does the same for the switches in Settings.)
async function setModuleState(key, enabled) {
  let reply;
  try {
    reply = await chrome.runtime.sendMessage({ type: SET_MODULE_STATE, key, enabled });
  } catch (err) {
    reply = { error: String((err && err.message) || err) };
  }
  if (reply && reply.ok) return true;
  console.error("[Sieve] could not switch", key, (reply && reply.error) || "no answer from the service worker");
  const stored = await chrome.storage.local.get(key);
  if (stored[key] === enabled) await chrome.storage.local.set({ [key]: !enabled });
  return false;
}

// One line under a switch's description; "" clears it.
function showToggleProblem(toggle, text) {
  const info = toggle.closest(".toggle-row").querySelector(".toggle-info");
  let note = info.querySelector(".toggle-error");
  if (!note) {
    if (!text) return;
    note = document.createElement("span");
    note.className = "toggle-error";
    note.setAttribute("role", "alert");
    info.append(note);
  }
  note.textContent = text;
  note.hidden = !text;
}

document.addEventListener("DOMContentLoaded", () => {
  fillVersion();
  if (PREVIEW) setupPreview();

  // The parts below the band, in the order chosen in Your popup. They wait
  // unseen until it is known (a storage read), so they never visibly jump.
  setupArrangement();
  arrangePopup();

  wireToggle(
    document.getElementById("bad-language-toggle"),
    document.getElementById("bad-language-state"),
    "badLanguageEnabled",
    "the Bad Language Filter"
  );
  wireToggle(
    document.getElementById("gambling-toggle"),
    document.getElementById("gambling-state"),
    "gamblingEnabled",
    "the Gambling Blocker"
  );
  wireToggle(
    document.getElementById("doomscroll-toggle"),
    document.getElementById("doomscroll-state"),
    "doomscrollEnabled",
    "the Doomscroll Stopper",
    false // opt-in: off by default on first run
  );

  document.getElementById("open-settings").addEventListener("click", () => {
    chrome.runtime.openOptionsPage();
  });
  setupFind();

  setupReceipt();
  setupDarkPatterns();
  setupToxicHider();
  setupPopupHijack();

  // The status stamp and the top under it, kept live.
  setupTop();
  updateStatusBanner();
  updateTop();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && STATUS_KEYS.some((k) => changes[k])) updateStatusBanner();
    if (area === "local" && TOP_KEYS.some((k) => changes[k])) updateTop();
    if (area === "local" && (changes[POPUP_KEY] || changes.proLicence)) arrangePopup();
  });
});

// ===========================================================================
// Header version badge + protection summary banner.
// ===========================================================================

// [storageKey, defaultEnabled] for every independent protection toggle in Sieve
// — the core popup modules PLUS the Site-Blocking opt-ins (prediction markets,
// Financial Protection, Safety Shield). The summary banner counts how many are
// on, so enabling e.g. three Safety Shield lists is now reflected instead of
// ignored. (Dark-pattern sub-types live under darkPatternsEnabled and Guardian
// is a lock rather than a filter, so neither is counted here.)
const MODULE_DEFAULTS = {
  // Core modules (shown in the popup)
  badLanguageEnabled: true,
  gamblingEnabled: true,
  doomscrollEnabled: false,
  darkPatternsEnabled: true,
  toxicHiderEnabled: true,
  popupHijackEnabled: false,
  // Gambling Blocker — 2nd toggle
  predictionMarketEnabled: false,
  // Financial Protection (opt-in, default off)
  fpScamEnabled: false,
  fpTradingEnabled: false,
  fpMlmEnabled: false,
  // Safety Shield (opt-in, default off)
  ssPiracyEnabled: false,
  ssSafetyEnabled: false,
  ssCryptojackingEnabled: false,
  ssAiSlopEnabled: false,
  ssFraudEnabled: false,
  ssGoreShockEnabled: false,
  ssDatingEnabled: false,
  // Search Result Filter (opt-in, default off) — settings page only, like the
  // other opt-ins above; counted here so the banner reflects it.
  searchFilterEnabled: false,
  // Game Blocker (opt-in, default off) — four independent groups
  ssGamePortalsEnabled: false,
  ssGameStoresEnabled: false,
  ssGamePlatformsEnabled: false,
  ssGameStreamingEnabled: false,
  // AI Blocker (opt-in, default off) — three independent groups
  ssAiChatbotsEnabled: false,
  ssAiWritingEnabled: false,
  ssAiCompanionsEnabled: false,
};
const MODULE_KEYS = Object.keys(MODULE_DEFAULTS);

// The rest of what can be running, which the count left out: with the modules
// off and ads still being blocked it said "Every filter is switched off".
// Counted the way Settings shows them: one Ads switch over five keys
// (ADBLOCK_KEYS in options/options.js), and one for each site cleaned up.
const AD_KEYS = [
  "ssAdNetworkEnabled",
  "ssYouTubeAdsEnabled",
  "ssFacebookAdsEnabled",
  "ssAntiAdblockEnabled",
  "ssAdSlotCollapseEnabled",
];
const STATUS_DEFAULTS = {
  ...MODULE_DEFAULTS,
  ...Object.fromEntries(AD_KEYS.map((k) => [k, false])),
  ssFloatVideoEnabled: false,
  urlShortenerResolverEnabled: true,
  siteCleanup: {},
};
const STATUS_KEYS = Object.keys(STATUS_DEFAULTS);

function countRunning(stored) {
  const single = [...MODULE_KEYS, "ssFloatVideoEnabled", "urlShortenerResolverEnabled"];
  const ads = AD_KEYS.some((k) => stored[k]) ? 1 : 0;
  const sites = Object.values(stored.siteCleanup || {}).filter((site) => site && site.enabled).length;
  return single.filter((k) => stored[k]).length + ads + sites;
}

function fillVersion() {
  const el = document.getElementById("version");
  if (el) el.textContent = "v" + chrome.runtime.getManifest().version;
}

// The status, as a stamp in the top bar: green with the count when anything
// is on, and in words under it when nothing is.
async function updateStatusBanner() {
  const el = document.getElementById("status");
  if (!el) return;
  const title = document.getElementById("status-title");
  const off = document.getElementById("status-off");
  const active = countRunning(await chrome.storage.local.get({ ...STATUS_DEFAULTS }));
  if (active === 0) {
    title.textContent = "Off";
    el.className = "status-stamp disabled";
    el.setAttribute("aria-label", "Protection is off. Every filter is switched off.");
    if (off) off.hidden = false;
  } else {
    // No "of N" denominator: most protections are opt-in by design, so a
    // fraction would misread deliberate opt-outs as gaps. Show just the count.
    const filters = `${active} filter${active === 1 ? "" : "s"}`;
    title.textContent = `On · ${filters}`;
    el.className = "status-stamp enabled";
    el.setAttribute("aria-label", `Protection is on. ${filters} running.`);
    if (off) off.hidden = true;
  }
}

// Under the top bar: a running seal (free, common/seal.js). With Sieve Pro, a
// lead: tonight (pro/coach.js), where the hardest hours stand against the
// clock, the plan for them and what tends to help, or whatever was chosen in
// Your popup (pro/popup.js): a streak, money kept, the month, your own words,
// the seal, or nothing at all. Under the lead, the seal and the streaks as
// stamps, money kept and a way to Your progress (saying so when last month's
// letter is waiting), less whatever the lead already says. Without Pro, until
// dismissed, a word about what Pro would show here. In an open-source build
// the Pro files are empty stand-ins, nothing is for sale, and there is only
// the seal.
const PRO_HINT_KEY = "popupProHintHidden";
const POPUP_KEY = "proPopup";
const TOP_KEYS = [
  "proLicence",
  "proSeal",
  "proHabits",
  "habitAttempts",
  "proMonthSeen",
  "sieveAttempts",
  "proPlans",
  "proTries",
  POPUP_KEY,
  PRO_HINT_KEY,
];
const DAY_MS = 24 * 60 * 60 * 1000;
// Stamps are short: the habits by one word.
const HABIT_SHORT = {
  gambling: "Gambling",
  dating: "Dating",
  custom: "Blocked sites",
  games: "Games",
  ai: "AI tools",
  trading: "Trading",
};

// The month just ended, as "2026-10", and its name, while its letter is new:
// the first week of the next month, if the attempt record began before it
// ended and the letter has not been opened.
async function waitingLetter(now) {
  const d = new Date(now);
  if (d.getDate() > 7) return null;
  const prev = new Date(d.getFullYear(), d.getMonth() - 1, 1);
  const key = `${prev.getFullYear()}-${String(prev.getMonth() + 1).padStart(2, "0")}`;
  const stored = await chrome.storage.local.get(["proMonthSeen", "sieveAttempts"]);
  const since = stored.sieveAttempts && stored.sieveAttempts.since;
  const thisMonth = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
  if (stored.proMonthSeen === key || !Number.isFinite(since) || since >= thisMonth) return null;
  return prev.toLocaleDateString([], { month: "long" });
}

function openProgress(hash) {
  chrome.tabs.create({ url: chrome.runtime.getURL(`pages/progress.html${hash || ""}`) });
  window.close();
}

function topEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// The seal's days as holes, gone ones filled and a ring round today; a seal
// longer than a month as a thin bar.
function drawSealDays(host, seal, now) {
  host.textContent = "";
  const total = Math.max(1, Math.round((seal.until - seal.startedAt) / DAY_MS));
  const gone = Math.min(total, Math.max(0, Math.floor((now - seal.startedAt) / DAY_MS)));
  if (total > 31) {
    const bar = topEl("span", "bar");
    const fill = topEl("span");
    fill.style.width = `${Math.round((gone / total) * 100)}%`;
    bar.appendChild(fill);
    host.appendChild(bar);
    return;
  }
  for (let i = 0; i < total; i++) {
    host.appendChild(topEl("i", i < gone ? "hole is-done" : i === gone ? "hole is-now" : "hole"));
  }
}

// Twenty-four hours round now, an hour a cell. With `day` (from pro/coach.js
// tonight()): the hours gone, now, and the hardest two, hatched where they
// really come and only outlined on days they don't. The strip reaches far
// enough ahead to hold the next ones, so hours that start after midnight are
// drawn after now, not back at the start of today. Without `day`, empty.
const HOUR_MS = 60 * 60 * 1000;
function drawDay(host, day) {
  host.textContent = "";
  const hours = topEl("div", "day-hours");
  if (!day) {
    for (let i = 0; i < 24; i++) hours.appendChild(topEl("i", "day-h"));
    host.appendChild(hours);
    return;
  }
  const I = window.SieveInsights;
  // Hours shown after now: the next ones' end, between 4 and 14 hours away.
  const toEnd = day.next ? Math.ceil((day.next + 2 * HOUR_MS - day.at) / HOUR_MS) : 4;
  const ahead = Math.min(14, Math.max(4, toEnd));
  const nowIndex = 23 - ahead;
  const thisHour = new Date(day.at);
  thisHour.setMinutes(0, 0, 0);
  const first = thisHour.getTime() - nowIndex * HOUR_MS;
  const scale = topEl("div", "day-scale");
  const LABELS = { 0: "12a", 6: "6a", 12: "12p", 18: "6p" };
  for (let i = 0; i < 24; i++) {
    const t = first + i * HOUR_MS;
    const h = new Date(t).getHours();
    const into = (((h - day.start) % 24) + 24) % 24;
    let cls = "day-h";
    if (i === nowIndex) cls += " is-now";
    else if (into < 2) cls += day.days.includes(I.weekdayOf(t - into * HOUR_MS)) ? " is-hard is-due" : " is-hard";
    else if (i < nowIndex) cls += " is-past";
    hours.appendChild(topEl("i", cls));
    if (LABELS[h] && i < 22) {
      const label = topEl("span", "", LABELS[h]);
      label.style.left = `${(i / 24) * 100}%`;
      scale.appendChild(label);
    }
  }
  const now = topEl("span", "day-now", "now");
  now.style.left = `${((nowIndex + new Date(day.at).getMinutes() / 60 + 0.5) / 24) * 100}%`;
  const hard = topEl("span", "day-hard", `Hard · ${I.hourLabel(day.start)}–${I.hourLabel(day.start + 2)}`);
  host.append(now, hours, scale, hard);
}

// Tonight, from what Sieve Pro reads in the attempt record.
async function drawTonight(C, A, now) {
  const said = C && A ? await readTonight(C, A, now) : null;
  document.getElementById("tonight-when").hidden = !said;
  document.getElementById("tonight-title").hidden = !said;
  const dayEl = document.getElementById("tonight-day");
  const planEl = document.getElementById("tonight-plan");
  const worksEl = document.getElementById("tonight-works");
  dayEl.hidden = !(said && said.day);
  planEl.hidden = !(said && said.plan);
  worksEl.hidden = !(said && said.works);
  if (said) {
    document.getElementById("tonight-when").textContent = said.when;
    document.getElementById("tonight-title").textContent = said.title;
    if (said.day) drawDay(dayEl, said.day);
    if (said.plan) {
      document.getElementById("tonight-plan-label").textContent = said.planLabel;
      document.getElementById("tonight-if").textContent = said.plan.if;
      document.getElementById("tonight-then").textContent = said.plan.then;
    }
    if (said.works) worksEl.textContent = said.works;
  }
}

const UNDER_ALL = { streaks: true, seal: true, kept: true, progress: true };

async function updateTop() {
  const top = document.getElementById("top");
  if (!top) return;
  const P = window.SievePro;
  const S = window.SieveSeal;
  const ST = window.SieveStreaks;
  const C = window.SieveCoach;
  const A = window.SieveAttempts;
  const PP = window.SieveProPopup;
  const now = Date.now();
  const sealBox = document.getElementById("seal");
  const tonightBox = document.getElementById("tonight");
  const leadBox = document.getElementById("lead");
  const beneath = document.getElementById("beneath");
  const hintBox = document.getElementById("pro-hint");
  let sealed = null;
  let pro = false;
  let lead = { id: "tonight" };
  let under = false;

  try {
    if (S) {
      const seal = await S.check(now);
      if (seal.sealed) sealed = seal;
    }

    if (P && ST && (await P.isPro(now))) {
      pro = true;
      const rows = await ST.summary(now);

      // The lead chosen in Your popup, when this build carries it.
      let show = UNDER_ALL;
      if (PP) {
        const stored = await chrome.storage.local.get(A ? [POPUP_KEY, A.KEY] : [POPUP_KEY]);
        const layout = PP.normalize(stored[POPUP_KEY]);
        lead = PP.chooseLead(layout, { rows, record: A ? A.normalize(stored[A.KEY]) : null, sealed: !!sealed, now });
        show = layout.beneath;
      }
      if (lead.id === "tonight") await drawTonight(C, A, now);
      leadBox.hidden = !(PP && PP.drawLead(leadBox, lead, now));

      // Under the lead, what was chosen, less what the lead already says.
      if (lead.id !== "quiet") {
        const stamps = document.getElementById("top-stamps");
        stamps.textContent = "";
        if (sealed && show.seal && lead.id !== "seal") {
          stamps.appendChild(topEl("span", "stamp", `Sealed → ${S.formatDay(sealed.until)}`));
        }
        if (show.streaks) {
          const others = rows.filter((row) => !(lead.id === "streak" && row.id === lead.row.id));
          for (const row of others.slice(0, 3)) {
            const days = row.days === 0 ? "from today" : ST.daysLabel(row.days);
            stamps.appendChild(topEl("span", "stamp", `${HABIT_SHORT[row.id] || row.label} · ${days}`));
          }
        }
        let kept = "";
        const keeping = show.kept && lead.id !== "kept" ? rows.slice(0, 3).find((row) => row.keptLabel) : null;
        if (keeping) {
          kept = `About ${keeping.keptLabel} kept`;
          if (keeping.goalProgress) {
            kept += keeping.goalProgress.reached
              ? `, enough for ${keeping.goal.name}`
              : ` · ${Math.floor(keeping.goalProgress.share * 100)}% of the way to ${keeping.goal.name}`;
          }
        }
        const keptEl = document.getElementById("top-kept");
        keptEl.textContent = kept;
        keptEl.hidden = !kept;

        const link = document.getElementById("top-progress");
        link.hidden = !show.progress;
        if (show.progress) {
          const month = await waitingLetter(now);
          link.textContent = month ? `Your ${month} letter is ready →` : "Your progress →";
          link.dataset.hash = month ? "#month" : "";
        }
        under = stamps.childElementCount > 0 || !!kept || show.progress;
      }
    }
  } catch (err) {
    console.warn("[Sieve] popup: could not read the seal, streaks or tonight:", err);
  }

  // Without Pro the seal has the top to itself. With Pro it is one of the
  // stamps, unless Your popup lets it lead while it runs.
  const sealLeads = !!sealed && (pro ? lead.id === "seal" : true);
  sealBox.hidden = !sealLeads;
  if (sealLeads) {
    const left = Math.max(1, Math.ceil((sealed.until - now) / DAY_MS));
    document.getElementById("seal-until").textContent = `Until ${S.formatDay(sealed.until)}`;
    document.getElementById("seal-days").textContent = left === 1 ? "1 day" : `${left} days`;
    drawSealDays(document.getElementById("seal-holes"), sealed, now);
  }
  tonightBox.hidden = !(pro && lead.id === "tonight");
  if (!pro) leadBox.hidden = true;
  beneath.hidden = !(pro && under);

  // The hint: only where this build carries Pro, Pro is on sale, and it is
  // not already on, until dismissed. Never to someone who bought it: a key
  // waiting on Polar, or paused because Polar has not answered in 30 days,
  // gets a line saying so instead.
  let hint = false;
  let paused = false;
  const carried = Array.isArray(window.SieveProFeatures) && window.SieveProFeatures.length > 0;
  if (!pro && carried && P) {
    try {
      const licence = await P.getLicence();
      paused = P.isPaused(licence, now);
      const bought = !!licence && licence.status === "granted";
      hint = !bought && P.isConfigured() && !(await chrome.storage.local.get(PRO_HINT_KEY))[PRO_HINT_KEY];
    } catch {
      hint = false;
    }
  }
  hintBox.hidden = !hint;
  if (hint) drawDay(document.getElementById("pro-hint-day"), null);
  const pausedBox = document.getElementById("pro-paused");
  pausedBox.hidden = !paused;

  top.hidden =
    sealBox.hidden && tonightBox.hidden && leadBox.hidden && beneath.hidden && hintBox.hidden && pausedBox.hidden;
}

async function readTonight(C, A, now) {
  const stored = await chrome.storage.local.get([A.KEY, C.PLANS_KEY, C.TRIES_KEY]);
  return C.tonight(A.normalize(stored[A.KEY]), stored[C.PLANS_KEY], stored[C.TRIES_KEY], now);
}

function setupTop() {
  document.getElementById("top-progress").addEventListener("click", (event) => {
    openProgress(event.currentTarget.dataset.hash || "");
  });
  document.getElementById("pro-hint-open").addEventListener("click", () => {
    chrome.tabs.create({ url: chrome.runtime.getURL("options/options.html#section-pro") });
    window.close();
  });
  document.getElementById("pro-paused-open").addEventListener("click", () => {
    chrome.tabs.create({ url: chrome.runtime.getURL("options/options.html#pro-card") });
    window.close();
  });
  document.getElementById("pro-hint-close").addEventListener("click", () => {
    document.getElementById("pro-hint").hidden = true;
    chrome.storage.local.set({ [PRO_HINT_KEY]: true }).catch(() => {});
  });
}

// ===========================================================================
// Your popup — with Sieve Supporter, the parts below the band in the order
// chosen in Settings › Supporter › Your popup (pro/popup.js). A part set aside
// waits under "Tucked away" at the foot, by name, with a count when it has
// caught something on this page; a switch left out of Filters waits behind
// "Show N more". Nothing is taken away: every part still works and is one
// click from here. Without Supporter, or in a build without it, the popup is
// as popup.html writes it.
// ===========================================================================

// The parts below the band, by the names pro/popup.js gives them.
const PARTS = { receipt: "receipt", reminders: "reminders", modules: "modules", site: "popup-hijack-section" };
const PART_NAMES = { receipt: "On this page", reminders: "Free-trial reminders", modules: "Filters", site: "This site" };

let tuckOpen = false;
let switchesOpen = false;
// What a tucked part has to say: counts the parts below keep up to date.
const partNews = { receipt: 0, reminders: 0, site: 0 };

async function readArrangement() {
  const P = window.SievePro;
  const PP = window.SieveProPopup;
  if (!P || !PP) return null;
  try {
    if (!(await P.isPro())) return null;
    return PP.normalize((await chrome.storage.local.get(POPUP_KEY))[POPUP_KEY]);
  } catch {
    return null;
  }
}

async function arrangePopup() {
  const layout = await readArrangement();
  const tuck = document.getElementById("tuck");
  const tucked = document.getElementById("tucked");

  // Each part in turn just above the tuck line, or into it.
  const order = layout ? layout.sections.order : Object.keys(PARTS);
  const aside = layout ? layout.sections.tucked : [];
  for (const id of order) {
    const part = document.getElementById(PARTS[id]);
    if (!part) continue;
    if (aside.includes(id)) tucked.appendChild(part);
    else tuck.before(part);
  }

  // The switches likewise, the ones left out behind "Show N more".
  const modules = document.getElementById("modules");
  const more = document.getElementById("switches-more");
  const rows = [...modules.querySelectorAll("[data-switch]")];
  const switches = layout ? layout.switches.order : rows.map((row) => row.dataset.switch);
  const left = layout ? layout.switches.hidden : [];
  for (const id of switches) {
    const row = rows.find((r) => r.dataset.switch === id);
    if (!row) continue;
    if (left.includes(id)) more.appendChild(row);
    else more.before(row);
  }

  syncSwitchesMore();
  refreshTuck();
  document.documentElement.classList.remove("is-arranging");
}

function syncSwitchesMore() {
  const more = document.getElementById("switches-more");
  const button = document.getElementById("switches-more-btn");
  const n = more.childElementCount;
  button.hidden = n === 0;
  more.hidden = n === 0 || !switchesOpen;
  button.textContent = switchesOpen ? "Show fewer" : `${n} more ${n === 1 ? "switch" : "switches"}`;
  button.setAttribute("aria-expanded", String(n > 0 && switchesOpen));
}

// The line names each tucked part that has anything in it (the reminders only
// while there is one), with the count of what it has caught here.
function refreshTuck() {
  const tuck = document.getElementById("tuck");
  const tucked = document.getElementById("tucked");
  const names = document.getElementById("tuck-names");
  if (!tuck) return;
  names.textContent = "";
  for (const part of tucked.children) {
    if (part.hidden) continue;
    const id = Object.keys(PARTS).find((k) => PARTS[k] === part.id);
    const name = topEl("span", "tuck-name", PART_NAMES[id] || "");
    if (partNews[id]) name.appendChild(topEl("span", `tuck-count${id === "reminders" ? "" : " is-caught"}`, String(partNews[id])));
    names.appendChild(name);
  }
  tuck.hidden = names.childElementCount === 0;
  if (tuck.hidden) tuckOpen = false;
  tucked.hidden = !tuckOpen;
  tuck.classList.toggle("is-open", tuckOpen);
  document.getElementById("tuck-line").setAttribute("aria-expanded", String(tuckOpen));
}

function setupArrangement() {
  document.documentElement.classList.add("is-arranging");
  // Never left unseen for long, whatever storage does.
  setTimeout(() => document.documentElement.classList.remove("is-arranging"), 400);
  document.getElementById("tuck-line").addEventListener("click", () => {
    tuckOpen = !tuckOpen;
    refreshTuck();
  });
  document.getElementById("switches-more-btn").addEventListener("click", () => {
    switchesOpen = !switchesOpen;
    syncSwitchesMore();
  });
}

// The preview in Settings is a frame as wide as the popup; it grows to fit
// whatever this page holds, so it is told the height whenever that changes.
function setupPreview() {
  document.documentElement.classList.add("is-preview");
  let last = 0;
  const tell = () => {
    const height = Math.ceil(document.body.getBoundingClientRect().height);
    if (height === last) return;
    last = height;
    parent.postMessage({ type: "sieve:popup-preview", height }, location.origin);
  };
  new ResizeObserver(tell).observe(document.body);
  pageTab().then((tab) => {
    let host = "";
    try {
      host = tab && tab.url ? new URL(tab.url).hostname.replace(/^www\./, "") : "";
    } catch {
      host = "";
    }
    parent.postMessage({ type: "sieve:popup-preview", host }, location.origin);
  });
}

// Find a setting: Settings, with its finder open and the caret in it
// (options/finder.js). By the button in the footer, or the keys that open it
// there: Ctrl K, ⌘K or "/".
function setupFind() {
  document.getElementById("find-setting").addEventListener("click", openFinder);
  document.addEventListener("keydown", (e) => {
    if (e.altKey || e.defaultPrevented) return;
    const t = e.target;
    const typing = !!t && (t.isContentEditable || (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) && t.type !== "checkbox"));
    const combo = (e.ctrlKey || e.metaKey) && !e.shiftKey && String(e.key).toLowerCase() === "k";
    const slash = e.key === "/" && !e.ctrlKey && !e.metaKey;
    // A box here is the lock asking for a PIN or a code: the keys are its.
    if (typing || !(combo || slash)) return;
    e.preventDefault();
    openFinder();
  });
}

async function openFinder() {
  const page = chrome.runtime.getURL("options/options.html");
  try {
    // Settings already open in a tab: go there rather than open it twice. Only
    // the hash changes, so the page stays as it was behind the finder.
    const tabs = await chrome.tabs.query({});
    const open = tabs.find((tab) => String(tab.url || "").split(/[?#]/)[0] === page);
    if (open) {
      await chrome.tabs.update(open.id, { active: true, url: `${page}#find` });
      if (chrome.windows) await chrome.windows.update(open.windowId, { focused: true });
    } else {
      await chrome.tabs.create({ url: `${page}#find` });
    }
  } catch {
    chrome.runtime.openOptionsPage(); // Settings without the finder beats nothing
  }
  window.close();
}

// Name the site the bottom block acts on, so "this page" means something.
function showSiteHost(host) {
  const el = document.getElementById("site-host");
  if (!el) return;
  el.textContent = host ? host.replace(/^www\./, "") : "";
  el.hidden = !host;
}

// ===========================================================================
// On this page — what the page tried, and what Sieve did about each thing.
// The Dark Pattern Blocker's content script (content/dark-patterns.js) keeps
// the list of findings for its page; this asks for it, and sends "Show me" and
// "Undo" back. The bar of three holes beside each one is the intervention
// ladder: one filled for a label, two for a fix, three for a cover.
// ===========================================================================

const CONFIDENCE_WORDS = { high: "sure", medium: "likely", low: "unsure" };
// Proven first. Sorted by how sure Sieve is, not by what it did, so an item
// does not jump down the list when its Undo is pressed.
const CONFIDENCE_RANK = { high: 0, medium: 1, low: 2 };
// Beyond this many, the rest wait behind "Show N more", so the switches below
// stay in reach without the list scrolling inside a popup that scrolls.
const RECEIPT_SHOWN = 3;

let receiptTabId = null;
let receiptShown = ""; // the last report drawn, so a refresh that changes nothing draws nothing
let receiptExpanded = false;
let receiptReport = null;

async function sendToPage(message) {
  if (receiptTabId == null) return null;
  try {
    return await chrome.tabs.sendMessage(receiptTabId, message, { frameId: 0 });
  } catch {
    return null; // no content script here: chrome:// pages, the web store, PDFs
  }
}

function receiptButton(text, onClick) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "link-btn";
  button.textContent = text;
  button.addEventListener("click", onClick);
  return button;
}

function tellItem(t) {
  const li = document.createElement("li");
  li.className = "tell" + (t.undone ? " is-undone" : "");

  const meter = document.createElement("span");
  meter.className = "tell-meter";
  meter.dataset.level = String(Math.max(0, t.level));
  meter.setAttribute("aria-hidden", "true");
  for (let i = 0; i < 3; i++) meter.appendChild(document.createElement("i"));

  const main = document.createElement("div");
  main.className = "tell-main";

  const title = document.createElement("span");
  title.className = "tell-title";
  title.textContent = t.title;

  const detail = document.createElement("span");
  detail.className = "tell-detail";
  detail.textContent = t.detail;

  const foot = document.createElement("div");
  foot.className = "tell-foot";
  const done = document.createElement("span");
  done.className = "tell-done";
  done.textContent = t.trick ? `${t.done} · ${CONFIDENCE_WORDS[t.confidence] || ""}` : t.done;
  foot.appendChild(done);

  foot.appendChild(
    receiptButton("Show me", async () => {
      const result = await sendToPage({ type: "sieve:tells-show", id: t.id });
      if (result && result.ok) window.close(); // out of the way, so the ring can be seen
    })
  );
  if (t.canUndo) {
    foot.appendChild(
      receiptButton(t.undone ? "Redo" : "Undo", async () => {
        const report = await sendToPage({ type: t.undone ? "sieve:tells-redo" : "sieve:tells-undo", id: t.id });
        if (report) renderReceipt(report);
      })
    );
  }
  // The finding's own buttons, e.g. a free trial's "Remind me on Tue, Oct 13".
  for (const action of t.actions || []) {
    const button = receiptButton(action.label, async () => {
      button.disabled = true;
      const report = await sendToPage({ type: "sieve:tells-action", id: t.id, action: action.id });
      if (report) renderReceipt(report);
      refreshReminders();
    });
    button.disabled = !!action.disabled;
    foot.appendChild(button);
  }

  main.append(title, detail, foot);
  li.append(meter, main);
  return li;
}

function renderReceipt(report, force) {
  const key = JSON.stringify(report);
  if (key === receiptShown && !force) return;
  receiptShown = key;
  receiptReport = report;

  const empty = document.getElementById("receipt-empty");
  const count = document.getElementById("receipt-count");
  const list = document.getElementById("receipt-list");
  const more = document.getElementById("receipt-more");
  const watchTitle = document.getElementById("receipt-watch-title");
  const watch = document.getElementById("receipt-watch");
  list.textContent = "";
  watch.textContent = "";

  const tells = report && Array.isArray(report.tells) ? report.tells : [];
  const tricks = tells
    .filter((t) => t.trick)
    .sort((a, b) => (CONFIDENCE_RANK[a.confidence] ?? 3) - (CONFIDENCE_RANK[b.confidence] ?? 3));
  const watching = tells.filter((t) => !t.trick);

  const shown = receiptExpanded ? tricks : tricks.slice(0, RECEIPT_SHOWN);
  for (const t of shown) list.appendChild(tellItem(t));
  for (const t of watching) watch.appendChild(tellItem(t));

  const hiddenCount = tricks.length - shown.length;
  more.hidden = tricks.length <= RECEIPT_SHOWN;
  more.textContent = hiddenCount > 0 ? `Show ${hiddenCount} more` : "Show fewer";

  list.hidden = tricks.length === 0;
  watch.hidden = watchTitle.hidden = watching.length === 0;
  count.hidden = tricks.length === 0;
  count.textContent = `${tricks.length} trick${tricks.length === 1 ? "" : "s"}`;

  empty.hidden = tricks.length > 0;
  if (!report) empty.textContent = "Sieve can't read this page.";
  else if (report.allowed) empty.textContent = "This site is on your allowlist, so nothing here is checked.";
  else if (!report.enabled && tells.length === 0) empty.textContent = "The Dark Pattern Blocker is off.";
  else empty.textContent = "No tricks spotted on this page.";

  updateDarkPatternsCount(report ? tricks.length : 0);
  partNews.receipt = tricks.length;
  refreshTuck();
}

async function refreshReceipt() {
  renderReceipt(await sendToPage({ type: "sieve:tells-list" }));
}

// ===========================================================================
// Free-trial reminders — the ones you set, from any site, each with Cancel.
// Kept by the service worker (background/trial-reminders.js); this only lists
// them. The section stays hidden until there is one.
// ===========================================================================

function reminderDay(ms) {
  return new Date(ms).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
}

async function refreshReminders() {
  let list = [];
  try {
    const reply = await chrome.runtime.sendMessage({ type: "sieve:trial-list" });
    list = Array.isArray(reply) ? reply : [];
  } catch {
    list = [];
  }
  const section = document.getElementById("reminders");
  const ol = document.getElementById("reminder-list");
  ol.textContent = "";
  section.hidden = list.length === 0;
  partNews.reminders = list.length;
  refreshTuck();

  for (const r of list) {
    const li = document.createElement("li");
    li.className = "reminder";
    const info = document.createElement("div");
    info.className = "reminder-info";
    const host = document.createElement("span");
    host.className = "reminder-host";
    host.textContent = r.host;
    const when = document.createElement("span");
    when.className = "reminder-when";
    when.textContent =
      `Trial ends ${reminderDay(r.ends)} · reminder ${reminderDay(r.remindAt)}` + (r.terms ? ` · then ${r.terms}` : "");
    info.append(host, when);
    const cancel = receiptButton("Cancel", async () => {
      cancel.disabled = true;
      try {
        await chrome.runtime.sendMessage({ type: "sieve:trial-cancel", id: r.id });
      } catch {
        /* the list is redrawn either way */
      }
      refreshReminders();
    });
    li.append(info, cancel);
    ol.appendChild(li);
  }
}

async function setupReceipt() {
  refreshReminders();
  document.getElementById("receipt-more").addEventListener("click", () => {
    receiptExpanded = !receiptExpanded;
    renderReceipt(receiptReport, true);
  });
  const tab = await pageTab();
  receiptTabId = tab?.id ?? null;
  await refreshReceipt();
  // Some findings wait on the Claim Ledger, so a popup opened the moment a page
  // loads can arrive before they do. Ask once more.
  setTimeout(refreshReceipt, 1200);
}

// ===========================================================================
// Dark Pattern Blocker (Module 3A) — master toggle; its per-page count comes
// from the receipt above. The per-type sub-toggles and the strictness setting
// live on the options page (options/options.js).
// ===========================================================================

function updateDarkPatternsCount(tricks) {
  const el = document.getElementById("dark-patterns-count");
  el.textContent =
    tricks === 0 ? "No tricks on this page" : `Caught ${tricks} trick${tricks === 1 ? "" : "s"} on this page`;
}

function setupDarkPatterns() {
  wireToggle(
    document.getElementById("dark-patterns-toggle"),
    document.getElementById("dark-patterns-state"),
    "darkPatternsEnabled",
    "the Dark Pattern Blocker"
  );
}

// ===========================================================================
// Toxic Comment Hider (Module 4A) — master toggle + per-page count only.
// The per-site toggles live on the options page (options/options.js).
// ===========================================================================

function updateToxicCount(total) {
  const el = document.getElementById("toxic-hider-count");
  el.textContent =
    total === 0
      ? "No comments hidden on this page"
      : `Hid ${total} comment${total === 1 ? "" : "s"} on this page`;
}

// The hider can run in several frames (Disqus lives in its own iframe), so we
// ask every frame for its count and sum them.
async function refreshToxicHiderCount() {
  try {
    const tab = await pageTab();
    if (!tab?.id) return updateToxicCount(0);

    let frames = [{ frameId: 0 }];
    try {
      const all = (await chrome.webNavigation.getAllFrames({ tabId: tab.id })) || [];
      // Only the frames that can actually be running the hider. The content
      // script is registered on four hosts; every other frame on the page — and
      // an ad-heavy page has dozens — would just be a message that finds no
      // listener and comes back as a lastError we discard. Asking the four
      // that might answer is the same result for a fraction of the traffic.
      const CAN_HOST_HIDER = /(^|\.)(youtube\.com|reddit\.com|twitter\.com|x\.com|disqus\.com)$/;
      const relevant = all.filter((f) => {
        if (f.frameId === 0) return true; // the top frame always gets asked
        try {
          return CAN_HOST_HIDER.test(new URL(f.url).hostname);
        } catch {
          return false; // about:blank, data:, a frame with no usable URL
        }
      });
      if (relevant.length) frames = relevant;
    } catch {
      /* fall back to the top frame */
    }

    let total = 0;
    await Promise.all(
      frames.map(
        (f) =>
          new Promise((resolve) => {
            try {
              chrome.tabs.sendMessage(
                tab.id,
                { type: "sieve:getToxicStats" },
                { frameId: f.frameId },
                (resp) => {
                  void chrome.runtime.lastError; // frame may not have our script — ignore
                  if (resp && typeof resp.flagged === "number") total += resp.flagged;
                  resolve();
                }
              );
            } catch {
              resolve();
            }
          })
      )
    );
    updateToxicCount(total);
  } catch {
    updateToxicCount(0);
  }
}

function setupToxicHider() {
  wireToggle(
    document.getElementById("toxic-hider-toggle"),
    document.getElementById("toxic-hider-state"),
    "toxicHiderEnabled",
    "the Toxic Comment Hider"
  );

  refreshToxicHiderCount();
}

// ===========================================================================
// Popup & Click Hijack Blocker — toggle, per-page count, blocked list + recovery.
// This module is OFF by default (note the `false` default below), and its count
// + list come from the background relay (chrome.storage.session), not a content
// script, so they survive across frames and a sleeping service worker.
// ===========================================================================

let phTabId = null;
let phHost = null; // hostname of the active tab, for the per-site whitelist
let phEntries = [];

const PH_WHITELIST_KEY = "popupHijackWhitelist";

// Plain-English labels for the block reasons recorded by the interceptor.
const PH_REASONS = {
  "window-open": "window.open() popup",
  "anchor-click": "scripted new-tab link",
  "anchor-dispatch": "scripted new-tab link",
  "form-submit": "scripted form to new tab",
  "form-dispatch": "scripted form to new tab",
  "covering-link": "full-page invisible link",
};

function updatePopupHijackCount(n) {
  partNews.site = n;
  refreshTuck();
  const el = document.getElementById("popup-hijack-count");
  el.textContent =
    n === 0
      ? "No popups blocked on this page"
      : `Blocked ${n} popup${n === 1 ? "" : "s"} on this page`;
}

function phReasonText(entry) {
  const why = PH_REASONS[entry.reason] || entry.reason || "blocked";
  const target = entry.clickTarget ? ` · ${entry.clickTarget}` : "";
  return why + target;
}

function syncPopupHijackView() {
  const viewBtn = document.getElementById("popup-hijack-view");
  const listEl = document.getElementById("popup-hijack-list");
  if (phEntries.length === 0) {
    viewBtn.hidden = true;
    listEl.hidden = true;
    return;
  }
  viewBtn.hidden = false;
  viewBtn.textContent = listEl.hidden
    ? `View blocked popups (${phEntries.length})`
    : "Hide blocked popups";
}

function renderPopupHijackList() {
  const listEl = document.getElementById("popup-hijack-list");
  listEl.textContent = ""; // clear without innerHTML

  if (phEntries.length === 0) {
    const empty = document.createElement("p");
    empty.className = "ph-empty";
    empty.textContent = "Nothing blocked yet.";
    listEl.appendChild(empty);
    return;
  }

  // Newest first.
  for (let i = phEntries.length - 1; i >= 0; i--) {
    const entry = phEntries[i];

    const row = document.createElement("div");
    row.className = "ph-entry";

    const info = document.createElement("div");
    info.className = "ph-info";

    const url = document.createElement("div");
    url.className = "ph-url";
    url.textContent = entry.url || "(no URL)";
    url.title = entry.url || "";

    const meta = document.createElement("div");
    meta.className = "ph-meta";
    meta.textContent = phReasonText(entry);

    info.appendChild(url);
    info.appendChild(meta);

    const open = document.createElement("button");
    open.className = "ph-open";
    open.textContent = "Open anyway";
    open.disabled = !entry.url;
    open.addEventListener("click", () => {
      chrome.runtime.sendMessage({ type: "POPUP_HIJACK_OPEN_ANYWAY", url: entry.url });
    });

    row.appendChild(info);
    row.appendChild(open);
    listEl.appendChild(row);
  }

  const clear = document.createElement("button");
  clear.className = "ph-clear link-btn";
  clear.textContent = "Clear list";
  clear.addEventListener("click", async () => {
    if (phTabId != null) {
      try {
        await chrome.runtime.sendMessage({ type: "POPUP_HIJACK_CLEAR", tabId: phTabId });
      } catch {
        /* service worker asleep — the list still clears locally */
      }
    }
    phEntries = [];
    updatePopupHijackCount(0);
    renderPopupHijackList();
    syncPopupHijackView();
  });
  listEl.appendChild(clear);
}

// Reflect whether the active tab's host is on the "allow popups" whitelist.
async function refreshAllowSite() {
  const row = document.getElementById("popup-hijack-allow-row");
  const box = document.getElementById("popup-hijack-allow-site");
  const label = document.getElementById("popup-hijack-allow-label");
  try {
    if (!phHost) {
      box.checked = false;
      box.disabled = true;
      row.classList.add("is-disabled");
      label.textContent = "Allow popups on this site";
      return;
    }
    const { [PH_WHITELIST_KEY]: list } = await chrome.storage.local.get({ [PH_WHITELIST_KEY]: [] });
    box.disabled = false;
    row.classList.remove("is-disabled");
    box.checked = Array.isArray(list) && list.includes(phHost);
    label.textContent = `Allow popups on ${phHost}`;
  } catch {
    box.disabled = true;
  }
}

let phWhitelistCount = 0;

function syncWhitelistView() {
  const viewBtn = document.getElementById("popup-hijack-wl-view");
  const listEl = document.getElementById("popup-hijack-wl-list");
  viewBtn.textContent = listEl.hidden
    ? `Whitelisted sites (${phWhitelistCount})`
    : "Hide whitelisted sites";
}

function renderWhitelist(list) {
  const listEl = document.getElementById("popup-hijack-wl-list");
  phWhitelistCount = list.length;
  listEl.textContent = ""; // clear without innerHTML

  if (list.length === 0) {
    const empty = document.createElement("p");
    empty.className = "ph-empty";
    empty.textContent = "No sites whitelisted.";
    listEl.appendChild(empty);
    syncWhitelistView();
    return;
  }

  for (const siteHost of list.slice().sort()) {
    const row = document.createElement("div");
    row.className = "ph-entry";

    const info = document.createElement("div");
    info.className = "ph-info";
    const h = document.createElement("div");
    h.className = "ph-url";
    h.textContent = siteHost;
    h.title = siteHost;
    info.appendChild(h);

    const rm = document.createElement("button");
    rm.className = "ph-open";
    rm.textContent = "Remove";
    rm.addEventListener("click", async () => {
      const { [PH_WHITELIST_KEY]: cur } = await chrome.storage.local.get({ [PH_WHITELIST_KEY]: [] });
      const next = (Array.isArray(cur) ? cur : []).filter((x) => x !== siteHost);
      await chrome.storage.local.set({ [PH_WHITELIST_KEY]: next });
      renderWhitelist(next); // immediate; the storage listener would also catch it
      refreshAllowSite();
    });

    row.appendChild(info);
    row.appendChild(rm);
    listEl.appendChild(row);
  }
  syncWhitelistView();
}

async function refreshWhitelist() {
  try {
    const { [PH_WHITELIST_KEY]: list } = await chrome.storage.local.get({ [PH_WHITELIST_KEY]: [] });
    renderWhitelist(Array.isArray(list) ? list : []);
  } catch {
    renderWhitelist([]);
  }
}

async function refreshPopupHijack() {
  try {
    const tab = await pageTab();
    if (!tab?.id) {
      phEntries = [];
      phHost = null;
      updatePopupHijackCount(0);
      syncPopupHijackView();
      refreshAllowSite();
      return;
    }
    phTabId = tab.id;
    try {
      const url = tab.url ? new URL(tab.url) : null;
      phHost = url && /^https?:$/.test(url.protocol) ? url.hostname : null;
    } catch {
      phHost = null;
    }
    showSiteHost(phHost);
    const resp = await chrome.runtime.sendMessage({
      type: "GET_POPUP_HIJACK_LOG",
      tabId: tab.id,
    });
    phEntries = (resp && resp.entries) || [];
    updatePopupHijackCount(phEntries.length);
    renderPopupHijackList();
    syncPopupHijackView();
    refreshAllowSite();
  } catch {
    phEntries = [];
    updatePopupHijackCount(0);
    syncPopupHijackView();
  }
}

function setupPopupHijack() {
  const viewBtn = document.getElementById("popup-hijack-view");
  const listEl = document.getElementById("popup-hijack-list");

  wireToggle(
    document.getElementById("popup-hijack-toggle"),
    document.getElementById("popup-hijack-state"),
    "popupHijackEnabled",
    "the Popup & Click Hijack Blocker",
    false // opt-in: off by default
  );

  viewBtn.addEventListener("click", () => {
    listEl.hidden = !listEl.hidden;
    syncPopupHijackView();
  });

  // Per-site whitelist: add/remove the active tab's host from popupHijackWhitelist.
  const allowBox = document.getElementById("popup-hijack-allow-site");
  allowBox.addEventListener("change", async () => {
    if (!phHost) return;
    const { [PH_WHITELIST_KEY]: stored } = await chrome.storage.local.get({ [PH_WHITELIST_KEY]: [] });
    const list = Array.isArray(stored) ? stored : [];
    const has = list.includes(phHost);
    if (allowBox.checked && !has) list.push(phHost);
    else if (!allowBox.checked && has) list.splice(list.indexOf(phHost), 1);
    await chrome.storage.local.set({ [PH_WHITELIST_KEY]: list });
    renderWhitelist(list);
  });

  // Whitelist manager: expand/collapse the list of allowed sites.
  const wlViewBtn = document.getElementById("popup-hijack-wl-view");
  const wlListEl = document.getElementById("popup-hijack-wl-list");
  wlViewBtn.addEventListener("click", () => {
    wlListEl.hidden = !wlListEl.hidden;
    syncWhitelistView();
  });

  // Keep the whitelist UI + per-site checkbox live if the list changes elsewhere
  // (e.g. the user clicks "Always allow this site" on the in-page prompt).
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes[PH_WHITELIST_KEY]) {
      renderWhitelist(
        Array.isArray(changes[PH_WHITELIST_KEY].newValue) ? changes[PH_WHITELIST_KEY].newValue : []
      );
      refreshAllowSite();
    }
  });

  refreshWhitelist();
  refreshPopupHijack();
}
