// test/custom-block-page-test.mjs
// Sieve — the page-side half of the blocked-sites list (content/custom-block.js)
// on a real page: pictures that change after they were first looked at, blocked
// pictures used as a background, and page titles that arrive late.
//
//   node --test test/
//
// Which addresses an entry matches is test/blocklist-pattern-test.mjs.

import test from "node:test";
import assert from "node:assert/strict";
import { FAKE_CHROME, needsChrome, runPage } from "./headless-page.mjs";

const page = (store, body, script, head = "") =>
  `<!doctype html><html><head><meta charset="utf-8">${head}</head><body>${FAKE_CHROME(store)}
<script src="/__bundle.js?common/keyword-pattern.js,content/custom-block.js"></script>
${body}<script>(async () => {${script}})();</script></body></html>`;

// Nothing here is fetched: the names end in .invalid.
const BAD = "https://blocked.invalid/p.jpg";
const OK = "https://fine.invalid/p.jpg";
const LIST = { customBlocks: ["blocked.invalid"] };
const GONE = `const gone = (id) => getComputedStyle(document.getElementById(id)).display === "none";`;

test("a picture that turns into a blocked one is hidden", needsChrome, async () => {
  const r = await runPage(
    page(LIST, `<img id="lazy" src="${OK}"><img id="bad" src="${BAD}"><img id="ok" src="${OK}">`, `${GONE}
      await wait(900); const before = gone("lazy");
      document.getElementById("lazy").src = "${BAD}";
      await wait(900); report({ before, lazy: gone("lazy"), bad: gone("bad"), ok: gone("ok") });`)
  );
  assert.deepEqual(r, { before: false, lazy: true, bad: true, ok: false });
});

// It used to take the element away with its picture, and that element can be
// the article, or the page.
test("a blocked background goes and what it was behind stays", needsChrome, async () => {
  const r = await runPage(
    page(LIST, `<article id="a" style="background-image:url('${BAD}')">The whole article.</article>
      <div id="b" style="background:url(${OK})">Fine</div>`, `${GONE}
      const back = (id) => getComputedStyle(document.getElementById(id)).backgroundImage;
      await wait(900); const first = back("a");
      // A slider, putting the next picture up.
      document.getElementById("a").style.backgroundImage = "url('${BAD}?2')";
      await wait(900); report({ gone: gone("a"), first, second: back("a"), other: back("b") });`)
  );
  assert.equal(r.gone, false);
  assert.equal(r.first, "none");
  assert.equal(r.second, "none");
  assert.match(r.other, /fine\.invalid/);
});

// The page leaves when its title matches, so the test watches for that: the
// blocked page is asked for by name, and answers in the first one's place.
const TITLES = { customBlocks: ["title/forbidden/"] };
const LEFT = {
  pages: {
    "/pages/blocked.html": `<!doctype html><body>${FAKE_CHROME({})}<script>report("blocked")</script></body>`,
  },
};
const stays = `await wait(2000); report("still here: " + document.title);`;

test("a title given after the page opened is still read", needsChrome, async () => {
  const set = (js) => `await wait(400); ${js} ${stays}`;
  assert.equal(await runPage(page(TITLES, "", set(`document.title = "A forbidden page";`)), LEFT), "blocked", "no <title> to begin with");
  assert.equal(
    await runPage(page(TITLES, "", set(`document.title = "A forbidden page";`), "<title>Fine</title>"), LEFT),
    "blocked",
    "one that changes"
  );
  assert.equal(
    await runPage(
      page(TITLES, "", set(`const t = document.createElement("title"); t.textContent = "A forbidden page";
        document.querySelector("title").replaceWith(t);`), "<title>Fine</title>"),
      LEFT
    ),
    "blocked",
    "one that is swapped for another"
  );
  assert.equal(await runPage(page(TITLES, "", set(`document.title = "Nothing much";`)), LEFT), "still here: Nothing much");
  assert.equal(
    await runPage(page({ ...TITLES, allowlist: ["127.0.0.1"] }, "", set(`document.title = "A forbidden page";`)), LEFT),
    "still here: A forbidden page",
    "the allowlist wins"
  );
});
