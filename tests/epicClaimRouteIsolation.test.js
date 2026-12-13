const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),vm=require('node:vm');
const {createRoutePool}=require('../utils/epicClaimRoutes');
const {createClaimBatch}=require('../utils/epicClaimBatch');
function fixture(t){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'epic-route-isolation-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));let clock=Date.parse('2026-12-13T06:00:00Z');
 const pool=createRoutePool({directory:dir,enabled:true,namespace:'fixture',now:()=>clock}),owned=new Set(),calls=[],answers=new Map();class Clock extends Date{static now(){return clock;}}
 const module={exports:{}},env={EPIC_CLAIM_WORKER_URL:'http://worker',EPIC_CLAIM_WORKER_TOKEN:'fixture',EPIC_CHECKOUT_GAP_MIN:'1'};let supports=true;
 vm.runInNewContext(fs.readFileSync(require.resolve('../utils/epicAutoClaim'),'utf8'),{module,exports:module.exports,process:{env},Date:Clock,Set,Buffer,require:name=>{
 if(name==='axios')return {get:async()=>({status:200,data:{ready:true,supportsProxyRoutes:supports}}),post:async(_url,b)=>{calls.push(b);const a=answers.get(b.accountKey)||{status:'submitted'};if(a.status==='submitted')owned.add(b.accountKey);return {status:200,data:{proxyRoute:b.proxyRoute,...a}};}};
 if(name==='./epicClaimRoutes')return pool;
 if(name==='./epicClaimBackoff')return {until:()=>clock+99999999,describe:()=>({source:'legacy'}),block(){throw Error('Legacy cooldown must not change')}};
 if(name==='./epicClaimMetrics')return {record(){}};
 if(name==='./epicCheckoutPacing')return {checkoutGapMs:()=>60000};
 if(name==='./epicOfferWindow')return {offerState:()=> 'live'};
 if(name==='./epicRegion')return {REFUSED:'region_unavailable',regionBlock:()=>null};
 if(name==='./epicClient')return {exchangeCode:async()=> 'fixture',getLibraryRecords:async token=>owned.has(token)?[{namespace:'game'}]:[]};
 if(name==='./epicClaimResult')return {verifyClaimResult:(r,n,read)=>require('../utils/epicClaimResult').verifyClaimResult(r,n,read,{sleep:async()=>{}})};
 if(name==='./epicAccountToken')return {accountAccessToken:async()=> 'fixture'};
 if(name==='./settings')return {getEpicAutoClaim:()=>({enabled:false,dailyCap:100,perAccountCooldownH:0})};
 if(name==='./captchaSolver')return {detectProvider:()=>''};if(name==='./secretBox')return {decrypt:v=>v};throw Error(name);
 }});
 return {dir,pool,calls,answers,api:module.exports,setSupports:v=>{supports=v;},advance:n=>{clock+=n;},run:key=>module.exports.attemptAutoClaim({accountId:key,displayName:'Assigned',autoClaimLog:[],save:async()=>{}},{namespace:'game',offerId:'offer'},key,{manual:true})};
}
test('one account route can cool down while another verifies ownership; retry stays on the original route',async t=>{
 const f=fixture(t),a='a'.repeat(32),b='b'.repeat(32);f.answers.set(a,{status:'rate_limited',retryAfterSeconds:0});
 const first=await f.run(a);assert.equal(first.routeLimited,true);assert.equal(first.status,'rate_limited');
 f.advance(61000);assert.equal((await f.run(b)).status,'claimed');assert.equal(f.calls.length,2);assert.notEqual(f.calls[0].proxyRoute,f.calls[1].proxyRoute);
 assert.equal((await f.run(a)).status,'rate_limited');assert.equal(f.calls.length,2);assert.equal(f.api.getStatus().rateLimitedUntil,null);
 const afterRestart=createRoutePool({directory:f.dir,namespace:'fixture',enabled:true});assert.equal(afterRestart.forAccount(a).id,f.calls[0].proxyRoute);assert.ok(afterRestart.forAccount(a).backoff.until());
});
test('an unproven worker route pauses the queue and unsupported route workers fail readiness',async t=>{
 const f=fixture(t),a='a'.repeat(32);f.answers.set(a,{status:'rate_limited',proxyRoute:'wrong'});const r=await f.run(a);assert.equal(r.pause,true);assert.equal(r.status,'error');
 f.setSupports(false);assert.equal((await f.api.workerReady()).ready,false);
});
test('queue defers blocked routes, completes other accounts, then exposes the earliest remaining deadline',async()=>{
 let run;const deadline=new Date(Date.now()+60000).toISOString();const batch=createClaimBatch({plan:async()=>[{accountId:'a'},{accountId:'b'}],execute:async j=>j.accountId==='a'?{status:'rate_limited',routeLimited:true,retryAt:deadline}:{status:'claimed'},schedule:fn=>{run=fn}});
 await batch.start();await run();const s=batch.status();assert.equal(s.state,'paused');assert.equal(s.completed,1);assert.equal(s.retryAt,deadline);assert.equal(s.jobs[0].state,'waiting_route');assert.equal(s.jobs[1].state,'claimed');assert.match(s.reason,/HTTP 429/);
});
test('a security pause and an explicit route-storage pause stop before another account',async()=>{
 for(const result of [{status:'needs_captcha',error:'Complete the security check'},{status:'rate_limited',routeLimited:true,pause:true,error:'Route storage needs inspection'}]){
 let run,calls=0;const batch=createClaimBatch({plan:async()=>[{},{}],execute:async()=>{calls++;return result},schedule:fn=>{run=fn}});await batch.start();await run();assert.equal(batch.status().state,'paused');assert.equal(calls,1);
 }
});
