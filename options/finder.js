// ===========================================================================
// Find a setting — Ctrl K (⌘K on a Mac), or "/", from anywhere in Settings.
//
// With one section on screen at a time and more than a hundred settings, this
// is the way to any of them: a sheet over the page, a line to type in, and the
// matching settings with where each one lives and whether it is on. Enter goes
// there with the switch focused, so Space then flips it. The finder never
// changes a setting itself, so it can never be a way round the PIN, a cool-off
// or the Seal.
//
// Two halves. The first is plain functions over plain data — what matches, in
// what order, which letters to mark — and is what test/finder-test.mjs runs.
// The second reads the page and drives the dialog (#finder in options.html).
//
// What it searches is read off the page itself, so a new switch is findable
// the moment it exists. When people call something by a name the page doesn't
// use ("whitelist", "dark mode"), that name goes in a data-find attribute on
// the element, beside the words it stands for.
// ===========================================================================

const SieveFinder = (() => {
  "use strict";

  // -------------------------------------------------------------------------
  // Matching — no DOM below this line until "The page".
  // -------------------------------------------------------------------------

  // Words that say what you want to do rather than what you are looking for.
  // "how do I turn off ads" is a search for ads: these add a little when they
  // match and never rule a setting out — unless they are all there is.
  const SOFT_WORDS = new Set(
    ("a an and are at be block can change disable do does enable find for from get hide how i in is it make me my " +
      "of off on or remove set setting settings show sieve stop switch the this to turn want what when where with").split(" ")
  );

  // What a word is worth by where it was found.
  const FIELDS = { label: 100, find: 72, where: 45, desc: 30 };

  function wordsOf(text) {
    return String(text || "")
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "") // é is e
      .toLowerCase()
      .replace(/['’]/g, "") // what's is whats, however it is typed
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean);
  }

  // How far apart two words are, counting a swapped pair as one slip — and
  // against the closest BEGINNING of `word`, so a slip is forgiven while the
  // rest of the word is still being typed.
  function slips(typed, word) {
    const rows = [Array.from({ length: word.length + 1 }, (_, j) => j)];
    for (let i = 1; i <= typed.length; i++) {
      const row = [i];
      for (let j = 1; j <= word.length; j++) {
        const same = typed[i - 1] === word[j - 1] ? 0 : 1;
        row[j] = Math.min(rows[i - 1][j] + 1, row[j - 1] + 1, rows[i - 1][j - 1] + same);
        if (i > 1 && j > 1 && typed[i - 1] === word[j - 2] && typed[i - 2] === word[j - 1]) {
          row[j] = Math.min(row[j], rows[i - 2][j - 2] + 1);
        }
      }
      rows.push(row);
    }
    return Math.min(...rows[typed.length]);
  }

  const singular = (word) => (word.length > 2 && word.endsWith("s") ? word.slice(0, -1) : word);

  // How well one typed word matches one word on the page, 0 to 1.
  function match(typed, word, fuzzy) {
    if (word === typed) return 1;
    if (word.startsWith(typed)) return 0.9;
    if (word === singular(typed)) return 0.85; // "cookies" is after the Cookie banner fixer too
    if (typed.length >= 3 && word.includes(typed)) return 0.6;
    if (!fuzzy || typed.length < 4) return 0;
    // The first letter is the one people rarely miss, and asking for it keeps
    // unrelated words of the same length out.
    if (typed[0] !== word[0]) return 0;
    const allowed = typed.length < 8 ? 1 : 2;
    return slips(typed, word) <= allowed ? 0.5 : 0;
  }

  function bestIn(typed, words, fuzzy) {
    let best = 0;
    for (const word of words) best = Math.max(best, match(typed, word, fuzzy));
    return best;
  }

  function score(item, typed, fuzzy) {
    const firm = typed.filter((w) => !SOFT_WORDS.has(w));
    const needed = firm.length ? firm : typed;
    let total = 0;
    let fromDesc = false;
    for (const word of needed) {
      let best = 0;
      let field = "";
      for (const name of Object.keys(FIELDS)) {
        // One or two letters match the start of half the words in a paragraph.
        if (name === "desc" && word.length < 3) continue;
        const points = FIELDS[name] * bestIn(word, item.words[name], fuzzy);
        if (points > best) {
          best = points;
          field = name;
        }
      }
      if (!best) return null; // every word has to mean something here
      if (field === "desc") fromDesc = true;
      total += best;
    }
    let points = total / needed.length;

    if (firm.length) {
      for (const word of typed) if (SOFT_WORDS.has(word) && bestIn(word, item.words.label, false)) points += 2;
    }
    const label = item.words.label.join(" ");
    const phrase = typed.join(" ");
    if (label === phrase) points += 50;
    else if (label.startsWith(phrase)) points += 30;
    else if (` ${label}`.includes(` ${phrase}`)) points += 15;
    // Of two labels that both have the word, the one that is mostly that word.
    const telling = item.words.label.filter((w) => !SOFT_WORDS.has(w));
    const covered = telling.filter((w) => needed.some((n) => w.startsWith(n))).length;
    points += 10 * (covered / Math.max(1, telling.length));

    return { points, fromDesc };
  }

  // items: [{ label, where, desc, find, kind }], in page order; kind is 0 for a
  // section, 1 for a group, 2 for a setting. Returns { results, fuzzy }: the
  // items that match, best first, each with `fromDesc` — true when the reader
  // needs to see the description to know why it is there. `fuzzy` says that
  // nothing matched as typed and these are the nearest by spelling.
  function rank(items, query, limit = 10) {
    const typed = wordsOf(query);
    if (!typed.length) return { results: [], fuzzy: false };
    const prepared = items.map((item, order) => ({
      item,
      order,
      words: {
        label: wordsOf(item.label),
        find: wordsOf(item.find),
        where: wordsOf(item.where),
        desc: wordsOf(item.desc),
      },
    }));

    const run = (words, fuzzy) =>
      prepared
        .map((p) => ({ p, hit: score(p, words, fuzzy) }))
        .filter((r) => r.hit)
        .sort((a, b) => b.hit.points - a.hit.points || a.p.item.kind - b.p.item.kind || a.p.order - b.p.order)
        .slice(0, limit)
        .map((r) => ({ ...r.p.item, fromDesc: r.hit.fromDesc }));

    let results = run(typed, false);
    // "pop up", "white list": one word on the page, two as typed.
    if (!results.length && typed.length > 1) results = run([typed.join("")], false);
    if (results.length) return { results, fuzzy: false };
    results = run(typed, true);
    return { results, fuzzy: results.length > 0 };
  }

  // Where the typed words sit in `text`, as [start, end] pairs that never
  // overlap. The start of a word is preferred; the middle of one is marked
  // only when that is the only place it matched.
  function marks(text, query) {
    const low = text.toLowerCase();
    if (low.length !== text.length) return []; // a letter that changes length in lower case would shift every mark
    const spans = [];
    for (const typed of wordsOf(query)) {
      const word = low.includes(typed) ? typed : singular(typed);
      const starts = [];
      const inside = [];
      for (let at = low.indexOf(word); at >= 0; at = low.indexOf(word, at + 1)) {
        const before = at ? low[at - 1] : " ";
        (/[\p{L}\p{N}]/u.test(before) ? inside : starts).push([at, at + word.length]);
      }
      spans.push(...(starts.length ? starts : word.length >= 3 ? inside : []));
    }
    spans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    const merged = [];
    for (const span of spans) {
      const last = merged[merged.length - 1];
      if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1]);
      else merged.push(span);
    }
    return merged;
  }

  // The part of a description that has the match in it, starting a few words
  // before it. The end is left to CSS, which knows how wide the sheet is.
  function excerpt(text, query, lead = 28) {
    const firm = wordsOf(query).filter((w) => !SOFT_WORDS.has(w));
    const found = marks(text, firm.length ? firm.join(" ") : query);
    if (!found.length || found[0][0] <= lead) return text;
    const space = text.indexOf(" ", found[0][0] - lead);
    const from = space < 0 || space >= found[0][0] ? found[0][0] : space + 1;
    return `…${text.slice(from)}`;
  }

  // -------------------------------------------------------------------------
  // The page
  // -------------------------------------------------------------------------

  const tidy = (text) => String(text || "").replace(/\s+/g, " ").trim();
  const textOf = (el) => tidy(el && el.textContent);

  // The text an element carries itself, without its children's (a group title
  // without its BETA stamp).
  function ownText(el) {
    if (!el) return "";
    let text = "";
    for (const node of el.childNodes) if (node.nodeType === Node.TEXT_NODE) text += node.textContent;
    return tidy(text);
  }

  // Hidden for a reason other than "not the section on screen": a panel that
  // is closed because the switch above it is off. Going there would show
  // nothing, so its words count towards the group it is in instead.
  function isReachable(el) {
    for (let n = el; n && n.id !== "main"; n = n.parentElement) {
      if (n.hidden && !n.classList.contains("section")) return false;
    }
    return true;
  }

  // true or false for a switch, null where a plain answer would mislead: not a
  // switch, or one that is set but asleep because its group's own switch (or
  // the switch that covers it) is off.
  function stateOf(el) {
    if (!el.matches(".switch-row, .ds-site")) return null; // a list of switches has no one answer
    const input = el.querySelector(".switch input[type='checkbox'], .ds-site-toggle input[type='checkbox']");
    if (!input) return null;
    if (!input.checked) return false;
    if (input.disabled) return null;
    const master = el.closest(".has-master") && el.closest(".has-master").querySelector(".is-master input");
    return master && master !== input && !master.checked ? null : true;
  }

  // Everything findable, in page order. Read at every keystroke rather than
  // once, so a row added later (a site of your own, a list that loaded late)
  // is there, and a switch says what it is now.
  function readPage() {
    const items = [];
    for (const section of document.querySelectorAll("main > .section")) {
      const link = document.querySelector(`.nav-link[data-target="${section.id}"]`);
      if (link && link.hidden) continue; // not offered in the index, so not here either
      const name = textOf(link && link.querySelector(".nav-name")) || textOf(section.querySelector(".section-title"));
      items.push({
        el: section,
        label: name,
        where: "",
        desc: textOf(section.querySelector(".section-desc")),
        find: section.dataset.find,
        number: textOf(link && link.querySelector(".nav-num")),
        kind: 0,
      });

      for (const group of section.querySelectorAll(".group")) {
        if (!isReachable(group)) continue;
        const title = ownText(group.querySelector(".group-title"));
        const where = `${name} · ${title}`;
        const closed = []; // names of settings in here that cannot be shown yet
        const rows = [];
        const add = (el, label, desc, find) => {
          if (!label) return;
          if (!isReachable(el)) closed.push(label);
          else rows.push({ el, label, where, desc, find, kind: 2 });
        };

        for (const row of group.querySelectorAll(".switch-row")) {
          const desc = Array.from(row.querySelectorAll(".description"), textOf).join(" ");
          // Its sub-heading ("In the player") is a way to look for it too.
          const field = row.closest(".field");
          const heading = textOf(field && field.querySelector(".field-title"));
          add(row, textOf(row.querySelector(".label")), desc, `${row.dataset.find || ""} ${heading}`);
        }
        for (const heading of group.querySelectorAll(".field-title")) {
          const field = heading.closest(".field");
          if (!field || field.querySelector(".switch-row")) continue; // its rows are in already
          add(field, ownText(heading), "", field.dataset.find);
        }
        for (const site of group.querySelectorAll(".ds-site")) {
          add(site, `${textOf(site.querySelector(".ds-site-name"))} daily limit`, "", "time limit doomscroll");
        }

        const inside = closed.length ? `Inside: ${closed.join(" · ")}` : "";
        const about = tidy(`${textOf(group.querySelector(".group-desc"))} ${inside}`);
        // A group named after its own switch (Doomscroll Stopper) is one thing
        // to the person looking for it: the switch, which can say if it is on.
        const same = rows.find((row) => row.label === title);
        if (same) {
          same.desc = about;
          same.find = `${same.find || ""} ${group.dataset.find || ""}`;
        } else {
          items.push({ el: group, label: title, where: name, desc: about, find: group.dataset.find, kind: 1 });
        }
        items.push(...rows);
      }
    }
    return items.filter((item) => item.label);
  }

  function make(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text) el.textContent = text;
    return el;
  }

  // Text with the typed words marked, built from text nodes — never markup.
  function marked(className, text, query) {
    const el = make("span", className);
    let from = 0;
    for (const [start, end] of marks(text, query)) {
      el.append(text.slice(from, start), make("mark", "", text.slice(start, end)));
      from = end;
    }
    el.append(text.slice(from));
    return el;
  }

  const HASH = "#find"; // options.html#find opens here with the finder up (the toolbar popup uses it)

  // Ctrl K, or ⌘K on a Mac, where Ctrl K already means "cut to the end of the
  // line" in a text box. By the letter, or by the key when the keyboard is in
  // an alphabet without a K.
  function isShortcut(e, isMac) {
    if (e.altKey || e.shiftKey || (isMac ? !e.metaKey || e.ctrlKey : !e.ctrlKey || e.metaKey)) return false;
    const key = String(e.key || "").toLowerCase();
    return key === "k" || (e.code === "KeyK" && !/^[a-z]$/.test(key));
  }

  // A switch is an <input> too, and it is where the finder leaves you: "/" has
  // to work from there.
  const isTyping = (t) =>
    !!t &&
    (t.isContentEditable ||
      /^(TEXTAREA|SELECT)$/.test(t.tagName) ||
      (t.tagName === "INPUT" && !/^(checkbox|radio|range|button|submit|reset|color|file)$/.test(t.type)));

  function setup(nav) {
    const dialog = document.getElementById("finder");
    const opener = document.getElementById("finder-open");
    const input = document.getElementById("finder-input");
    const list = document.getElementById("finder-results");
    const note = document.getElementById("finder-note");
    const status = document.getElementById("finder-status");
    const flip = document.getElementById("finder-flip"); // "Space then flips the switch"
    if (!dialog || !opener || !input || !list || !nav) return;

    const isMac = /mac/i.test((navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || "");
    document.getElementById("finder-key").textContent = isMac ? "⌘K" : "Ctrl K";

    let results = [];
    let active = -1;

    function setActive(i, scroll = true) {
      active = i;
      flip.hidden = !results[i] || results[i].kind !== 2 || stateOf(results[i].el) === null;
      Array.from(list.children).forEach((li, j) => li.setAttribute("aria-selected", String(j === i)));
      const li = list.children[i];
      if (!li) return input.removeAttribute("aria-activedescendant");
      input.setAttribute("aria-activedescendant", li.id);
      if (scroll) li.scrollIntoView({ block: "nearest" });
    }

    function resultRow(r, i, query) {
      const li = make("li", "finder-result");
      li.id = `finder-opt-${i}`;
      li.setAttribute("role", "option");

      const words = make("span", "finder-result-words");
      words.append(marked("finder-result-label", r.label, query));
      if (r.fromDesc && r.desc) words.append(marked("finder-result-desc", excerpt(r.desc, query), query));
      if (query && r.kind) words.append(make("span", "finder-result-where", r.where));
      li.append(words);

      const state = r.kind === 2 ? stateOf(r.el) : null;
      if (state !== null) li.append(make("span", `finder-result-state${state ? " is-on" : ""}`, state ? "On" : "Off"));
      else if (!query && r.number) li.append(make("span", "finder-result-num", r.number));
      else if (query && !r.kind) li.append(make("span", "finder-result-num", "Section"));

      li.addEventListener("mousedown", (e) => e.preventDefault()); // the box keeps the focus
      li.addEventListener("click", () => choose(i));
      li.addEventListener("mousemove", () => active !== i && setActive(i, false));
      return li;
    }

    function render() {
      const query = input.value.trim();
      const items = readPage();
      let fuzzy = false;
      if (query) ({ results, fuzzy } = rank(items, query));
      else results = items.filter((item) => item.kind === 0); // nothing typed yet: the index, to walk with the arrows

      if (!query) note.textContent = "Go to";
      else if (!results.length) note.textContent = "Nothing found";
      else note.textContent = fuzzy ? "Closest by spelling" : "Settings";

      list.replaceChildren(...results.map((r, i) => resultRow(r, i, query)));
      if (!results.length) {
        const none = make("li", "finder-none", `No setting matches “${query}”. Try one word for it, such as a site or what it does.`);
        none.setAttribute("role", "presentation");
        list.append(none);
      }
      list.scrollTop = 0;
      setActive(results.length ? 0 : -1);
      status.textContent = !query ? "" : results.length === 1 ? "1 setting" : `${results.length} settings`;
    }

    function open() {
      if (dialog.open) return;
      // The lock's dialog asks for a PIN on top of everything; leave it be.
      const lock = document.querySelector(".sg-backdrop");
      if (lock && !lock.hidden) return;
      input.value = "";
      dialog.showModal(); // the rest of the page is inert, and focus comes back on close
      render();
      input.focus();
    }

    function choose(i) {
      const r = results[i];
      if (!r) return;
      dialog.close();
      nav.goTo(r.el);
    }

    opener.addEventListener("click", open);
    document.getElementById("finder-close").addEventListener("click", () => dialog.close());
    // The sheet fills the dialog, so a press on the dialog itself is a press on
    // the page behind it. mousedown, not click: selecting text in the box and
    // letting go outside it should not close anything.
    dialog.addEventListener("mousedown", (e) => {
      if (e.target === dialog) dialog.close();
    });

    input.addEventListener("input", render);
    input.addEventListener("keydown", (e) => {
      if (e.isComposing) return; // Enter is choosing a character, not a result
      const last = results.length - 1;
      if (e.key === "ArrowDown") setActive(active >= last ? 0 : active + 1);
      else if (e.key === "ArrowUp") setActive(active <= 0 ? last : active - 1);
      else if (e.key === "PageDown") setActive(Math.min(last, active + 5));
      else if (e.key === "PageUp") setActive(Math.max(Math.min(0, last), active - 5));
      else if (e.key === "Enter") choose(active);
      else return;
      e.preventDefault();
    });

    // A search box clears itself on the first Esc and closes on the second.
    // Here one Esc leaves, as it does everywhere else on the page.
    dialog.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || e.isComposing) return;
      e.preventDefault();
      dialog.close();
    });

    document.addEventListener("keydown", (e) => {
      if (isShortcut(e, isMac)) {
        e.preventDefault(); // the browser's own Ctrl K is the address bar
        if (dialog.open) dialog.close();
        else open();
      } else if (e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey && !dialog.open && !isTyping(e.target)) {
        e.preventDefault();
        open();
      }
    });

    // options.html#find — from the toolbar popup. The hash goes back to the
    // section on screen, so a reload doesn't open the finder again.
    function openFromHash() {
      if (location.hash !== HASH) return;
      history.replaceState(null, "", `#${nav.currentId()}`);
      open();
    }
    window.addEventListener("hashchange", openFromHash);
    openFromHash();
  }

  return { HASH, rank, marks, excerpt, isShortcut, isTyping, setup };
})();
