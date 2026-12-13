const test=require('node:test'),assert=require('node:assert/strict');
const {createBridge}=require('../tools/epic-claim-worker/extension-worker.cjs');
function express(){const routes={};return {routes,disable(){},use(){},get(p,...h){routes['GET '+p]=h},post(p,...h){routes['POST '+p]=h}};}express.json=()=>()=>{};
function call(app,key,token,body,routeSupport=true){const r={code:200,status(v){this.code=v;return this},sendStatus(v){this.code=v;return this},json(v){this.body=v;return this}},req={get:k=>k==='x-epic-proxy-routes'?(routeSupport?'1':undefined):k==='authorization'?'Bearer '+token:'127.0.0.1:8123',body};let n=0;const next=()=>app.routes[key][n++]?.(req,r,next);next();return r;}
const job={exchangeCode:'a'.repeat(32),namespace:'b'.repeat(32),offerId:'c'.repeat(32),accountKey:'d'.repeat(32),displayName:'Assigned',proxyRoute:'e'.repeat(24)},hash='f'.repeat(64),flush=()=>new Promise(setImmediate);
function setup(opts={}){const b=createBridge({express,token:'server',now:()=>1000,setTimer:()=>1,clearTimer(){},...opts});call(b.app,'GET /extension/status',b.extensionToken);const response=call(b.app,'POST /claim','server',job),assigned=call(b.app,'GET /extension/next',b.extensionToken).body?.job;return {...b,response,assigned};}
test('routed jobs reject stale leases and cannot submit before their exit is verified',async()=>{
 let selected=0;const f=setup({selectRoute:async id=>{selected++;return {ok:true,proxyRoute:id,proxyExitHash:hash}},reportRoute:async()=>{}});
 assert.equal(call(f.app,'POST /extension/route',f.extensionToken,{...f.assigned,lease:'wrong'}).code,409);assert.equal(selected,0);
 assert.equal(call(f.app,'POST /extension/result',f.extensionToken,{...f.assigned,status:'submitted'}).code,409);
 const r=call(f.app,'POST /extension/route',f.extensionToken,f.assigned);await flush();assert.equal(r.body.ok,true);assert.equal(selected,1);
 call(f.app,'POST /extension/result',f.extensionToken,{...f.assigned,status:'submitted'});assert.equal(f.response.body.proxyRoute,job.proxyRoute);assert.equal(f.response.body.proxyExitHash,hash);assert.equal(f.response.body.status,'submitted');
});
test('a known cooling exit completes without opening a checkout, carrying its actual deadline',async()=>{
 const f=setup({selectRoute:async id=>({ok:false,proxyRoute:id,proxyExitHash:hash,retryAfterSeconds:120,fromRouteCache:true})});
 const r=call(f.app,'POST /extension/route',f.extensionToken,f.assigned);await flush();assert.equal(r.body.finished,true);assert.equal(f.response.body.status,'rate_limited');assert.equal(f.response.body.fromRouteCache,true);assert.equal(f.response.body.retryAfterSeconds,120);
});
test('an actual 429 is persisted before acknowledgment; a failed write requires inspection',async()=>{
 let persisted=false;const f=setup({selectRoute:async id=>({ok:true,proxyRoute:id,proxyExitHash:hash}),reportRoute:async(id,r)=>{assert.equal(id,job.proxyRoute);assert.equal(r.status,'rate_limited');persisted=true;throw Error('disk');}});
 call(f.app,'POST /extension/route',f.extensionToken,f.assigned);await flush();const reply=call(f.app,'POST /extension/result',f.extensionToken,{...f.assigned,status:'rate_limited'});await flush();assert.equal(persisted,true);assert.equal(reply.body.ok,true);assert.equal(f.response.body.pause,true);
});
test('legacy workers reject routed jobs while ordinary jobs remain supported',()=>{
 const f=setup();assert.equal(f.response.code,503);assert.equal(f.assigned,null);
 const plain={...job};delete plain.proxyRoute;assert.equal(call(f.app,'POST /claim','server',plain).code,200);
});
test('duplicate in-flight results cannot double a route cooldown',async()=>{
 let resolve,marks=0;const pending=new Promise(r=>{resolve=r});const f=setup({selectRoute:async id=>({ok:true,proxyRoute:id,proxyExitHash:hash}),reportRoute:async()=>{marks++;await pending}});
 call(f.app,'POST /extension/route',f.extensionToken,f.assigned);await flush();const msg={...f.assigned,status:'rate_limited'};
 call(f.app,'POST /extension/result',f.extensionToken,msg);assert.equal(call(f.app,'POST /extension/result',f.extensionToken,msg).code,409);assert.equal(marks,1);resolve();await flush();assert.equal(f.response.body.status,'rate_limited');
});
test('an older helper cannot pick up a routed job even after a newer helper advertised support',()=>{
 const f=createBridge({express,token:'server',now:()=>1000,setTimer:()=>1,clearTimer(){},selectRoute:async()=>({})});
 call(f.app,'GET /extension/status',f.extensionToken,null,false);assert.equal(call(f.app,'GET /health','server').body.supportsProxyRoutes,false);
 assert.equal(call(f.app,'POST /claim','server',job).code,503);
 call(f.app,'GET /extension/status',f.extensionToken);call(f.app,'POST /claim','server',job);
 assert.equal(call(f.app,'GET /extension/next',f.extensionToken,null,false).body.job,null);
 assert.equal(call(f.app,'GET /extension/next',f.extensionToken).body.job.proxyRoute,job.proxyRoute);
});
