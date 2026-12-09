const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('fs'),os=require('os'),path=require('path');
const express=require('express');
const {classify,checkPublicProfile,registerPublicProfiles}=require('../tools/instagram-signup/public-profile.cjs');
const visible='<title>Example (&#064;example.1) • Instagram photos and videos</title><script type="application/json">{"username":"example.1"}</script>';
const unavailable='<script type="application/json" data-sjs>{"route":{"props":{"page_type":"PROFILE","show_lox_redesigned_404_page":true}}}</script>';
test('public classification requires matching profile evidence; generic 200 and script names are inconclusive',()=>{
 assert.equal(classify({status:200,data:visible},'example.1').state,'visible');
 assert.equal(classify({status:200,data:visible},'different').state,'inconclusive');
 assert.equal(classify({status:200,data:'<title>Instagram</title>PolarisErrorRoot httpErrorPage'},'example.1').state,'inconclusive');
 assert.equal(classify({status:200,data:unavailable},'example.1').state,'unavailable');
 for(const status of [404,410])assert.equal(classify({status,data:''},'example.1').state,'unavailable');
 for(const status of [302,401,403,429,500])assert.equal(classify({status,data:visible},'example.1').state,'inconclusive');
});
test('public requests are direct GETs with no cookies, credentials, redirects or cookie reuse',async()=>{
 const calls=[];const request=async options=>{calls.push(options);return {status:200,data:visible,headers:{'set-cookie':['sessionid=remote-cookie']}}};
 for(let n=0;n<2;n++)assert.equal((await checkPublicProfile('example.1',{request})).state,'visible');
 for(const call of calls){assert.equal(call.method,'GET');assert.equal(call.proxy,false);assert.equal(call.maxRedirects,0);assert.equal(call.url,'https://www.instagram.com/example.1/');assert.equal(Object.keys(call.headers).some(k=>/cookie|authorization/i.test(k)),false);assert.equal(call.auth,undefined);}
 await assert.rejects(checkPublicProfile('../accounts/login',{request}));assert.equal(calls.length,2);
});
test('connection failures retain no remote body and do not claim suspension',async()=>{
 const result=await checkPublicProfile('example.1',{request:async()=>{throw Error('private remote response')},now:()=>0});
 assert.equal(result.state,'inconclusive');assert.equal(result.authenticated,false);assert.equal(result.checkedAt,'1970-01-01T00:00:00.000Z');assert.equal(JSON.stringify(result).includes('private'),false);
});
async function fixture(t,check){
 const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'ig-public-'));t.after(()=>fs.rmSync(dataDir,{recursive:true,force:true}));
 const app=express();app.use(express.json());
 const vault={data:{accounts:[{id:'one',username:'example.1',status:'created'},{id:'two',username:'example.2',status:'suspended'},{id:'dead',username:'dead',status:'dead'}]}};
 const runtime=registerPublicProfiles({app,auth:(q,r,next)=>q.get('X-Local-Token')==='fixture'?next():r.sendStatus(403),vault,dataDir,check,delay:0});
 const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));t.after(()=>{runtime.close();server.closeAllConnections();server.close()});
 const request=async(body,token='fixture')=>{const r=await fetch('http://127.0.0.1:'+server.address().port+'/api/public-profiles'+(body===undefined?'':'/check'),{method:body===undefined?'GET':'POST',headers:{'Content-Type':'application/json','X-Local-Token':token},body:body===undefined?undefined:JSON.stringify(body)});return {status:r.status,body:r.status===403?null:await r.json()}};
 return {dataDir,vault,runtime,request};
}
test('authenticated batch persists availability without changing account statuses or exposing vault data',async t=>{
 const calls=[];const f=await fixture(t,async username=>{calls.push(username);return {state:'unavailable',reason:'profile-not-available',username,checkedAt:new Date().toISOString(),authenticated:false,network:'direct'}});
 const before=JSON.stringify(f.vault);assert.equal((await f.request({},'wrong')).status,403);assert.equal((await f.request({ids:['dead']})).status,400);
 assert.equal((await f.request({})).status,200);while(f.runtime.status().busy)await new Promise(r=>setTimeout(r,5));
 assert.deepEqual(calls,['example.1','example.2']);assert.equal(JSON.stringify(f.vault),before);assert.equal(f.runtime.status().batch.state,'complete');
 assert.equal(JSON.parse(fs.readFileSync(path.join(f.dataDir,'public-profile-checks.json'))).results.one.state,'unavailable');
 assert.equal(fs.statSync(path.join(f.dataDir,'public-profile-checks.json')).mode&0o777,0o600);
 assert.equal((await f.request({})).status,429);
});
test('batch rejects overlapping starts and stops on throttling',async t=>{
 let finish;const calls=[];const f=await fixture(t,username=>{calls.push(username);return new Promise(resolve=>{finish=()=>resolve({state:'inconclusive',reason:'rate-limited',username})})});
 assert.equal((await f.request({})).status,200);assert.equal((await f.request({})).status,409);finish();while(f.runtime.status().busy)await new Promise(r=>setTimeout(r,5));
 assert.deepEqual(calls,['example.1']);assert.equal(f.runtime.status().batch.state,'blocked');assert.equal(f.runtime.status().batch.done,1);
});
test('interrupted public batches are not automatically replayed on restart',t=>{
 const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'ig-public-restart-'));t.after(()=>fs.rmSync(dataDir,{recursive:true,force:true}));
 fs.writeFileSync(path.join(dataDir,'public-profile-checks.json'),JSON.stringify({version:1,results:{one:{state:'visible'}},batch:{state:'running',done:1,total:2}}));
 let called=false;const runtime=registerPublicProfiles({app:express(),auth:()=>{},vault:{data:{accounts:[]}},dataDir,check:()=>{called=true}});
 assert.equal(runtime.status().batch.state,'interrupted');assert.equal(runtime.status().results.one.state,'visible');assert.equal(called,false);runtime.close();
});
