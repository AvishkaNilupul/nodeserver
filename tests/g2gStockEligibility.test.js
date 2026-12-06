const test = require('node:test');
const assert = require('node:assert/strict');
const {evaluateArchiveRows, inspectArchiveUnits, cutoffAt} = require('../utils/g2gStockEligibility');
const {noClaimPoolBlockReason} = require('../utils/g2gDeliveryOwnership');
const NOW = Date.parse('2026-12-06T10:00:00Z');
const accountId = '000000000000000000000001';
const setId = '000000000000000000000002';
const listingId = '000000000000000000000003';
function fixture() {
  const listing = {_id: listingId, set: setId};
  const unit = {accountId, login: 'account'};
  const set = {_id: setId, items: [{itemKey: 'one|game', qty: 2}, {itemKey: 'two|game', qty: 1}]};
  const account = {_id: accountId, login: 'account', clientSecret: 'fixture-identity'};
  const drops = set.items.map(i => ({account: accountId, itemKey: i.itemKey, count: i.qty, name: i.itemKey, awardedAt: new Date(NOW - 1000), soldAt: new Date(NOW - 1000), soldToUsername: 'g2g', soldSetId: setId}));
  return {listing, units: [unit], set, accounts: [account], pools: [], skins: [], drops, assignments: [], cutoff: cutoffAt({}, NOW), rented: {}, isRented: () => false};
}
function result(f) {return evaluateArchiveRows(f);}
test('complete own reserved rewards are the same objects for free stock and pending retry', () => {
  const f = fixture(); assert.equal(result(f).eligible[0], f.units[0]);
  f.units[0].orderId = 'order'; f.assignments = [{_id: listingId, units: f.units}];
  assert.equal(result({...f, orderId: 'order'}).eligible[0], f.units[0]);
  assert.equal(result(f).eligible.length, 0);
});
for (const [name, mutate, reason] of [
  ['missing advertised reward', f => f.drops.pop(), /advertised rewards/],
  ['one copy of a promised two', f => f.drops[0].count = 1, /advertised rewards/],
  ['expired170day reward', f => f.drops[0].awardedAt = new Date(NOW - 171 * 86400000), /expired/],
  ['renamed expired reward', f => f.drops[0].name = 'Reward Expired', /expired/],
  ['connected exact reward', f => f.drops[0].connected = true, /connected/],
  ['connected same-game extra', f => f.drops.push({...f.drops[0], itemKey:'extra|game', connected:true}), /connected/],
  ['unreserved reward', f => f.drops[0].soldAt = null, /no longer reserved/],
  ['foreign marketplace', f => f.drops[0].soldToUsername = 'eldorado', /another owner/],
  ['another G2G set', f => f.drops[0].soldSetId = 'foreign-set', /another owner/],
  ['reseller lease', f => f.accounts[0].resellerId = 'reseller', /reseller/],
  ['manual pool sale', f => f.pools = [{username:'ACCOUNT', manualSold:true}], /manually sold/],
  ['same-game pool history', f => f.pools = [{username:'account', soldGames:['GAME']}], /already sold/],
  ['whole-account skin lease', f => f.skins = [{twitchLogin:'account'}], /skin hold/],
  ['new rental', f => f.isRented = () => true, /rental/],
  ['changed login', f => f.units[0].login = 'renamed', /identity/],
  ['other order reservation', f => f.assignments = [{_id:listingId, units:[{accountId, orderId:'other'}]}], /another order/],
  ['orphan handover stamp', f => f.assignments = [{_id:listingId, units:[{accountId, messagedAt:new Date()}]}], /another order/],
]) test('stock and disclosure both refuse ' + name, () => {
  const f = fixture(); mutate(f);
  for (const orderId of [undefined, 'order']) {
    const r = result({...f, orderId}); assert.equal(r.eligible.length,0); assert.match(r.rejected[0].reason,reason);
  }
});
test('counts actual reward copies without counting duplicate BotAccount records twice', () => {
  const f = fixture(); f.drops[0].count = 1;
  const twin = {...f.accounts[0], _id:'000000000000000000000004', login:' ACCOUNT '}; f.accounts.push(twin);
  f.drops.push({...f.drops[0], account:twin._id});
  assert.equal(result(f).eligible.length,0);
  f.drops[0].count=2; assert.equal(result(f).eligible.length,1);
  f.drops.push({...f.drops[1], account:twin._id, soldToUsername:'buyer'});
  assert.equal(result(f).eligible.length,0);
});
test('own G2G twin reservation and other-game sales do not falsely block the unit', () => {
  const f = fixture(); const twin = {...f.accounts[0], _id:'000000000000000000000004'}; f.accounts.push(twin);
  f.drops.push({...f.drops[0], account:twin._id}, {...f.drops[0], itemKey:'other|other-game', soldToUsername:'buyer'});
  assert.equal(result(f).eligible.length,1);
});
test('current configured cutoff is applied, and unknown award date keeps native eligibility', () => {
  const f = fixture(); f.drops[0].awardedAt = new Date(NOW - 100 * 86400000);
  f.cutoff = cutoffAt({dropSellableMaxAgeDays:90},NOW); assert.equal(result(f).eligible.length,0);
  f.drops[0].awardedAt=null; assert.equal(result(f).eligible.length,1);
});
test('three Brawlhalla units with ten unrelated rewards each count zero for all five advertised keys', () => {
  const f = fixture(); f.set.items = Array.from({length:5},(_,i)=>({itemKey:`required${i}|brawlhalla`,qty:1}));
  f.units = Array.from({length:3},(_,i)=>({accountId:String(i),login:'account'+i}));
  f.accounts = f.units.map(u=>({_id:u.accountId,login:u.login}));
  f.drops = f.units.flatMap(u=>Array.from({length:10},(_,i)=>({...f.drops[0], account:u.accountId, itemKey:`unrelated${i}|brawlhalla`})));
  assert.equal(result(f).eligible.length,0); assert.equal(result(f).rejected.length,3);
});
function depsFor(f) {
  const lean = rows => ({lean: async()=>rows});
  return {DropSet:{findById:()=>lean(f.set)},BotAccount:{find:()=>lean(f.accounts)},DropLog:{find:()=>lean(f.drops)},AvailableAccount:{find:()=>lean(f.pools)},MarketplaceListing:{find:()=>lean(f.assignments)},skinRows:async()=>f.skins,settings:()=>({}),renters:{rentedIndex:async()=>({}),isRented:()=>false}};
}
test('batched read path uses the same predicate and preserves refs', async()=> {
  const f=fixture(), r=await inspectArchiveUnits(f.listing,f.units,{nowMs:NOW,deps:depsFor(f)});
  assert.equal(r.eligible[0],f.units[0]);
});
for (const key of ['DropSet','BotAccount','DropLog','AvailableAccount','MarketplaceListing','skinRows','settings','renters']) test('failed '+key+' lookup stays unknown instead of zero stock',async()=>{
  const f=fixture(), deps=depsFor(f), failed=()=>{throw Error('lookup unavailable')};
  if(key==='skinRows'||key==='settings')deps[key]=failed;
  else if(key==='renters')deps.renters.rentedIndex=failed;
  else deps[key]=key==='DropSet'?{findById:failed}:{find:failed};
  await assert.rejects(inspectArchiveUnits(f.listing,f.units,{nowMs:NOW,deps}),/lookup unavailable/);
});
test('no-claim retry rejects a new manual sale/spent marker and changed claim owner',()=>{
  const own={farm:'autofarm',manualDeliveredAt:new Date()}, pending={status:'claimed',claimedNote:'unclaimed sale pending — g2g order order'};
  assert.equal(noClaimPoolBlockReason(pending,own,'order'),'');
  assert.match(noClaimPoolBlockReason({...pending,manualSold:true,status:'spent'},own,'order'),/manually sold/);
  assert.match(noClaimPoolBlockReason({...pending,manuallySold:true},own,'order'),/manually sold/);
  assert.match(noClaimPoolBlockReason({...pending,claimedNote:'unclaimed sale pending — g2g order other'},own,'order'),/ownership changed/);
  assert.match(noClaimPoolBlockReason({...pending,status:'available'},own,'order'),/ownership changed/);
  assert.equal(noClaimPoolBlockReason({status:'claimed',claimedNote:'noclaim-farm:game'},{},'order'),'');
  assert.equal(noClaimPoolBlockReason({status:'claimed',claimedNote:'spent — manual no-claim listing (g2g order order)'},own,'order'),'');
  assert.equal(noClaimPoolBlockReason({status:'spent',claimedNote:'spent — auto-farm unclaimed sale (g2g order order)'},own,'order'),'');
  assert.match(noClaimPoolBlockReason({status:'spent',claimedNote:'spent — sale to other'},own,'order'),/another handover/);
});
test('claim-at-sale available mode uses all gates and requires entirely unreserved game stock',()=>{
  const f=fixture(); f.drops=f.drops.map(d=>({...d,soldAt:null,soldToUsername:'',soldSetId:''}));
  assert.equal(result({...f,reservation:'available'}).eligible.length,1);
  assert.equal(result(f).eligible.length,0);
  f.drops.push({...f.drops[0],itemKey:'another|game',soldAt:new Date(),soldToUsername:'g2g',soldSetId:setId});
  assert.equal(result({...f,reservation:'available'}).eligible.length,0);
});
test('secondary identity queries include renamed twin tokens and normalized skin login matches',async()=>{
 const f=fixture(), twin={...f.accounts[0],_id:'000000000000000000000009',clientSecret:'new-fixture-token'};
 let reads=0,poolQuery,skinQuery; const deps=depsFor(f);
 deps.BotAccount.find=()=>({lean:async()=>++reads===1?f.accounts:[...f.accounts,twin]});
 deps.AvailableAccount.find=q=>(poolQuery=q,{lean:async()=>[]}); deps.skinRows=async q=>(skinQuery=q,[]);
 await inspectArchiveUnits(f.listing,f.units,{nowMs:NOW,deps});
 assert.ok(poolQuery.$or.find(c=>c.clientSecret)?.clientSecret.$in.includes('new-fixture-token'));
 assert.ok(skinQuery.$or.find(c=>c.twitchLogin).twitchLogin.$in.some(p=>p.test(' ACCOUNT ')));
});
test('renamed pool held through a twin token blocks the original identity',()=>{
 const f=fixture(); f.accounts.push({...f.accounts[0],_id:'twin',clientSecret:'rotated-token'});
 f.pools.push({username:'renamed-login',clientSecret:'rotated-token',manualSold:true});
 assert.equal(result(f).eligible.length,0);
});
test('advertised names and copy quantities cannot silently change with the source set',()=>{
 const f=fixture(); f.listing.requiredDrops=[{name:'one',qty:2},{name:'two',qty:1}];
 assert.equal(result(f).eligible.length,1);
 f.listing.requiredDrops.push({name:'third',qty:1}); assert.equal(result(f).eligible.length,0);
 f.listing.requiredDrops=[{name:'one',qty:3},{name:'two',qty:1}]; assert.equal(result(f).eligible.length,0);
});
test('archive preserves cross-game resale despite spent notes or cosmetic listed flags',()=>{
 const f=fixture(); f.pools=[{username:'account',status:'spent',claimedNote:'spent — sale of another game',listed:true,soldGames:['other-game']}];
 assert.equal(result(f).eligible.length,1);
 f.pools[0].soldGames.push('GAME');assert.equal(result(f).eligible.length,0);
 f.pools[0].soldGames=['other-game'];f.pools[0].manualSold=true;assert.equal(result(f).eligible.length,0);
});
test('token/TwitchID aliases count once in stock and block ambiguous pending same-order credentials',()=>{
 const f=fixture(), twin={...f.accounts[0],_id:'000000000000000000000007',login:'renamed-alias'};
 f.accounts.push(twin);f.units.push({accountId:twin._id,login:twin.login});f.drops.push(...f.drops.map(d=>({...d,account:twin._id})));
 assert.equal(result(f).eligible.length,1);
 for(const u of f.units)u.orderId='order';f.assignments=[{_id:listingId,units:f.units}];
 const pending=result({...f,orderId:'order'});assert.equal(pending.eligible.length,0);assert.match(pending.rejected[0].reason,/duplicate physical/);
});
const {assertDistinctArchiveIdentities}=require('../utils/g2gStockEligibility');
test('historical archive proof checks physical identity without current age/health/sale gates',async()=>{
 const f=fixture(); f.accounts[0].manualSold=true;f.accounts[0].lastScanStatus='suspended';
 const deps=depsFor(f);deps.DropLog.find=()=>{throw Error('must not read reward age')};deps.settings=()=>{throw Error('must not read current cutoff')};
 assert.equal(await assertDistinctArchiveIdentities({...f.listing,set:null},f.units,{deps}),true);
});
test('historical alias proofs cannot establish delivery of two physical accounts',async()=>{
 const f=fixture(),twin={...f.accounts[0],_id:'000000000000000000000008',login:'old-alias'};f.accounts.push(twin);f.units.push({accountId:twin._id,login:twin.login});
 await assert.rejects(assertDistinctArchiveIdentities(f.listing,f.units,{deps:depsFor(f)}),e=>e.__g2gProofIdentity===true&&/same physical/.test(e.message));
});
test('missing historical identity is tagged for manual evidence; transient DB errors stay untagged',async()=>{
 const f=fixture(),deps=depsFor(f);deps.BotAccount.find=()=>({lean:async()=>[]});
 await assert.rejects(assertDistinctArchiveIdentities(f.listing,f.units,{deps}),e=>e.__g2gProofIdentity===true);
 deps.BotAccount.find=()=>{throw Error('database unavailable')};
 await assert.rejects(assertDistinctArchiveIdentities(f.listing,f.units,{deps}),e=>!e.__g2gProofIdentity&&/database unavailable/.test(e.message));
});
test('identity lookup actually matches case and padded-login twins',async()=>{
 const f=fixture(),deps=depsFor(f);let n=0;
 deps.BotAccount.find=q=>{if(++n>1){const patterns=q.$or.find(p=>p.login).login.$in;assert.ok(patterns.some(p=>p.test(' ACCOUNT ')));}return {lean:async()=>f.accounts};};
 await assertDistinctArchiveIdentities(f.listing,f.units,{deps});
});
