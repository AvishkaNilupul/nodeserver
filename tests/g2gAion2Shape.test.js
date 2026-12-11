const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { PROFILE: p, resolveShape, selectRelation } = require('../utils/g2gAion2Shape');
const relation = {service_id:p.serviceId, brand_id:p.brandId, region_id:p.regionId, relation_id:p.relationId};
function fixture() { return {
  relations: [{...relation,region_id:'KOREA',relation_id:'wrong'},relation],
  collections: [
    {collectionId:'server',label:'Server',required:true,values:[{value:p.server,datasetId:'asia-siel'}]},
    {collectionId:'type',label:'Item Type',required:true,values:[{value:'Others',datasetId:'others'}]},
  ],
  settings: {delivery:[{id:'auction',label:'Auction House'},{id:'trade',label:'Face to face trade'}]},
}; }
test('selects verified Global Asia product even when Korea is first',()=>{
 const shape=resolveShape(fixture());
 assert.equal(shape.relationId,p.relationId);
 assert.deepEqual(shape.attributes,[{collection_id:'server',dataset_id:'asia-siel'},{collection_id:'type',dataset_id:'others'}]);
 assert.deepEqual(shape.deliveryMethodIds,['trade']);
});
test('refuses missing or duplicate verified product without falling back',()=>{
 assert.throws(()=>selectRelation([{...relation,region_id:'KOREA'}]),/unavailable/);
 assert.throws(()=>selectRelation([relation,relation]),/ambiguous/);
});
test('refuses unavailable or ambiguous exact server',()=>{
 const f=fixture();f.collections[0].values=[{value:'Siel [Korea]',datasetId:'kr'}];assert.throws(()=>resolveShape(f),/Server/);
 f.collections[0].values=[{value:p.server,datasetId:'a'},{value:p.server,datasetId:'b'}];assert.throws(()=>resolveShape(f),/ambiguous/);
});
test('refuses new required fields and unavailable delivery method',()=>{
 const f=fixture();f.collections.push({collectionId:'new',label:'New',required:true,values:[]});assert.throws(()=>resolveShape(f),/new required/);
 const g=fixture();g.settings.delivery=[{id:'auction',label:'Auction House'}];assert.throws(()=>resolveShape(g),/delivery method/);
});
test('maps AION 2 without enabling excluded games',()=>{
 const sandbox={module:{exports:{}},require:()=>({G2G_ITEMS_SERVICE:p.serviceId})};
 vm.runInNewContext(fs.readFileSync(require.resolve('../utils/g2gGames'),'utf8'),sandbox);
 const g=sandbox.module.exports;assert.equal(g.brandForGame('AION 2').brandId,p.brandId);
 assert.equal(g.brandForGame('Rainbow Six Siege').brandId,'lgc_game_30876');
 for(const name of ['STALZONE','Rise Online World','NBA 2K27','Poco Loco'])assert.equal(g.brandForGame(name),null);
});
test('connector uses pinned regional product and explicit first-offer method',async()=>{
 const src=fs.readFileSync(require.resolve('../utils/marketplaces'),'utf8');
 const start=src.indexOf('async function g2gResolveOfferShape(');
 const end=src.indexOf('// Create a Game Items offer.',start);
 let ownCalls=0;const f=fixture();const ctx={require:()=>require('../utils/g2gAion2Shape'),G2G_ITEMS_SERVICE:p.serviceId,
  g2gRequest:async()=>({results:f.relations}),g2gCollections:async id=>{assert.equal(id,p.relationId);return f.collections},
  g2gProductSettings:async()=>f.settings,g2gAttributesFromOwnOffers:async()=>{ownCalls++;throw Error('must not learn another region')},};
 vm.createContext(ctx);vm.runInContext(src.slice(start,end),ctx);
 const result=await ctx.g2gResolveOfferShape({serviceId:p.serviceId,brandId:p.brandId});
 assert.equal(result.relationId,p.relationId);assert.equal(result.deliveryMethodIds[0],'trade');assert.equal(ownCalls,0);
});

test('publisher carries the resolved delivery method into first-offer fields',async()=>{
 const src=fs.readFileSync(require.resolve('../utils/marketplaces'),'utf8');
 const start=src.indexOf('async function g2gPublish('),end=src.indexOf('  // PUBLISHING IS TWO CALLS',start);
 const ctx={G2G_ITEMS_SERVICE:p.serviceId,G2G_MIN_PRICE:1,
  g2gResolveOfferShape:async()=>({relationId:p.relationId,attributes:[{collection_id:'server',dataset_id:'asia'}],collectionTree:[],deliveryMethodIds:['trade']}),
  g2gProductSettings:async()=>{throw Error('must not choose first default delivery method')},};
 vm.createContext(ctx);vm.runInContext(src.slice(start,end)+'return {relation, attrs, dmIds};}',ctx);
 const shape=await ctx.g2gPublish({brandId:p.brandId,title:'Aion',priceUsd:1.49,qty:10});
 assert.equal(shape.relation,p.relationId);assert.equal(shape.dmIds[0],'trade');
});
