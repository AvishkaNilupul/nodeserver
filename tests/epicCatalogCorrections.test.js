const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const {applyCatalogCorrection} = require('../utils/epicCatalogCorrections');
const correction = require('../utils/epicCatalogCorrections.json')[0];
const offer = () => ({offerId:correction.sourceOfferId,
  namespace:correction.sourceNamespace,title:correction.title,url:correction.url,
  startDate:new Date(correction.startDate),endDate:new Date(correction.endDate),
  upcoming:false,originalPrice:'0'});
test('a verified code-only placeholder uses the actual checkout and library namespace',()=>{
  const o=offer(), fixed=applyCatalogCorrection(o);
  assert.equal(fixed.offerId,correction.offerId);
  assert.equal(fixed.namespace,correction.namespace);
  assert.equal(fixed.originalPrice,'$39.99');
  assert.equal(o.offerId,correction.sourceOfferId);
  assert.equal(fixed.startDate,o.startDate);
  assert.equal(fixed.endDate,o.endDate);
});
test('a reused holiday ID cannot claim a different title or giveaway window',()=>{
  for(const patch of [{title:'Next mystery game'},
    {startDate:new Date('2026-12-17T16:00:00Z')},
    {endDate:new Date('2026-12-18T16:00:00Z')},
    {namespace:'another-sandbox'},{url:'https://store.epicgames.com/en-US/p/another'}]) {
    const o={...offer(),...patch};assert.equal(applyCatalogCorrection(o),o);
  }
});
test('the real offer and ordinary giveaways keep their own IDs',()=>{
  for(const patch of [{offerId:correction.offerId,namespace:correction.namespace},
    {offerId:'ordinary-offer'}]) {
    const o={...offer(),...patch};assert.equal(applyCatalogCorrection(o),o);
  }
});
function normalizer() {
  const mod={exports:{}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../utils/epicWatcher.js'),'utf8'),{
    module:mod,Date:class extends Date {static now(){return Date.parse("2026-12-12T15:00:00Z");}},Map,Set,console,setTimeout,clearTimeout,
    require:n=>n==='./epicCatalogCorrections'?{applyCatalogCorrection}:{}
  });return mod.exports.normalize;
}
function feedRow() {return {id:correction.sourceOfferId,namespace:correction.sourceNamespace,
  title:correction.title,productSlug:'skull-and-bones--deluxe-edition',
  promotions:{promotionalOffers:[{promotionalOffers:[{startDate:correction.startDate,
    endDate:correction.endDate,discountSetting:{discountPercentage:0}}]}]}};}
test('watcher normalization corrects the legacy feed before persistence and planning',()=>{
  const fixed=normalizer()(feedRow());
  assert.equal(fixed.offerId,correction.offerId);assert.equal(fixed.namespace,correction.namespace);
});
test('non-free rows and expired windows do not become claimable through a correction',()=>{
  const normalize=normalizer();let row=feedRow();
  row.promotions.promotionalOffers[0].promotionalOffers[0].discountSetting.discountPercentage=50;
  assert.equal(normalize(row),null);
  row=feedRow();row.promotions.promotionalOffers[0].promotionalOffers[0].endDate='2020-01-01T00:00:00Z';
  assert.equal(normalize(row),null);
});
