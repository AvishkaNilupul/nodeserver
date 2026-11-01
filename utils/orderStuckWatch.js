// How long has a PAID order been failing to ship?
//
// The fulfillers page the owner at once for the failures they recognise (out of
// stock, no listing row, a kill switch). Every other failure — a thrown send, a
// chat that will not take the message, stock that ran out under another market's
// sale — only reached the process log, once a minute, while the buyer waited and
// the delivery guarantee ran down. Some of those clear by themselves within a
// few ticks (a chat that is not ready yet, a marketplace hiccup), so paging on
// the first one would be noise; this remembers when each order first failed and
// says when it has been failing long enough to need a human.
//
// In memory only: a restart starts the clock again, which costs at most one
// more wait before the page. Orders that leave the pending list are forgotten.

function createStuckWatch({ afterMs, now = () => Date.now() } = {}) {
  if (!(Number(afterMs) > 0)) throw new TypeError("createStuckWatch needs afterMs > 0");
  const since = new Map(); // orderId -> first failure time

  return {
    // A failed attempt for this order. -> { due, minutes }: `due` once it has
    // been failing for afterMs or longer.
    failed(orderId) {
      const id = String(orderId || "");
      if (!id) return { due: false, minutes: 0 };
      const t = now();
      if (!since.has(id)) since.set(id, t);
      const ms = t - since.get(id);
      return { due: ms >= afterMs, minutes: Math.floor(ms / 60000) };
    },
    // The order shipped (or no longer needs anything from us).
    cleared(orderId) {
      since.delete(String(orderId || ""));
    },
    // Forget orders that are no longer pending, so the map cannot grow.
    keepOnly(orderIds) {
      const keep = new Set([...(orderIds || [])].map((x) => String(x || "")));
      for (const id of [...since.keys()]) if (!keep.has(id)) since.delete(id);
    },
    size: () => since.size,
  };
}

module.exports = { createStuckWatch };
