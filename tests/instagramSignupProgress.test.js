const test=require('node:test'),assert=require('node:assert/strict'),fs=require('fs'),os=require('os'),path=require('path'),http=require('http');
const {present}=require('../tools/instagram-signup/signup-progress.js');
const account={id:'fixture',username:'test.account',status:'reserved',stage:'verification',source:'instagram-http',signupBackend:'http',createdAt:'2026-12-09T00:00:00Z'};
test('signup progress distinguishes preparing, running, completion and persisted failure',()=>{
 assert.equal(present({starting:true}).kind,'running');
 assert.equal(present({active:account,running:['fixture']}).title,'Creating account');
 const done=present({latest:{...account,status:'created',cookieSave:{status:'saved',cookieCount:7}}});assert.equal(done.title,'Account created');assert.match(done.detail,/7 login cookies/);
 const failed=present({active:{...account,stage:'needs-action',lastSignerError:'No code arrived'},running:[]});assert.equal(failed.title,'Account creation failed');assert.match(failed.detail,/No code arrived/);
 assert.equal(present({active:{...account,stage:'challenge'}}).title,'Verification required');
 assert.equal(present({active:account,running:[]}).title,'Signup stopped');
 assert.equal(present({active:{...account,source:'instagram-extension',signupBackend:undefined}}).kind,'running');
 assert.equal(present({latest:{...account,status:'parked'}}).title,'Signup set aside');
});
test('new startup errors supersede an older success and elapsed time never claims completion',()=>{
 const result=present({latest:{...account,status:'created'},startError:{at:'2026-12-09T01:00:00Z',message:'Connection unavailable'}});assert.equal(result.kind,'failed');assert.equal(result.detail,'Connection unavailable');
 assert.equal(present({active:account,running:['fixture']},Date.parse(account.createdAt)+125000).elapsed,125);
 assert.equal(present({starting:true,latest:{...account,status:'created'}}).username,'');
});
test('authenticated signup status is local, redacted, and remains fast when cloud reads hang',async t=>{
 const {createApp}=require('../tools/instagram-signup/local-app.cjs'),dir=fs.mkdtempSync(path.join(os.tmpdir(),'ig-progress-'));let cloudReads=0;
 const h=createApp({dataDir:dir,mail:{status:async()=>{cloudReads++;throw Error('offline')}}});h.vault.data.sessions.push({...account,password:'private-password',proxy:{password:'private-proxy'},email:'private@example.test'});h.vault.save();const server=h.app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));t.after(()=>{server.close();fs.rmSync(dir,{recursive:true,force:true})});
 const request=token=>new Promise(resolve=>{http.get({host:'127.0.0.1',port:server.address().port,path:'/api/signup-status',headers:{Host:'127.0.0.1:4114','X-Local-Token':token}},res=>{let text='';res.on('data',c=>text+=c);res.on('end',()=>resolve({status:res.statusCode,text}))})});
 assert.equal((await request('bad')).status,403);const r=await request(h.token);assert.equal(r.status,200);assert.equal(cloudReads,0);assert.ok(!r.text.includes('private-'));assert.ok(!r.text.includes('private@example'));assert.equal(JSON.parse(r.text).active.username,account.username);
});
