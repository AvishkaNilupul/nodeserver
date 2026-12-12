const test=require('node:test'),assert=require('node:assert/strict');
const {decision,finishRun}=require('../scripts/epic-claim-finish-run.cjs');
const base=()=>({expectedBatchId:'old',resumeAt:'2026-12-12T22:54:00Z',deadline:'2026-12-17T16:00:00Z',phase:'waiting'});
const paused=()=>({success:true,pending:35,worker:{ready:true},rateLimitedUntil:'2026-12-12T22:53:49Z',batch:{id:'old',state:'paused',reason:'Epic returned HTTP 429; the claim queue is paused'}});
test('neither a ready phone nor a server restart can start before the saved cooldown',()=>{
 for(const snap of [paused(),{...paused(),rateLimitedUntil:null,batch:{state:'idle'}}])assert.equal(decision(snap,base(),Date.parse('2026-12-12T22:53:59Z')).action,'wait');
 assert.equal(decision(paused(),base(),Date.parse('2026-12-12T22:54:00Z')).action,'start');
 const later={...paused(),rateLimitedUntil:'2026-12-13T00:00:00Z'};assert.equal(decision(later,base(),Date.parse('2026-12-12T23:00:00Z')).action,'wait');
});
test('security checks, deliberate stops and another operator run require attention',()=>{
 const now=Date.parse('2026-12-13T00:00:00Z');
 for(const batch of [{id:'old',state:'paused',reason:'Complete the visible security check'},
  {id:'old',state:'stopped'},{id:'replacement',state:'running'}])assert.equal(decision({...paused(),rateLimitedUntil:null,batch},base(),now).action,'attention');
 assert.equal(decision({...paused(),batch:{id:'old',state:'stopped'}},base(),Date.parse('2026-12-12T20:00:00Z')).action,'attention');
});
test('offline phones wait, completion ends the run, and the giveaway deadline is absolute',()=>{
 const now=Date.parse('2026-12-13T00:00:00Z');
 assert.equal(decision({...paused(),worker:{ready:false}},base(),now).action,'wait');
 assert.equal(decision({...paused(),pending:0},base(),now).action,'complete');
 assert.equal(decision(paused(),base(),Date.parse('2026-12-17T16:00:00Z')).action,'expired');
});
test('recovery waits, starts once, supervises the new allowance and stops on verified no-pending status',async()=>{
 const state=base(),events=[];let clock=Date.parse('2026-12-12T22:53:30Z'),active=false,done=false;
 await finishRun({state,now:()=>clock,save:async s=>events.push('save:'+s.phase),
  status:async()=>done?{...paused(),pending:0,batch:{id:'new',state:'complete'}}:active?{...paused(),rateLimitedUntil:null,batch:{id:'new',state:'running'}}:paused(),
  start:async()=>{events.push('start');active=true;return {success:true,batch:{id:'new',state:'running'}}},
  cap:async id=>{assert.equal(id,'new');events.push('cap');done=true},
  wait:async ms=>{events.push('wait');clock+=ms}});
 assert.equal(state.phase,'complete');assert.deepEqual(events.filter(e=>['start','cap'].includes(e)),['start','cap']);assert.ok(events.indexOf('wait')<events.indexOf('start'));
});

test('an empty eligible plan cannot claim completion when an unsold account remains unverified',async()=>{
 const state=base();await finishRun({state,now:()=>Date.parse('2026-12-13T00:00:00Z'),
  status:async()=>({...paused(),pending:0}),verify:async()=>({complete:false,owned:44,regionBlocked:3,unverified:1}),
  save:async()=>{},start:async()=>assert.fail('No new checkout'),cap:async()=>assert.fail('No cap change'),wait:async()=>{}});
 assert.equal(state.phase,'attention');assert.equal(state.unverified,1);assert.equal(state.owned,44);
});
