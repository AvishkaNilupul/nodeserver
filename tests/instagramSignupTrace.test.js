const test=require('node:test'),assert=require('node:assert/strict'),fs=require('fs'),os=require('os'),path=require('path'),{EventEmitter}=require('events');
const {attachSignupTrace,traceable}=require('../tools/instagram-signup/signup-trace.cjs');
const {LocalVault}=require('../tools/epic-signup/local-vault.cjs');
const id='11111111-1111-4111-8111-111111111111';
const response=(body='secret-response',host='https://www.instagram.com/api/graphql/')=>({request:()=>({url:()=>host,resourceType:()=> 'fetch',method:()=> 'POST',postData:()=> 'password=secret-password',allHeaders:async()=>({cookie:'secret-cookie'})}),allHeaders:async()=>({'content-type':'application/json'}),status:()=>200,body:async()=>Buffer.from(body)});
test('signup trace encrypts secrets, waits for responses, and detaches its observer',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ig-trace-')),context=new EventEmitter();try{
 const trace=attachSignupTrace(context,{dataDir:dir,id});context.emit('response',response());const result=await trace.stop();
 assert.equal(result.requests,1);assert.equal(context.listenerCount('response'),0);
 const saved=path.join(dir,'signup-traces',id),cipher=fs.readFileSync(path.join(saved,'accounts.vault'),'utf8');assert.ok(!cipher.includes('secret-'));
 const vault=new LocalVault(saved);assert.equal(vault.data.trace.requests[0].headers.cookie,'secret-cookie');assert.equal(vault.data.trace.requests[0].responseBody,'secret-response');assert.equal(fs.statSync(path.join(saved,'vault.key')).mode&0o777,0o600);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('signup trace excludes foreign destinations/media and bounds recorded data',async()=>{
 assert.equal(traceable('https://www.instagram.com/x','fetch'),true);for(const url of ['http://www.instagram.com/x','https://www.instagram.com.evil.test/api','https://example.com/'])assert.equal(traceable(url,'fetch'),false);assert.equal(traceable('https://www.instagram.com/x','image'),false);
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ig-trace-')),context=new EventEmitter();try{const trace=attachSignupTrace(context,{dataDir:dir,id,maxBytes:10});context.emit('response',response());const result=await trace.stop();assert.equal(result.requests,0);assert.equal(result.truncated,true);}finally{fs.rmSync(dir,{recursive:true,force:true});}
});
