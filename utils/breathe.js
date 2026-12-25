"use strict";
// Keeps long background work from holding the event loop.
//
// The server answers every request on one thread. A job that parses 20,000 rows
// or walks a big list in one go makes every page, order and worker wait for it
// (measured 2026-12-25: 0.5 to 13 s). Nothing here changes a result, only when
// the event loop gets its turn.

const ROWS = 500;

// One turn for everything else that is waiting.
const breathe = () => new Promise((resolve) => setImmediate(resolve));

// The same query, its answer read `size` rows per round trip. The driver
// otherwise takes up to 16 MB at once and parses it in one block. Anything that
// is not a query (a test's plain list) passes through.
const paced = (query, size = ROWS) => (query && typeof query.batchSize === "function" ? query.batchSize(size) : query);

// list.map(fn), with a turn for the others after every `size` items.
async function mapPaced(list, fn, size = ROWS) {
  const out = [];
  for (let i = 0; i < list.length; i++) {
    if (i && i % size === 0) await breathe();
    out.push(fn(list[i], i));
  }
  return out;
}

// Runs a generator that yields between its steps straight through, for callers
// that want the answer now. A server job drives the same steps with breathe().
function finish(steps) {
  let r = steps.next();
  while (!r.done) r = steps.next();
  return r.value;
}

module.exports = { breathe, paced, mapPaced, finish, ROWS };
