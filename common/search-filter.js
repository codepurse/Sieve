// common/search-filter.js
// Sieve — Search Result Filter: the rule model, shared by the settings page and
// the search-page content script.
//
// A rule is { pattern, color }:
//   color === 0   hide this result from the search page
//   color >= 1    keep it, but tint it with palette colour N (1-based)
//
// Storing the colour ALONGSIDE the pattern is the whole design. uBlacklist,
// which is where users know this feature from, encodes it in the text instead
// ("@1*://*.example.com/*") because its rules live in one big textarea and
// there is nowhere else to put it. Sieve's lists are real rows, so the colour is
// a control on the row and there is no syntax to get wrong.
//
// Pattern syntax is uBlacklist's, via common/keyword-pattern.js, so a user can
// paste a list they already keep:
//
//     example.com          the domain and its subdomains
//     *.example.com        the same thing, written the other way
//     example.com/docs/*   only under that path
//     .edu                 any host ending in .edu
//     *://*.example.com/*  a full match pattern (the scheme part is ignored)
//     /example\.(net|org)/ a regex over the whole URL
//     title/Example/       a regex over the result's title
//
// Subscribed lists arrive alongside the rules (see compile): each list's sites
// are one packed index (common/host-index.js), looked up per result rather than
// walked, and its few non-site rules compile like any other, remembering which
// list they came from.
//
// This module is pure: no storage, no DOM. It is loaded in the settings page and
// in the content script, and both must agree about what a rule means.

(() => {
  "use strict";

  if (window.SieveSearchFilter) return;

  const HIDE = 0;

  // Characters that mean something to a regex and must be neutralised before a
  // user's glob is turned into one. "*" is deliberately absent: it is the one
  // character we DO want to translate.
  const REGEX_SPECIALS = /[.+?^${}()|[\]\\]/g;

  // --- wildcard patterns --------------------------------------------------

  // Split "*://*.example.com/docs/*" into { host: "example.com", path: "/docs/*" }.
  // The scheme is dropped: Sieve has no reason to treat http and https results
  // differently, and keeping it would only be a way for a rule to silently miss.
  function parseWildcard(raw) {
    let value = String(raw || "").trim().toLowerCase();
    value = value.replace(/^(\*|https?|ftp):\/\//, "").replace(/^\/\//, "");
    const slash = value.indexOf("/");
    const host = (slash === -1 ? value : value.slice(0, slash)).replace(/^\*\./, "");
    const path = slash === -1 ? "" : value.slice(slash);
    return { host, path };
  }

  // "example.com" covers its subdomains; ".edu" (or bare "edu") covers the TLD.
  function hostMatches(ruleHost, host) {
    if (!ruleHost || ruleHost === "*") return true;
    if (ruleHost.startsWith(".")) return host.endsWith(ruleHost);
    return host === ruleHost || host.endsWith("." + ruleHost);
  }

  // An empty path, "/" or "/*" means "anywhere on the site". Otherwise the rule
  // is a prefix glob, so "/docs/*" matches /docs/a but not /blog.
  //
  // Compiling the glob is memoised on the rule (see compile() below), because
  // this is asked once per rule per RESULT: a page of twenty results against a
  // list of a few hundred path-scoped rules used to build several thousand
  // RegExp objects, on every pass. The uncached path is kept for direct callers
  // — the settings page validates a single pattern at a time — and for anything
  // that reaches this without a compiled rule.
  const pathRegexCache = new Map();

  function pathRegex(rulePath) {
    let re = pathRegexCache.get(rulePath);
    if (re !== undefined) return re;
    const source = "^" + rulePath.replace(REGEX_SPECIALS, "\\$&").replace(/\*/g, ".*");
    try {
      re = new RegExp(source, "i"); // rules are kept in lower case; addresses are not
    } catch (_) {
      re = null;
    }
    // Bounded: a stored list is finite, and this only ever holds one entry per
    // distinct path glob the user has written.
    if (pathRegexCache.size < 2000) pathRegexCache.set(rulePath, re);
    return re;
  }

  function pathMatches(rulePath, path) {
    if (!rulePath || rulePath === "/" || rulePath === "/*") return true;
    const re = pathRegex(rulePath);
    return re ? re.test(path) : false;
  }

  // --- rules --------------------------------------------------------------

  // A pattern is valid if KeywordPattern accepts it. Wildcards always pass;
  // the regex forms go through its syntax, flag and catastrophic-backtracking
  // checks, so a pattern that could hang a page is refused while the user is
  // still looking at it.
  function validate(pattern) {
    if (typeof KeywordPattern === "undefined") {
      return { ok: String(pattern || "").trim().length > 0, error: "" };
    }
    const result = KeywordPattern.validateListEntry(pattern);
    return { ok: result.ok, error: result.error || "" };
  }

  // Turn stored rules into matchers once, so the per-result work is cheap.
  // A rule that no longer compiles is dropped rather than thrown: one bad line
  // in a long list should not stop the other lines working.
  // `source` is carried through untouched so the page can say WHERE a rule came
  // from — the user's own list, the global Blocked list, or a subscribed list
  // (with its name), which is the whole point of being able to ask "why did
  // this disappear?".
  //
  // `lists` are subscribed lists: [{ name, color, hosts, patterns }], where
  // hosts is a packed string (common/host-index.js) and patterns the list's
  // non-site rules. A list's sites become ONE "hostset" matcher, however many
  // thousands there are.
  function compile(rules, lists) {
    const out = [];
    for (const rule of rules || []) {
      const compiled = compileOne(rule && rule.pattern, Number(rule && rule.color) || HIDE, (rule && rule.source) || "rule");
      if (compiled) out.push(compiled);
    }
    for (const list of lists || []) {
      if (!list) continue;
      const color = Number(list.color) || HIDE;
      const listName = String(list.name || "a subscribed list");
      if (list.hosts && typeof SieveHostIndex !== "undefined") {
        const index = SieveHostIndex.createHostIndex(list.hosts);
        if (index.size) out.push({ pattern: listName, source: "list", listName, color, kind: "hostset", index });
      }
      for (const pattern of list.patterns || []) {
        const compiled = compileOne(pattern, color, "list");
        if (compiled) out.push({ ...compiled, listName });
      }
    }
    return out;
  }

  function compileOne(rawPattern, color, source) {
    const pattern = String(rawPattern || "").trim();
    if (!pattern) return null;
    if (typeof KeywordPattern === "undefined") {
      return { pattern, source, color, kind: "wildcard", ...parseWildcard(pattern) };
    }
    const compiled = KeywordPattern.compileListEntry(pattern);
    // "tld" is a wildcard as far as this module is concerned: KeywordPattern
    // splits ".edu" out as its own kind because a whole domain ending needs
    // different treatment in the NETWORK rules, where matching every request
    // on every site would be ruinous. Here there is one hostname per result
    // to test, and hostMatches() already reads a leading dot as an ending.
    if (compiled.kind === "wildcard" || compiled.kind === "tld") {
      return { pattern, source, color, kind: "wildcard", ...(asciiParts(pattern) || parseWildcard(pattern)) };
    }
    if (compiled.regex) return { pattern, source, color, kind: compiled.kind, regex: compiled.regex };
    return null;
  }

  // "münchen.de/café" as the browser spells it, "xn--mnchen-3ya.de/caf%C3%A9",
  // because that is what the result's own address says. Null for a pattern that
  // is plain already.
  function asciiParts(pattern) {
    if (!/[^\x00-\x7f]/.test(pattern)) return null;
    const { kind, host, tld, path } = KeywordPattern.parseListEntry(pattern);
    return kind === "tld" ? { host: "." + tld, path: "" } : { host, path };
  }

  function ruleMatches(rule, url, host, path, title) {
    if (rule.kind === "wildcard") return hostMatches(rule.host, host) && pathMatches(rule.path, path);
    if (rule.kind === "title") return rule.regex.test(title || "");
    return rule.regex.test(url);
  }

  // What should happen to this result? Returns a colour index, or null for
  // "leave it alone".
  //
  // Hiding beats highlighting when both match. A user who has asked for a site
  // to be gone has made the stronger statement, and the failure modes are not
  // symmetric: a result wrongly tinted is a wrong colour, a result wrongly shown
  // is the thing they were trying not to look at.
  function match(compiled, url, title) {
    return explain(compiled, url, title).color;
  }

  // The same decision, with its reasons kept: { host, color, matched, winner }.
  //   matched  every rule that matched, in list order
  //   winner   the one that decided the outcome, or null if nothing matched
  // Unlike match() this cannot short-circuit on the first hide, because a
  // result can be caught by several rules and a user asking "why is this gone?"
  // deserves all of them, not just the first.
  function explain(compiled, url, title) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (_) {
      return { host: "", color: null, matched: [], winner: null };
    }
    const host = parsed.hostname.replace(/^www\./, "").toLowerCase();
    const path = parsed.pathname + parsed.search;

    const matched = [];
    for (const rule of compiled) {
      if (rule.kind === "hostset") {
        // Reported as the entry that matched, read like a site rule, so the
        // page can say "example.com, from <list>" rather than just the list.
        const hit = rule.index.find(host);
        if (hit) {
          matched.push({ pattern: hit, host: hit, path: "", kind: "wildcard", color: rule.color, source: rule.source, listName: rule.listName });
        }
      } else if (ruleMatches(rule, url, host, path, title)) {
        matched.push(rule);
      }
    }

    let winner = null;
    for (const rule of matched) {
      if (rule.color === HIDE) {
        winner = rule;
        break; // hiding always wins
      }
      if (!winner || rule.color < winner.color) winner = rule;
    }
    return { host, color: winner ? winner.color : null, matched, winner };
  }

  window.SieveSearchFilter = {
    HIDE,
    validate,
    compile,
    match,
    explain,
    parseWildcard,
    hostMatches,
    pathMatches,
  };
})();
