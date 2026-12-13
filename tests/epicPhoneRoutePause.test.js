const test=require('node:test'),assert=require('node:assert/strict'),express=require('express');const {createPhoneControl,controlToken}=require('../utils/epicPhoneControl');
test('phone controls expose the deferred-route deadline and refuse an early restart',async t=>{
 const app=express(),deadline=new Date(Date.now()+60000).toISOString();let starts=0;
 const batch={status:()=>({state:'paused',id:'fixture',retryAt:deadline,jobs:[]}),isActive:()=>false,start:async()=>{starts++}};
 app.use(createPhoneControl({secret:'fixture',plan:async()=>[{}],batch,claimerStatus:()=>({rateLimitedUntil:null}),workerReady:async()=>({ready:true}),singleRunning:()=>false}));
 const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));t.after(()=>server.close());const url='http://127.0.0.1:'+server.address().port+'/api/epic/phone/claims',headers={Authorization:'Bearer '+controlToken('fixture')};
 const status=await (await fetch(url,{headers})).json();assert.equal(status.rateLimitedUntil,deadline);
 assert.equal((await fetch(url+'/start',{method:'POST',headers})).status,409);assert.equal(starts,0);
 assert.equal((await fetch(url)).status,401);
});
