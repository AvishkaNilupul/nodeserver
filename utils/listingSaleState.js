// What a MarketplaceListing row should be CALLED on a page. Every stock sync
// takes an empty or withdrawn offer off sale and leaves status "active", with
// autoPaused as the flag and lastError as the reason, so status alone shows an
// offer nobody can buy as "active". Display only: never write this back.
function saleState(listing) {
  if (!listing) return "";
  if (listing.status !== "active" || !listing.autoPaused) return listing.status || "";
  return /account list is empty|no accounts left/i.test(listing.lastError || "") ? "sold out" : "paused";
}

module.exports = { saleState };
