// The legacy giveaway feed can advertise a code-only placeholder. Corrections
// come from the official product checkout and a verified live library record.
// Match the complete announcement, including its window: a reused holiday
// placeholder must never map a later giveaway to an earlier game's checkout.
const corrections = require("./epicCatalogCorrections.json");
function applyCatalogCorrection(offer, entries = corrections) {
  const entry = entries.find(c => c.sourceOfferId === offer.offerId &&
    c.sourceNamespace === offer.namespace && c.title === offer.title &&
    c.url === offer.url && Date.parse(c.startDate) === +offer.startDate &&
    Date.parse(c.endDate) === +offer.endDate);
  if (!entry) return offer;
  return {...offer, offerId: entry.offerId, namespace: entry.namespace,
    originalPrice: entry.originalPrice};
}
module.exports = {applyCatalogCorrection};
