"use strict";
// PlayerAuctions refuses two offer writes close together ("Operated too
// frequent, please try again later"); about 25 s apart is reliably accepted.
// Background work (stock sync, renewals) takes a slot here before each write.
// Delivery never waits for one.
const GAP_MS = 28 * 1000;
let last = 0;

async function backgroundSlot(sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now) {
  for (let wait = last + GAP_MS - now(); wait > 0; wait = last + GAP_MS - now()) await sleep(wait);
  last = now();
}

module.exports = { GAP_MS, backgroundSlot };
