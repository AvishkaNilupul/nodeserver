const test=require('node:test'),assert=require('node:assert/strict'),fs=require('fs'),path=require('path'),os=require('os'),http=require('http');
const {browserConnectionOptions,verifyDirectBrowser}=require('../tools/instagram-signup/network.cjs');
const {createApp}=require('../tools/instagram-signup/local-app.cjs');
test('direct signup forces Chrome no-proxy mode and rejects any proxy configuration',()=>{
  const options=browserConnectionOptions('direct',null);assert.equal(options.proxy,undefined);assert.deepEqual(options.args,['--no-proxy-server']);
  assert.throws(()=>browserConnectionOptions('direct',{host:'proxy'}));assert.throws(()=>browserConnectionOptions('proxy',null));
  assert.equal(browserConnectionOptions('proxy',{scheme:'http',host:'proxy',port:8080,username:'u',password:'p'}).proxy.server,'http://proxy:8080');
});
test('browser direct-exit proof must match the independently verified normal IP/country',async()=>{
  const identity={creationLocation:{ip:'203.0.113.7',country:'JP'}};let navigations=0;
  const page={goto:async url=>{assert.equal(url,'https://ipwho.is/');navigations++;return{json:async()=>({success:true,ip:'203.0.113.7',country_code:'JP'})};}};
  assert.equal((await verifyDirectBrowser(page,identity)).directConnectionVerified,true);assert.equal(navigations,1);
  await assert.rejects(verifyDirectBrowser(page,{creationLocation:{ip:'203.0.113.8',country:'JP'}}));
});
async function harness(t,{mode='direct',directFails=false}={}){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ig-direct-'));let proxyCalls=0,directCalls=0,reservations=0,seen;
  const app=createApp({dataDir:dir,apiSessionRoot:path.join(dir,'api'),prepare:async()=>{proxyCalls++;return{scheme:'http',host:'fixture',port:8080,location:{ip:'203.0.113.2',country:'SG'}};},
    prepareDirect:async()=>{directCalls++;if(directFails)throw Error('direct unavailable');return{location:{ip:'203.0.113.7',country:'JP'}};},
    mail:{status:async()=>({authority:'cloud'}),reserve:async()=>{reservations++;return 'test@example.test';}},
    signer:async args=>{seen=args;await args.callbacks.onStage('needs-action');return{finalStage:'needs-action'};}});
  const server=app.app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));t.after(()=>{server.close();fs.rmSync(dir,{recursive:true,force:true});});
  const request=(route,body)=>new Promise((resolve,reject)=>{const req=http.request({host:'127.0.0.1',port:server.address().port,path:route,method:'POST',headers:{Host:'127.0.0.1:4114','X-Local-Token':app.token,'Content-Type':'application/json'}},res=>{let text='';res.on('data',x=>text+=x);res.on('end',()=>resolve({status:res.statusCode,data:JSON.parse(text)}));});req.on('error',reject);req.end(JSON.stringify(body));});
  await request('/api/settings',{password:'fixture-password',birthDate:'2001-04-05',fullName:'Fixture Person',usernamePrefix:'fixture',country:'SG',signerMode:'puppeteer'});
  const result=await request('/api/signer/start',{network:mode});return{app,result,get counts(){return{proxyCalls,directCalls,reservations};},get seen(){return seen;}};
}
test('explicit direct request never prepares a proxy and preserves global settings',async t=>{
  const h=await harness(t);assert.equal(h.result.status,200);assert.deepEqual(h.counts,{proxyCalls:0,directCalls:1,reservations:1});
  assert.equal(h.seen.proxy,null);assert.equal(h.seen.country,'JP');assert.equal(h.seen.identity.requestedCountry,'JP');
  assert.equal(h.seen.identity.configuredCountry,'SG');assert.equal(h.app.vault.data.settings.country,'SG');
  assert.equal(h.seen.identity.creationLocation.source,'direct-local-network');
});
test('proxy mode keeps its normal routing and never prepares direct networking',async t=>{
  const h=await harness(t,{mode:'proxy'});assert.equal(h.result.status,200);assert.deepEqual(h.counts,{proxyCalls:1,directCalls:0,reservations:1});
  assert.equal(h.seen.country,'SG');assert.equal(h.seen.proxy.host,'fixture');
});
test('failed direct verification stops before mailbox allocation without falling back',async t=>{
  const h=await harness(t,{directFails:true});assert.equal(h.result.status,503);assert.deepEqual(h.counts,{proxyCalls:0,directCalls:1,reservations:0});assert.equal(h.app.vault.data.sessions.length,0);
});
