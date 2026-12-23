'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{EventEmitter}=require('node:events');
const {Session,Worker,createApi}=require('../workers/alienware-steam/worker.cjs');
const assignment={account:'OwnerOne',steamID:'76561198000000000',gen:1,
  command:{id:'fixture-job',kind:'play',apps:[730],minutes:61}};
const flush=()=>new Promise(r=>setImmediate(r));
async function until(fn){for(let n=0;n<30&&!fn();n++)await flush();assert(fn());}
function fixture({licensed=true}={}){
 const calls=[],timers=new Map();let time=Date.parse('2026-12-23T10:00:00Z');
 class Client extends EventEmitter{
  constructor(){super();this.steamID={getSteamID64:()=>assignment.steamID};this.minutes=100;this.loggedOff=false;this.played=[];}
  logOn(){queueMicrotask(()=>{this.emit('loggedOn');this.emit('ownershipCached');});}
  setPersona(){} ownsApp(){return licensed;} getOwnedApps(){return licensed?[730]:[];}
  getUserOwnedApps(_id,_opts,cb){cb(null,{apps:[{appid:730,name:'Fixture',playtime_forever:this.minutes}]});}
  gamesPlayed(apps){this.played.push(apps);if(!apps.length&&this.played.some(a=>a.length))this.minutes=161;}
  logOff(){this.loggedOff=true;}
 }
 const c=new Client();
 const api=async(path,body)=>{calls.push({path,body});return path==='claim'?{login:{refreshToken:'fixture-token'}}:{ok:true};};
 const session=new Session({assignment,api,workerId:'worker',makeClient:()=>c,now:()=>time,
  sleep:async()=>{},timers:{set:(fn,ms)=>{timers.set(ms,fn);return ms;},clear:id=>timers.delete(id)}});
 return {c,calls,timers,session,advance:ms=>{time+=ms;}};
}
test('plays only after ownership and closes/settles with real minute evidence',async()=>{
 const f=fixture();await f.session.start();await until(()=>f.session.phase==='playing');
 assert.deepEqual(f.c.played,[[730]]);
 f.advance(61*60000);await f.timers.get(61*60000)();await until(()=>f.session.done);
 assert.equal(f.c.loggedOff,true);assert.equal(f.session.phase,'completed');
 const done=f.calls.filter(x=>x.path==='report'&&x.body.phase==='completed')[0].body;
 assert.equal(done.result.before[0].minutes,100);assert.equal(done.result.after[0].minutes,161);
 assert.equal(new Date(done.result.stoppedAt)-new Date(done.result.startedAt),61*60000);
});
test('missing ownership never starts a playing session',async()=>{
 const f=fixture({licensed:false});await f.session.start();await until(()=>f.session.done);
 assert(!f.c.played.some(a=>a.length));
 assert.equal(f.calls.find(x=>x.path==='report'&&x.body.phase==='failed').body.error,'not_licensed');
});
test('duplicate ownership events cannot start another play timer',async()=>{
 const f=fixture();await f.session.start();await until(()=>f.session.phase==='playing');
 f.c.emit('ownershipCached');await flush();assert.equal(f.c.played.filter(a=>a.length).length,1);
 await f.session.finish('failed','worker_interrupted');assert.equal(f.c.loggedOff,true);
});
test('a competing Steam session immediately stops this session',async()=>{
 const f=fixture();await f.session.start();await until(()=>f.session.phase==='playing');
 f.c.emit('playingState',true);await until(()=>f.session.done);
 assert.equal(f.c.loggedOff,true);assert.deepEqual(f.c.played.at(-1),[]);
 assert.equal(f.calls.find(x=>x.path==='report'&&x.body.phase==='failed').body.error,'another_session_playing');
});
test('late ownership callbacks after shutdown cannot play a game',async()=>{
 const f=fixture();await f.session.start();await f.session.finish('failed','worker_interrupted');
 f.c.emit('ownershipCached');await flush();assert(!f.c.played.some(a=>a.length));
});
test('API loss stops before another server lease can be acquired',async()=>{
 let time=100000,fail=false,stops=0;
 const s={assignment,done:false,start:async()=>{},tick:async()=>{},finish:async(_phase,error,opts)=>{
  assert.equal(error,'lease_lost');assert.equal(opts.report,false);stops++;}};
 const w=new Worker({api:async()=>{if(fail)throw Error('offline');return{accounts:[assignment]};},
  now:()=>time,makeSession:()=>s,loginGapMs:0});
 await w.cycle();fail=true;time+=89000;await assert.rejects(w.cycle());assert.equal(stops,0);
 time+=2000;await assert.rejects(w.cycle());assert.equal(stops,1);assert.equal(w.sessions.size,0);
});
test('changed generation revokes the previous session and does not reuse its credentials',async()=>{
 let rows=[assignment],stopped=0,started=0;
 const w=new Worker({api:async()=>({accounts:rows}),loginGapMs:0,makeSession:o=>({assignment:o.assignment,
  start:async()=>{started++;},tick:async()=>{},finish:async()=>{stopped++;}})});
 await w.cycle();rows=[{...assignment,gen:2}];await w.cycle();assert.equal(stopped,1);assert.equal(started,2);
});
test('worker API refuses public or credential-bearing base URLs and disables redirects',async()=>{
 assert.throws(()=>createApi({base:'https://example.test/',token:'x'.repeat(40)}),/loopback/);
 assert.throws(()=>createApi({base:'http://secret@127.0.0.1/',token:'x'.repeat(40)}),/loopback/);
 let seen;
 const api=createApi({base:'http://127.0.0.1:18130/boost-worker/v1/',token:'x'.repeat(40),
  fetchImpl:async(url,opts)=>{seen={url:String(url),opts};return{ok:true,json:async()=>({ok:true})};}});
 await api('assignments');assert.equal(seen.url,'http://127.0.0.1:18130/boost-worker/v1/alienware/assignments');
 assert.equal(seen.opts.redirect,'error');
});

test('an interrupted local session cannot restart the same command after API recovery',async()=>{
 let time=100000, starts=0;
 let s;
 const w=new Worker({api:async()=>({accounts:[assignment]}),now:()=>time,loginGapMs:0,makeSession:o=>{
  s={assignment:o.assignment,claimed:true,done:false,start:async()=>{starts++;},tick:async()=>{},finish:async()=>{s.done=true;}};return s;
 }});
 await w.cycle();s.done=true;time+=30000;await w.cycle();time+=30000;await w.cycle();
 assert.equal(starts,1);assert.equal(w.sessions.size,0);
});

test('private API retries a transient transport failure without changing the command body',async()=>{
 let calls=0;const seen=[];
 const api=createApi({token:'x'.repeat(40),sleep:async()=>{},fetchImpl:async(_url,opts)=>{
  calls++;seen.push(opts.body);if(calls===1)throw TypeError('fixture transport error');return{ok:true,status:200,json:async()=>({ok:true})};}});
 await api('report',{account:'Owner',phase:'connecting'});
 assert.equal(calls,2);assert.equal(seen[0],seen[1]);
});

test('inventory keeps licensed games even when public playtime omits them',async()=>{
 const f=fixture();f.c.getOwnedApps=()=>[730,714010];await f.session.start();
 await until(()=>f.session.phase==='playing');
 assert.equal(f.session.games.find(g=>g.appId===714010).licensed,true);
 await f.session.finish('failed','worker_interrupted');
});

test('cached ownership before verified Steam login cannot start play',async()=>{
 const f=fixture();let calls=0;const original=f.c.getUserOwnedApps.bind(f.c);
 f.c.getUserOwnedApps=(...args)=>{calls++;original(...args);};
 f.c.logOn=()=>queueMicrotask(()=>{f.c.emit('ownershipCached');f.c.emit('loggedOn');f.c.emit('ownershipCached');});
 await f.session.start();await until(()=>f.session.phase==='playing');assert.equal(calls,1);
 await f.session.finish('failed','worker_interrupted');
});
