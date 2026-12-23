// Daevasgiving uses NC's aion2global account-link service. The official
// Drops FAQ excludes Korea/Taiwan. Pin the verified Global Asia shelf; never
// take the first of G2G's six regional products. Evidence: Sol 2026-12-11.
const PROFILE = Object.freeze({
  serviceId: "0765978e-3fdf-48b4-bed3-184823aa439e",
  brandId: "lgc_game_37781",
  regionId: "7d971a93-e541-4055-8fcd-eb942b65701a",
  relationId: "8f0bfea1-99eb-424a-a1a7-88ea9c17be37",
  server: "Siel - Elyos [Asia]",
  serverCollectionId: "lgc_37781_dropdown_13",
  serverDatasetId: "lgc_37781_dropdown_13_64656",
  itemTypeCollectionId: "9d076cba",
  itemTypeDatasetId: "577f3561",
  deliveryMethodId: "8d811418-7fe9-40d7-922e-d26ca2dee7f8",
});

// Return field names only: never include response bodies or credential values
// in errors. Missing fields fail closed just like a conflicting value.
function offerMismatches(offer, { sellerId, title, price, quantity, currency, offerId }) {
  const o = offer || {};
  const mismatches = [];
  for (const [field, expected] of [
    ["service_id", PROFILE.serviceId], ["brand_id", PROFILE.brandId],
    ["region_id", PROFILE.regionId], ["relation_id", PROFILE.relationId],
    ["seller_id", sellerId], ["title", title], ["status", "live"],
    ["delivery_speed", "manual"],
  ]) if (o[field] !== expected) mismatches.push(field);
  if (offerId && o.offer_id !== offerId) mismatches.push("offer_id");
  if (!Number.isFinite(Number(o.unit_price)) || Number(o.unit_price) !== price)
    mismatches.push("unit_price");
  if (o.actual_qty == null || !Number.isFinite(Number(o.actual_qty)) || Number(o.actual_qty) !== quantity)
    mismatches.push("actual_qty");
  // available_qty can shrink while checkout holds stock; actual_qty is the
  // stored advertised quantity, and is the field the stock sync writes.
  if ((o.offer_currency || o.currency) !== currency) mismatches.push("currency");
  const attributes = Array.isArray(o.offer_attributes) ? o.offer_attributes : [];
  for (const [collectionId, datasetId, label] of [
    [PROFILE.serverCollectionId, PROFILE.serverDatasetId, "Server"],
    [PROFILE.itemTypeCollectionId, PROFILE.itemTypeDatasetId, "Item Type"],
  ]) {
    const matches = attributes.filter(a => a && a.collection_id === collectionId);
    if (matches.length !== 1 || matches[0].dataset_id !== datasetId ||
        (matches[0].dataset_ids && matches[0].dataset_ids.length) || matches[0].is_all_datasets)
      mismatches.push(label);
  }
  if (!Array.isArray(o.delivery_method_ids) || o.delivery_method_ids.length !== 1 ||
      o.delivery_method_ids[0] !== PROFILE.deliveryMethodId)
    mismatches.push("delivery_method_ids");
  return mismatches;
}
function selectRelation(relations) {
  const matches = (relations || []).filter(r => r.service_id === PROFILE.serviceId &&
    r.brand_id === PROFILE.brandId && r.region_id === PROFILE.regionId &&
    r.relation_id === PROFILE.relationId);
  if (matches.length !== 1) throw new Error("G2G AION 2: verified Global Asia product unavailable or ambiguous");
  return matches[0].relation_id;
}
function resolveShape({ relations, collections, settings }) {
  const relationId = selectRelation(relations);
  const attributes = [];
  for (const [label, value] of [["Server", PROFILE.server], ["Item Type", "Others"]]) {
    const cols = collections.filter(c => c.label === label);
    if (cols.length !== 1) throw new Error("G2G AION 2: ambiguous or missing " + label);
    const choices = cols[0].values.filter(v => v.value === value);
    if (choices.length !== 1) throw new Error("G2G AION 2: verified " + label + " unavailable or ambiguous");
    attributes.push({ collection_id: cols[0].collectionId, dataset_id: choices[0].datasetId });
  }
  const answered = new Set(attributes.map(a => a.collection_id));
  if (collections.some(c => c.required && !answered.has(c.collectionId)))
    throw new Error("G2G AION 2: new required field needs review");
  const methods = settings.delivery.filter(d => d.label === "Face to face trade");
  if (methods.length !== 1 || !methods[0].id)
    throw new Error("G2G AION 2: verified delivery method unavailable or ambiguous");
  return { relationId, attributes, collectionTree: [], deliveryMethodIds: [methods[0].id] };
}
module.exports = { PROFILE, selectRelation, resolveShape, offerMismatches };
