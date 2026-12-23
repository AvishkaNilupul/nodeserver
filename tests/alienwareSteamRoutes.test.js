'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const express=require('express');
const {createRouter}=require('../routes/alienwareRoutes');
const {createApp,PREFIX}=require('../routes/steamBoostWorkerApi');
const token='fixture-not-a-real-secret-'.repeat(3);
async function listen(t,app){const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));t.after(()=>new Promise(r=>server.close(r)));return 'http://127.0.0.1:'+server.address().port;}
test('Steam phone routes require publisher secret and exact allowed account scope',async t=>{
 const calls=[];const app=express();app.use(express.json());app.use(createRouter({getConfig:()=>({secret:token,accounts:['Owner']}),limiter:(_q,_s,n)=>n(),
  steamService:{phoneStatus:async account=>{calls.push(account);return{account,phase:'idle'};},submit:async body=>({account:body.account,phase:'queued'})}}));
 const base=await listen(t,app);
 assert.equal((await fetch(base+'/api/alienware/steam/status?account=Owner')).status,401);
 assert.equal((await fetch(base+'/api/alienware/steam/status?account=Other',{headers:{Authorization:'Bearer '+token}})).status,403);
 const result=await fetch(base+'/api/alienware/steam/status?account=Owner',{headers:{Authorization:'Bearer '+token}});
 assert.equal((await result.json()).phase,'idle');assert.deepEqual(calls,['Owner']);
 assert.equal((await fetch(base+'/api/alienware/steam/command',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({account:'Other'})})).status,403);
});
test('private Steam worker routes share the existing token gate and preserve old routes',async t=>{
 const calls=[];const service={assignments:async()=>({accounts:['old']})};
 const alienwareService={assignments:async()=>({accounts:['new']}),claim:async body=>{calls.push(body);return{login:{refreshToken:'fixture-private'}};}};
 const base=await listen(t,createApp({token,service,alienwareService}));
 assert.equal((await fetch(base+PREFIX+'/alienware/assignments')).status,401);
 const get=async path=>(await fetch(base+PREFIX+path,{headers:{Authorization:'Bearer '+token}})).json();
 assert.deepEqual((await get('/assignments')).accounts,['old']);assert.deepEqual((await get('/alienware/assignments')).accounts,['new']);
 const r=await fetch(base+PREFIX+'/alienware/claim',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({account:'Owner'})});
 assert.equal((await r.json()).login.refreshToken,'fixture-private');assert.deepEqual(calls,[{account:'Owner'}]);
});
