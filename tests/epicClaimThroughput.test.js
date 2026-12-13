const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),vm=require('node:vm');
const {createBackoff}=require('../utils/epicClaimBackoff');
const {createMetrics}=require('../utils/epicClaimMetrics');
const {checkoutGapMs}=require('../utils/epicCheckoutPacing');
function fixture(t){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'epic-throughput-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 let clock=Date.parse('2026-12-13T03:00:00Z'),calls=0,result={status:'submitted'},owns=false;
 const env={EPIC_CHECKOUT_GAP_MIN:'1',EPIC_CHECKOUT_GAP_UNTIL:'2026-12-17T16:00:00Z'};
 class Clock extends Date{static now(){return clock;}}
 const backoff=createBackoff({file:path.join(dir,'backoff.json'),now:()=>clock});
 const metricsFile=path.join(dir,'metrics.json'),metrics=createMetrics({file:metricsFile,now:()=>clock});
 const epic={getLibraryRecords:async()=>owns?[{namespace:'game'}]:[],autoClaimFreebie:async()=>{calls++;clock+=1000;owns=result.status==='submitted';return {...result};}};
 const module={exports:{}};
 vm.runInNewContext(fs.readFileSync(require.resolve('../utils/epicAutoClaim'),'utf8'),{
 module,exports:module.exports,process:{env},Date:Clock,Set,Buffer,require:name=>{
  if(name==='axios')return {};
  if(name==='./epicClaimBackoff')return backoff;
  if(name==='./epicClaimRoutes')return {enabled:false,forAccount:()=>null};
  if(name==='./epicClaimMetrics')return metrics;
  if(name==='./epicCheckoutPacing')return {checkoutGapMs:()=>checkoutGapMs(env,clock)};
  if(name==='./epicOfferWindow')return {offerState:o=>require('../utils/epicOfferWindow').offerState(o,clock)};
  if(name==='./epicRegion')return {REFUSED:'region_unavailable',regionBlock:a=>a.blocked?{country:'RU',reason:'epic'}:null};
  if(name==='./epicClient')return epic;
  if(name==='./epicClaimResult')return {verifyClaimResult:(r,n,read)=>require('../utils/epicClaimResult').verifyClaimResult(r,n,read,{sleep:async()=>{}})};
  if(name==='./epicAccountToken')return {accountAccessToken:async()=>'fixture'};
  if(name==='./settings')return {getEpicAutoClaim:()=>({enabled:false,dailyCap:100,perAccountCooldownH:0})};
  if(name==='./captchaSolver')return {detectProvider:()=>''};
  if(name==='./secretBox')return {decrypt:v=>v};throw Error(name);
 }});
 const run=(account={})=>{owns=false;return module.exports.attemptAutoClaim({accountId:'fixture',autoClaimLog:[],save:async()=>{},...account},{namespace:'game',offerId:'offer',endDate:'2026-12-17T16:00:00Z'},'fixture',{manual:true});};
 return {run,backoff,metricsFile,calls:()=>calls,api:module.exports,advance:ms=>{clock+=ms;},setResult:r=>{result=r;}};
}
test('one-minute pacing preserves ownership verification and serial spacing',async t=>{
 const f=fixture(t);assert.equal((await f.run()).status,'claimed');assert.equal((await f.run()).status,'spacing');assert.equal(f.calls(),1);
 f.advance(60000);assert.equal((await f.run()).status,'claimed');const s=JSON.parse(fs.readFileSync(f.metricsFile)).samples;
 assert.equal(s.length,2);assert.equal(s[0].workerMs,1000);assert.equal(s[0].verified,true);
});
test('429 pauses the fleet before another checkout and records fallback provenance',async t=>{
 const f=fixture(t);f.setResult({status:'rate_limited',retryAfterSeconds:0});assert.equal((await f.run()).status,'rate_limited');
 f.advance(60000);assert.equal((await f.run()).status,'rate_limited');assert.equal(f.calls(),1);
 assert.equal(f.api.getStatus().rateLimit.source,'fallback');assert.equal(f.backoff.describe().seconds,21600);
 const s=JSON.parse(fs.readFileSync(f.metricsFile)).samples[0];assert.equal(s.workerStatus,'rate_limited');assert.equal(s.retryAfterSeconds,null);
});
test('explicit Retry-After over 24 hours is never shortened to our fallback cap',async t=>{
 const f=fixture(t);f.setResult({status:'rate_limited',retryAfterSeconds:172800});await f.run();
 assert.equal(f.backoff.describe().source,'retry_after');assert.equal(f.backoff.describe().seconds,172800);
 f.advance(86400000);await f.run();assert.equal(f.calls(),1);
});
test('faster pacing preserves sold and region exclusions',async t=>{
 const f=fixture(t);assert.equal((await f.run({sold:true})).status,'sold');assert.equal((await f.run({blocked:true})).status,'region_blocked');assert.equal(f.calls(),0);
});
test('temporary pacing expires without a restart and invalid deadlines use normal pacing',()=>{
 for(const end of ['2026-12-17T16:00:00Z','invalid'])assert.equal(checkoutGapMs({EPIC_CHECKOUT_GAP_MIN:'1',EPIC_CHECKOUT_GAP_UNTIL:end},Date.parse('2026-12-18')),300000);
 assert.equal(checkoutGapMs({}),300000);assert.equal(checkoutGapMs({EPIC_CHECKOUT_GAP_MIN:'0'}),0);
});
test('diagnostics are bounded, sanitized, private and cannot interrupt claims on disk failure',t=>{
 const f=fixture(t),m=createMetrics({file:f.metricsFile});
 for(let i=0;i<105;i++)m.record({status:'claimed',workerStatus:'submitted',workerMs:i,error:'SECRET',accountId:'SECRET',exchangeCode:'SECRET',password:'SECRET'});
 const raw=fs.readFileSync(f.metricsFile,'utf8'),s=JSON.parse(raw).samples;
 assert.equal(s.length,100);assert.equal(s[0].workerMs,5);assert.equal(raw.includes('SECRET'),false);assert.equal(fs.statSync(f.metricsFile).mode&0o777,0o600);
 assert.doesNotThrow(()=>createMetrics({file:'/dev/null/metrics.json'}).record({}));
});
test('legacy provenance stays unknown and repeated fallbacks double until settled',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'epic-backoff-meta-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const file=path.join(dir,'backoff.json');let clock=1000;fs.writeFileSync(file,JSON.stringify({until:2000,seconds:21600}));
 const b=createBackoff({file,now:()=>clock});assert.equal(b.describe().source,'legacy_unknown');clock=3000;b.block(0);assert.equal(b.describe().seconds,43200);
 clock+=43200001;b.settle();b.block(0);assert.equal(b.describe().seconds,21600);
});
