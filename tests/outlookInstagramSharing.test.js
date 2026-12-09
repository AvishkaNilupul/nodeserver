const test=require('node:test'),assert=require('node:assert/strict'),fs=require('fs'),os=require('os'),path=require('path'),vm=require('vm'),express=require('express');
test('Instagram shares exclusive inboxes atomically while retaining other reservations and preventing repeat Instagram use',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'outlook-sharing-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const accountFile=path.join(dir,'accounts.txt'),usageFile=path.join(dir,'usage.json');
 fs.writeFileSync(accountFile,'epic@example.test|fixture-pass|fixture-token|fixture-client\nsteam@example.test|fixture-pass|fixture-token|fixture-client\nused@example.test|fixture-pass|fixture-token|fixture-client\n');
 const original={'epic@example.test':{epic:{status:'ok',exclusive:true,detail:'retained',at:123}},'steam@example.test':{steam:{status:'reserved',exclusive:true,username:'fixture',at:456}},'used@example.test':{riot:{status:'ok',exclusive:true},instagram:{status:'fail',at:789}}};fs.writeFileSync(usageFile,JSON.stringify(original));
 let listener;const fakeExpress=Object.assign(()=>{const app=express(),listen=app.listen.bind(app);app.listen=(_p,host,cb)=>(listener=listen(0,host,cb));return app},express);
 const source=fs.readFileSync(path.join(__dirname,'../scripts/mail-dashboard.js'),'utf8');vm.runInNewContext(source,{require:name=>name==='express'?fakeExpress:name==='@azure/msal-node'?{PublicClientApplication:class{}}:name==='../utils/epicMailOtp'?{findEpicOtp:()=>null}:require(name),process:{env:{OUTLOOK_ACCOUNTS_FILE:accountFile,OUTLOOK_USAGE_FILE:usageFile,PORT:'0'}},__dirname:dir,console:{log(){}},URL,Set,Map,Buffer});
 await new Promise(r=>listener.once('listening',r));t.after(()=>listener.close());const base='http://127.0.0.1:'+listener.address().port;
 const pick=async purpose=>(await(await fetch(base+'/api/pool/pick',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({for:purpose})})).json());
 const cap=await(await fetch(base+'/api/pool/capabilities')).json();assert.deepEqual(cap.sharedPurposes,['instagram']);assert.deepEqual(cap.exclusivePurposes,['epic','steam','riot']);
 assert.equal((await pick('soop')).ok,false);assert.equal((await pick('epic')).ok,false);
 const picked=await Promise.all([pick('instagram'),pick('instagram')]);assert.ok(picked.every(p=>p.ok));assert.equal(new Set(picked.map(p=>p.email)).size,2);assert.equal((await pick('instagram')).ok,false);
 const after=JSON.parse(fs.readFileSync(usageFile));assert.deepEqual(after['epic@example.test'].epic,original['epic@example.test'].epic);assert.deepEqual(after['steam@example.test'].steam,original['steam@example.test'].steam);assert.deepEqual(after['used@example.test'],original['used@example.test']);assert.equal(after['epic@example.test'].instagram.status,'reserved');assert.equal(after['steam@example.test'].instagram.status,'reserved');assert.equal((await pick('steam')).ok,false);
});
