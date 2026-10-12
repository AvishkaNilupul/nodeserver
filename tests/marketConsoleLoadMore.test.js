// How the market console page fills a tab (public/market-console.html, loadMore).
//
// Before a tab's first request the list is replaced by a "Loading…" card, on
// purpose: a failed load must not leave the previous tab's rows under the new
// tab's heading. But the card was never taken away again. The first page was
// appended BELOW it, so every tab that had rows showed "Loading…" above its
// first row for as long as it was open. And because the row count was only
// zeroed once a load succeeded, a tab switch that FAILED coming from a tab
// with rows left that card up for good: the list said "Loading…" while only
// the button said "Failed". Found 2026-10-12.
//
// The page is inline browser JS with no module boundary, so — like
// tests/publishPickerReset.test.js — this lifts the exact source of loadMore
// out of the page and runs it in Node against a stub DOM.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const html = fs.readFileSync(path.join(__dirname, "..", "public", "market-console.html"), "utf8");

function slice(startMarker, endMarker) {
  const from = html.indexOf(startMarker);
  const to = html.indexOf(endMarker, from + 1);
  assert.ok(from >= 0 && to > from, "market-console.html still contains " + JSON.stringify(startMarker));
  return html.slice(from, to);
}

const LOAD_MORE = slice("    async function loadMore(reset) {", "    function bindOrderLinks() {");

const row = (r) => '<div class="row">' + r.name + "</div>";
const RENDER = { sales: row, deliveries: row, pricing: row };
const EMPTY = { sales: "No recorded sales.", deliveries: "No delivered units.", pricing: "No live listings to price." };
const VENUE = '<div class="venue">what this marketplace has paid</div>';
const names = (...list) => list.map((name) => ({ name }));

// One open marketplace page: the list, the "Load 25 more" button, and an API
// that answers what the test hands it next (an Error = the request failed).
function openPage(tab = "sales") {
  const list = {
    innerHTML: "",
    insertAdjacentHTML(where, markup) {
      assert.equal(where, "beforeend");
      this.innerHTML += markup;
    },
  };
  const more = { textContent: "Load 25 more", style: { display: "none" } };
  const els = { rows: list, more, basisbar: { textContent: "" } };
  const state = { market: "eldorado", tab, cursor: null, hasMore: false, loading: false, count: 0 };
  const urls = [];
  let answer;
  const api = (url) => {
    urls.push(url);
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
  };
  const loadMore = new Function(
    "state", "document", "api", "RENDER", "EMPTY", "esc", "pricingHeader", "bindOrderLinks",
    LOAD_MORE + "\nreturn loadMore;",
  )(state, { getElementById: (id) => els[id] }, api, RENDER, EMPTY, (s) => String(s), () => VENUE, () => {});
  return {
    list,
    more,
    state,
    urls,
    // What a click on a tab does before it calls loadMore(true).
    switchTo(next) {
      state.tab = next;
      state.cursor = null;
    },
    answers(items, extra = {}) {
      answer = { items, hasMore: false, nextCursor: null, basis: "", ...extra };
    },
    fails(message) {
      answer = new Error(message);
    },
    loadMore,
  };
}

test("the Loading… card is there while the first page is on its way, and gone once it is in", async () => {
  const p = openPage();
  p.answers(names("first", "second"));
  const loading = p.loadMore(true);
  assert.match(p.list.innerHTML, /Loading…/, "shown before the request answers");
  await loading;
  assert.equal(p.list.innerHTML, row({ name: "first" }) + row({ name: "second" }), "the rows, and nothing above them");
  assert.equal(p.state.count, 2);
});

test("the next page goes under the first", async () => {
  const p = openPage();
  p.answers(names("first"), { hasMore: true, nextCursor: "c1" });
  await p.loadMore(true);
  assert.equal(p.more.style.display, "block");
  p.answers(names("second"));
  await p.loadMore(false);
  assert.equal(p.list.innerHTML, row({ name: "first" }) + row({ name: "second" }));
  assert.match(p.urls[1], /cursor=c1/);
  assert.equal(p.more.style.display, "none");
  assert.equal(p.state.count, 2);
});

test("a tab with nothing to show says so, and only that", async () => {
  const p = openPage();
  p.answers([]);
  await p.loadMore(true);
  assert.equal(p.list.innerHTML, '<div class="empty">' + EMPTY.sales + "</div>");
});

test("the Pricing tab leads with its venue summary — never with a Loading… card", async () => {
  const p = openPage("pricing");
  p.answers(names("listing"));
  await p.loadMore(true);
  assert.equal(p.list.innerHTML, VENUE + row({ name: "listing" }));

  // An empty Pricing tab keeps the summary and appends the note.
  const q = openPage("pricing");
  q.answers([]);
  await q.loadMore(true);
  assert.equal(q.list.innerHTML, VENUE + '<div class="empty">' + EMPTY.pricing + "</div>");
});

test("switching tabs replaces the old tab's rows with the new one's", async () => {
  const p = openPage();
  p.answers(names("a sale", "another sale"));
  await p.loadMore(true);
  p.switchTo("deliveries");
  p.answers(names("a delivery"));
  const loading = p.loadMore(true);
  assert.doesNotMatch(p.list.innerHTML, /a sale/, "cleared BEFORE the request, not after it");
  await loading;
  assert.equal(p.list.innerHTML, row({ name: "a delivery" }));
  assert.equal(p.state.count, 1);
});

test("a tab switch that fails says so IN THE LIST, even coming from a tab that had rows", async () => {
  const p = openPage();
  p.answers(names("a sale", "another sale"));
  await p.loadMore(true);
  p.switchTo("deliveries");
  p.fails("HTTP 500");
  await p.loadMore(true);
  assert.match(p.list.innerHTML, /Could not load this tab: HTTP 500/);
  assert.match(p.list.innerHTML, /failure to READ/);
  assert.doesNotMatch(p.list.innerHTML, /Loading…/, "not still loading: it failed");
  assert.doesNotMatch(p.list.innerHTML, /a sale/, "and not the previous tab's rows");
  assert.match(p.more.textContent, /^Failed: HTTP 500/);
  assert.equal(p.more.style.display, "block", "the retry button is offered");

  // The retry button asks for the page again without clearing first; when it
  // comes, the error is not left standing above the rows.
  p.answers(names("a delivery"));
  await p.loadMore(false);
  assert.equal(p.list.innerHTML, row({ name: "a delivery" }));
});

test("a failed 'load more' keeps the rows already on the screen", async () => {
  const p = openPage();
  p.answers(names("first", "second"), { hasMore: true, nextCursor: "c1" });
  await p.loadMore(true);
  p.fails("HTTP 502");
  await p.loadMore(false);
  assert.equal(p.list.innerHTML, row({ name: "first" }) + row({ name: "second" }), "what was read stays");
  assert.match(p.more.textContent, /^Failed: HTTP 502/);
  assert.equal(p.state.count, 2);
  assert.equal(p.state.loading, false, "and the page can try again");
});
