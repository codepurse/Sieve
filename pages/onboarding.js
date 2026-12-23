// Sieve first-install onboarding page.
// Step 3: setup wizard UI + module-enable logic.

(async () => {
  "use strict";

  const SET_MODULE_STATE = "SET_MODULE_STATE";

  // Human-readable labels for every module key the wizard can toggle.
  const MODULE_LABELS = {
    badLanguageEnabled: "Bad Language Filter",
    familySafe: "Family-Safe mode",
    toxicHiderEnabled: "Toxic Comment Hider",
    gamblingEnabled: "Gambling Blocker",
    predictionMarketEnabled: "Prediction Markets Blocker",
    doomscrollEnabled: "Doomscroll Stopper",
    darkPatternsEnabled: "Dark Pattern Blocker",
    darkPatternCookieAutoRejectEnabled: "Cookie Auto-Reject",
    popupHijackEnabled: "Popup & Click Hijack Blocker",
    urlShortenerResolverEnabled: "URL Shortener Resolver",
    fpScamEnabled: "Financial Protection — Scam sites",
    fpTradingEnabled: "Financial Protection — Trading sites",
    fpMlmEnabled: "Financial Protection — MLM sites",
    ssPiracyEnabled: "Safety Shield — Piracy",
    ssSafetyEnabled: "Safety Shield — Malware & phishing",
    ssCryptojackingEnabled: "Safety Shield — Cryptojacking",
    ssAiSlopEnabled: "Safety Shield — AI slop",
    ssFraudEnabled: "Safety Shield — Fraud sites",
    ssGoreShockEnabled: "Safety Shield — Gore/shock sites",
    ssDatingEnabled: "Safety Shield — Dating sites",
    ssGamePortalsEnabled: "Game Blocker — Browser game portals",
    ssGameStoresEnabled: "Game Blocker — Game download stores",
    ssGamePlatformsEnabled: "Game Blocker — Game platforms",
    ssGameStreamingEnabled: "Game Blocker — Game streaming & esports",
    ssAiChatbotsEnabled: "AI Blocker — AI chatbots & assistants",
    ssAiWritingEnabled: "AI Blocker — AI writing & homework tools",
    ssAiCompanionsEnabled: "AI Blocker — AI companions & roleplay",
    // One switch in Settings over five keys (ADBLOCK_KEYS in options/options.js),
    // so one name, and one line on the list of what was switched on.
    ssAdNetworkEnabled: "Ad Blocker",
    ssYouTubeAdsEnabled: "Ad Blocker",
    ssFacebookAdsEnabled: "Ad Blocker",
    ssAntiAdblockEnabled: "Ad Blocker",
    ssAdSlotCollapseEnabled: "Ad Blocker",
  };

  // Which modules each wizard path enables. NB: the Game Blocker and AI Blocker
  // groups are deliberately absent from "family" and "focus" — blocking every
  // game site, or every AI assistant, is not an obvious default for anyone who
  // did not ask for it by name, so they stay deliberate opt-ins on the settings
  // page. "all" picks them up automatically via Object.keys below.
  //
  // Three things are in no path at all, "all" included, because each rearranges
  // sites in a way people should pick for themselves: Site cleanup, the Search
  // Result Filter, and un-sticking floating videos. The page says so.
  const PATHS = {
    family: [
      "badLanguageEnabled",
      "familySafe",
      "toxicHiderEnabled",
      "gamblingEnabled",
      "ssGoreShockEnabled",
      "fpScamEnabled",
    ],
    focus: [
      "doomscrollEnabled",
    ],
    scams: [
      "ssSafetyEnabled",
      "ssFraudEnabled",
      "ssPiracyEnabled",
      "ssCryptojackingEnabled",
      "ssAiSlopEnabled",
      "fpScamEnabled",
      "fpTradingEnabled",
      "fpMlmEnabled",
      "urlShortenerResolverEnabled",
    ],
    all: Object.keys(MODULE_LABELS),
    skip: [],
  };

  // Reuse the same central toggle plumbing the popup/options pages use:
  // SET_MODULE_STATE is handled by background/service-worker.js.
  // The ones that bring block lists with them.
  const HEAVY_PATHS = ["family", "scams", "all"];

  // Resolves whether the service worker switched it on.
  async function enableModule(key) {
    try {
      const reply = await chrome.runtime.sendMessage({ type: SET_MODULE_STATE, key, enabled: true });
      if (reply && reply.ok) return true;
      console.error("[Sieve] could not switch on", key, reply && reply.error);
    } catch (err) {
      console.error("[Sieve] could not switch on", key, err);
    }
    return false;
  }

  // Everything is saved in one write, as the switches in Settings save it, and
  // each blocker builds its rules after that. One key at a time, each write
  // waited for the rules of the one before: "I want it all" took a minute and a
  // half on a new install, and closing the page part-way lost the rest.
  //
  // The gambling blocker is the exception: only the service worker can switch
  // that one on. It is on from the start, so there is rarely anything to do.
  //
  // The page then says which went on and which did not.
  async function applyPath(path) {
    const { gamblingEnabled } = await chrome.storage.local.get({ gamblingEnabled: true });
    const keys = PATHS[path] || [];
    const asked = keys.filter((key) => key === "gamblingEnabled" && !gamblingEnabled);
    const saved = keys.filter((key) => !asked.includes(key));
    const on = [];
    const failed = [];
    try {
      await chrome.storage.local.set(Object.fromEntries(saved.map((key) => [key, true])));
      on.push(...saved);
    } catch (err) {
      console.error("[Sieve] could not save the choice:", err);
      failed.push(...saved);
    }
    for (const key of asked) ((await enableModule(key)) ? on : failed).push(key);
    return { on, failed };
  }

  function setLoading(isLoading) {
    const veil = document.getElementById("loading-veil");
    if (!veil) return;
    veil.hidden = !isLoading;
  }

  function setWizardUsed(used) {
    const buttons = document.querySelectorAll("#wizard-options .wizard-option");
    buttons.forEach((btn) => {
      btn.disabled = used;
      btn.classList.toggle("is-used", used);
    });
  }

  // The names behind some keys, each once.
  function labelsFor(keys) {
    return [...new Set(keys.map((key) => MODULE_LABELS[key] || key))];
  }

  function renderConfirmation(path, { on, failed }) {
    const body = document.getElementById("confirmation-body");
    body.textContent = "";

    if (path === "skip") {
      const p = document.createElement("p");
      p.textContent = "Nothing extra was switched on. Turn on whatever you want from Settings.";
      body.appendChild(p);
    } else {
      const names = labelsFor(on);
      if (names.length) {
        const intro = document.createElement("p");
        intro.textContent = `Switched on ${names.length} protection${names.length === 1 ? "" : "s"}:`;
        body.appendChild(intro);

        const ul = document.createElement("ul");
        for (const name of names) {
          const li = document.createElement("li");
          li.textContent = name;
          ul.appendChild(li);
        }
        body.appendChild(ul);

        // Saved at once, but the browser takes its time over long block lists.
        if (HEAVY_PATHS.includes(path)) {
          const p = document.createElement("p");
          p.textContent = "The longer block lists finish loading over the next minute or two.";
          body.appendChild(p);
        }
      }
      if (failed.length) {
        const p = document.createElement("p");
        p.className = "pin-error";
        p.setAttribute("role", "alert");
        p.textContent = `Couldn't switch on: ${labelsFor(failed).join(", ")}. Choose again above, or try from Settings.`;
        body.appendChild(p);
        setWizardUsed(false);
      }
    }

    // (The "you can change this in Settings" line lives once, under the
    // finish button, rather than repeated here.)
    document.getElementById("confirmation").hidden = false;
    document.getElementById("confirmation").scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  async function onPathChosen(path) {
    setWizardUsed(true);

    if (path === "skip") {
      renderConfirmation(path, { on: [], failed: [] });
      return;
    }

    // Show a loading veil for module-heavy paths so the page doesn't feel frozen.
    if (HEAVY_PATHS.includes(path)) setLoading(true);

    const result = await applyPath(path);
    setLoading(false);

    // Family path: enable modules first, then offer the PIN. Not when there is
    // one already: this page can be opened again at any time, and this step
    // would be a way to replace a PIN without knowing it.
    if (path === "family" && !(await SieveGuardian.isEnabled())) {
      window._lastChosenPath = path;
      window._lastResult = result;
      document.getElementById("pin-setup").hidden = false;
      document.getElementById("pin-setup").scrollIntoView({ behavior: "smooth", block: "nearest" });
      return;
    }
    renderConfirmation(path, result);
  }

  function setupWizard() {
    const container = document.getElementById("wizard-options");
    if (!container) return;

    container.addEventListener("click", (e) => {
      const option = e.target.closest(".wizard-option");
      if (!option || option.disabled) return;
      const path = option.dataset.path;
      if (!path) return;
      onPathChosen(path);
    });

    setupPinFlow();
  }

  function setupPinFlow() {
    const newInput = document.getElementById("pin-new");
    const confirmInput = document.getElementById("pin-confirm");
    const setBtn = document.getElementById("pin-set-btn");
    const skipBtn = document.getElementById("pin-skip-btn");
    const successBtn = document.getElementById("pin-success-btn");
    const errorEl = document.getElementById("pin-error");
    const formEl = document.getElementById("pin-form");
    const successEl = document.getElementById("pin-success");

    if (!setBtn || !SieveGuardian) return;

    function showError(msg) {
      errorEl.textContent = msg;
    }

    function clearError() {
      errorEl.textContent = "";
    }

    async function setPin() {
      clearError();
      const pin = newInput.value.trim();
      const confirm = confirmInput.value.trim();

      // Any 4+ characters, not digits only — see the note on isValidPin in
      // options/options.js. A user's lock is sentences he retypes from paper.
      if (typeof pin !== "string" || pin.length < 4) {
        showError("Use at least 4 characters — letters, numbers or whole sentences all work.");
        return;
      }
      if (pin !== confirm) {
        showError("PINs don't match.");
        return;
      }

      try {
        if ((await SieveGuardian.setPin(pin)) === false) {
          showError("A PIN is already set. You can change it in Settings, under Lock.");
          return;
        }
        formEl.hidden = true;
        successEl.hidden = false;
      } catch (err) {
        console.error("[Sieve] onboarding PIN setup failed:", err);
        showError("Could not set PIN. Please try again.");
      }
    }

    function finishPinStep() {
      document.getElementById("pin-setup").hidden = true;
      renderConfirmation(window._lastChosenPath, window._lastResult || { on: [], failed: [] });
    }

    setBtn.addEventListener("click", setPin);
    successBtn.addEventListener("click", finishPinStep);
    skipBtn.addEventListener("click", finishPinStep);

    // Allow Enter to submit from either input.
    [newInput, confirmInput].forEach((input) => {
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") setPin();
      });
    });
  }

  function setupFinish() {
    const finishBtn = document.getElementById("finish-btn");
    if (!finishBtn) return;
    finishBtn.addEventListener("click", async () => {
      // Open the full settings page (matches the popup's "Open Settings" flow),
      // then close the onboarding tab so the user isn't left with two Sieve tabs.
      chrome.runtime.openOptionsPage();
      try {
        const tab = await chrome.tabs.getCurrent();
        if (tab?.id) chrome.tabs.remove(tab.id);
      } catch (err) {
        console.error("[Sieve] could not close onboarding tab:", err);
      }
    });
  }

  function setupBlockNSFWLink() {
    const link = document.getElementById("blocknsfw-link");
    if (!link) return;
    const isFirefox = /firefox/i.test(navigator.userAgent);
    link.href = isFirefox
      ? "https://addons.mozilla.org/en-US/firefox/addon/blocknsfw-porn-adult-content/"
      : "https://chromewebstore.google.com/detail/blocknsfw-%E2%80%93-porn-adult-co/fiecjgpoilkhmoieaboolkfmgbnhlhop?authuser=0&hl=en";
  }

  setupWizard();
  setupFinish();
  setupBlockNSFWLink();
})();
