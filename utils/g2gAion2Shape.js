// Daevasgiving uses NC's aion2global account-link service. The official
// Drops FAQ excludes Korea/Taiwan. Pin the verified Global Asia shelf; never
// take the first of G2G's six regional products. Evidence: Sol 2026-12-11.
const PROFILE = Object.freeze({
  serviceId: "0765978e-3fdf-48b4-bed3-184823aa439e",
  brandId: "lgc_game_37781",
  regionId: "7d971a93-e541-4055-8fcd-eb942b65701a",
  relationId: "8f0bfea1-99eb-424a-a1a7-88ea9c17be37",
  server: "Siel - Elyos [Asia]",
});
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
module.exports = { PROFILE, selectRelation, resolveShape };
