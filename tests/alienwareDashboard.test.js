const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
process.env.CRED_SECRET = 'alienware-dashboard-unit-test-fixture';
const core = require('../utils/alienwareDashboard');
const box = require('../utils/secretBox');
const { createRouter } = require('../routes/alienwareRoutes');
const settings = require('../utils/settings');

function payload(account='OwnerOne') {
  return {version:1,account,phoneReportedAt:new Date().toISOString(),profile:{email:'owner@example.test',twitchLogin:'owner_twitch'},
    snapshot:{account,status:'daily_rewards_recorded',redeemableArp:144,lifetimeArp:163,checkedAt:new Date().toISOString()},
    keys:[{giveawayId:123,title:'Fixture Playtest',code:'FAKE-TEST-KEY',assignedAt:'2026-12-21T00:00:00Z'}]};
}
function fakeModel() {
  const rows=new Map();
  const query = result => ({select(){return this;},async lean(){return structuredClone(result());}});
  return {rows,
    find:()=>query(()=>[...rows.values()]),
    findOne:filter=>query(()=>rows.get(filter.account)||null),
    findOneAndUpdate:(filter,update,options)=>query(()=>{
      const old=rows.get(filter.account);
      if (!old&&!options.upsert)return null;
      if (old&&filter.phoneReportedAt&&+new Date(filter.phoneReportedAt)!==+new Date(old.phoneReportedAt))return null;
      const row={...old,...update.$set};rows.set(filter.account,row);return row;
    }),
    async updateOne(filter,update){const old=rows.get(filter.account);if(!old)return{matchedCount:0};Object.assign(old,update.$set);if(update.$addToSet)old.withheldHashes=[update.$addToSet.withheldHashes];return{matchedCount:1};}
  };
}

test('strict payload rejects wrong accounts and excludes nested credential fields',()=>{
  assert.throws(()=>core.validatePayload(payload('Other'),['OwnerOne']));
  assert.throws(()=>core.validatePayload({...payload(),cookie:'private'},['OwnerOne']));
  const value=payload();value.snapshot.twitchPlayback={status:'credit_verified',token:'private',before:{cookie:'private'}};
  const checked=core.validatePayload(value,['OwnerOne']);
  assert.equal(JSON.stringify(checked.snapshot).includes('private'),false);
  assert.throws(()=>core.validatePayload({...payload(),phoneReportedAt:'2000-01-01'},['OwnerOne']));
});
test('stored codes and email are encrypted; public listings never include codes or hashes',()=>{
  const value=core.mergeAccount(null,core.validatePayload(payload(),['OwnerOne']));
  assert.equal(box.isEncrypted(value.keys[0].codeEncrypted),true);
  assert.equal(box.decrypt(value.keys[0].codeEncrypted),'FAKE-TEST-KEY');
  assert.equal(box.decrypt(value.emailEncrypted),'owner@example.test');
  const view=core.publicAccount(value);
  assert.equal(view.keys[0].codeEncrypted,undefined);
  assert.equal(view.keys[0].codeHash,undefined);
  assert.equal(JSON.stringify(view).includes('FAKE-TEST-KEY'),false);
  const again=core.mergeAccount(value,core.validatePayload(payload(),['OwnerOne']));
  assert.equal(again.keys[0].codeEncrypted,value.keys[0].codeEncrypted);
});
test('missing keys are preserved and stale snapshots cannot replace current data',()=>{
  const input=core.validatePayload(payload(),['OwnerOne']);const first=core.mergeAccount(null,input);
  const next={...input,keys:[],phoneReportedAt:new Date(+input.phoneReportedAt+1000)};
  assert.equal(core.mergeAccount(first,next).keys.length,1);
  assert.throws(()=>core.mergeAccount(first,{...input,phoneReportedAt:new Date(+input.phoneReportedAt-1000)}));
});
test('HTTP routes enforce publisher scope, superadmin, 2FA and same-origin reveal',async()=>{
  const old=settings.getRequire2fa;settings.getRequire2fa=()=>true;
  const Model=fakeModel(),secret='fixture-publisher-secret-'.repeat(3);
  const app=express();app.use(express.json());
  app.use((req,res,next)=>{if(req.get('x-fixture-role'))req.session={admin:{id:'test',role:req.get('x-fixture-role'),tfa:req.get('x-fixture-2fa')==='yes'}};next();});
  const service={exclusive:fn=>fn(), modules:{config:{get:async()=>({sources:{},expiryLeadHours:36})}}};
  const empty={find:()=>({select:()=>({lean:async()=>[]})})};
  const models={CodeStock:empty,CodeProduct:empty};
  app.use(createRouter({Model,service,models,getConfig:()=>({secret,accounts:['OwnerOne']}),limiter:(_q,_r,n)=>n()}));
  const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  const request=(path,options={})=>fetch(base+path,options);
  const admin={'x-fixture-role':'superadmin','x-fixture-2fa':'yes','content-type':'application/json'};
  try {
    assert.equal((await request('/api/alienware/accounts')).status,401);
    assert.equal((await request('/api/alienware/accounts',{headers:{...admin,'x-fixture-role':'seller'}})).status,403);
    assert.equal((await request('/api/alienware/accounts',{headers:{...admin,'x-fixture-2fa':'no'}})).status,403);
    assert.equal((await request('/api/alienware/phone-sync',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload())})).status,401);
    const sync=await request('/api/alienware/phone-sync',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+secret},body:JSON.stringify(payload())});
    assert.equal(sync.status,200);assert.equal((await sync.json()).storedKeys,1);
    assert.equal((await request('/api/alienware/accounts',{headers:{authorization:'Bearer '+secret}})).status,401);
    for (const path of ['/api/alienware/review/123', '/api/alienware/auto-list']) {
      assert.equal((await request(path,{method:'POST',headers:admin,body:'{}'})).status,403);
      assert.equal((await request(path,{method:'POST',headers:{...admin,origin:base,'x-fixture-role':'seller'},body:'{}'})).status,403);
      assert.equal((await request(path,{method:'POST',headers:{...admin,origin:base},body:'{}'})).status,400);
    }
    assert.equal((await request('/api/alienware/covers/2176917')).status,401);
    assert.equal((await request('/api/alienware/covers/unknown',{headers:admin})).status,404);
    const listed=await (await request('/api/alienware/accounts',{headers:admin})).json();
    assert.equal(listed.accounts[0].keys.length,1);assert.equal(JSON.stringify(listed).includes('FAKE-TEST-KEY'),false);
    const route='/api/alienware/accounts/OwnerOne/keys/123/reveal';
    assert.equal((await request(route,{method:'POST',headers:admin,body:'{}'})).status,403);
    const revealed=await request(route,{method:'POST',headers:{...admin,origin:base},body:'{}'});
    assert.equal(revealed.headers.get('cache-control'),'no-store');assert.equal((await revealed.json()).code,'FAKE-TEST-KEY');
    assert.equal((await request('/api/alienware/accounts/Other/keys/123/reveal',{method:'POST',headers:{...admin,origin:base},body:'{}'})).status,404);
    const html=await request('/alienware-accounts',{headers:admin});assert.equal(html.status,200);assert.equal((await html.text()).includes('Saved codes'),true);
  } finally { settings.getRequire2fa=old;server.closeAllConnections();await new Promise(resolve=>server.close(resolve)); }
});

test('Steam dashboard status keeps bounded evidence and drops credentials',()=>{
 const body={version:1,account:'Owner',phoneReportedAt:new Date().toISOString(),profile:{},keys:[],snapshot:{account:'Owner',steamAutomation:{status:'checked',checkedAt:new Date().toISOString(),steamID:'76561198000000000',phase:'playing',verifiedArp:15,playingApps:[730],refreshToken:'must-drop',items:[{path:'/steam/quests/fixture',title:'CS2',status:'playing',appId:730,requiredMinutes:60,playedMinutes:0,verifiedArp:0,rewardArp:15,password:'must-drop'}]}}};
 const out=core.validatePayload(body,['Owner']);
 assert.equal(out.snapshot.steamAutomation.verifiedArp,15);assert.equal(out.snapshot.steamAutomation.items[0].appId,730);
 assert(!JSON.stringify(out).includes('must-drop'));
 body.snapshot.steamAutomation.items[0].path='/logout';
 assert.throws(()=>core.validatePayload(body,['Owner']),/Steam task/);
});
