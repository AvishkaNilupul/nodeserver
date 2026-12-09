const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const {saveSession} = require('../tools/instagram-api/session.cjs');
const {runAccountAction, validateAction} = require('../tools/instagram-signup/account-actions.cjs');
async function fixture(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'ig-studio-actions-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const account = {id:'fixture-account',username:'fixture.account',status:'created'};
  const dir = path.join(root,account.id);
  await saveSession({account,dataDir:dir,apiPort:4116,backend:'http',state:'ready',identity:account.username,
    context:{storageState:async()=>({cookies:[{name:'sessionid',domain:'.instagram.com',value:'private-cookie',expires:-1}],origins:[]})}});
  fs.writeFileSync(path.join(dir,'api-token'),'private-token');
  const calls = []; let operation;
  const fetcher = async (url, options) => {
    assert.ok(url.startsWith('http://127.0.0.1:4116/v1/'));
    assert.equal(options.headers.authorization,'Bearer private-token');
    const route = url.split('/v1/')[1], body = options.body && JSON.parse(options.body);
    calls.push({route,body,options});
    if (overrides.handle) {const result = await overrides.handle(route,body,options); if(result)return result;}
    const success = data => ({ok:true,json:async()=>data});
    if (route === 'account') return success({id:account.id,username:account.username,backend:'http',busy:false,...overrides.account});
    if (route === 'close') return success({ok:true,result:{closed:true}});
    if (route === 'login') {assert.deepEqual(body,{network:'direct'});return success({ok:true,result:{username:account.username,backend:'http',network:'direct',proxyUsed:false}});}
    if (route === 'diagnostic') return success({ok:true,result:{backend:'http',state:'ready',network:'direct',proxyUsed:false,verifiedIdentity:account.username,...overrides.proof}});
    if (route === 'profile' && options.method === 'GET') return success({ok:true,result:{username:account.username,bio:'Existing bio'}});
    if (route.startsWith('operations/')) return operation ? success(operation) : {ok:false,json:async()=>({code:'NOT_FOUND'})};
    const key = options.headers['idempotency-key'];
    operation = {key,account:account.id,hash:crypto.createHash('sha256').update(JSON.stringify({name:route,input:body,account:account.id})).digest('hex'),state:overrides.lost?'uncertain':'complete',result:{verified:true}};
    if(overrides.lost)throw Error('Connection lost after submission');
    return success(operation);
  };
  return {root,account,calls,fetcher};
}
test('Studio validates allowed actions and rejects unsupported targets and invalid images before connection',()=>{
  for(const body of [{action:'follow',username:'target'},{action:'bio',key:'operation-1',bio:'x',network:'proxy'},{action:'upload',key:'operation-1',imageBase64:'invalid',caption:''},{action:'status',key:'../../'}])assert.throws(()=>validateAction(body));
});
test('Studio bio uses direct HTTP, verifies identity/network, preserves operation key and closes',async t=>{
  const f = await fixture(t); const result = await runAccountAction(f.account,{action:'bio',key:'test-operation-1',bio:'New bio'},f.root,f.fetcher);
  assert.equal(result.operation.state,'complete');
  assert.deepEqual(f.calls.map(c=>c.route),['account','close','login','diagnostic','profile','close']);
  assert.equal(f.calls[4].options.method,'PATCH');assert.equal(f.calls[4].options.headers['idempotency-key'],'test-operation-1');
  assert.ok(!JSON.stringify(result).includes('private-cookie'));assert.ok(!JSON.stringify(result).includes('private-token'));
});
test('Studio rejects a browser backend or mismatched selected identity before login',async t=>{
  for(const account of [{backend:'browser'},{id:'wrong-account'}]){const f=await fixture(t,{account});await assert.rejects(runAccountAction(f.account,{action:'check'},f.root,f.fetcher));assert.deepEqual(f.calls.map(c=>c.route),['account']);}
});
test('Studio refuses writes on proxy or unverified connections and still closes',async t=>{
  for(const proof of [{network:'proxy',proxyUsed:true},{verifiedIdentity:'someone.else'}]){const f=await fixture(t,{proof});await assert.rejects(runAccountAction(f.account,{action:'bio',key:'operation-proof',bio:'x'},f.root,f.fetcher));assert.equal(f.calls.at(-1).route,'close');assert.ok(!f.calls.some(c=>c.options.method==='PATCH'));}
});
test('Studio recovers an uncertain journal result after a lost mutation response without resubmitting',async t=>{
  const f=await fixture(t,{lost:true});const r=await runAccountAction(f.account,{action:'bio',key:'operation-lost',bio:'x'},f.root,f.fetcher);
  assert.equal(r.operation.state,'uncertain');assert.equal(f.calls.filter(c=>c.options.method==='PATCH').length,1);assert.equal(f.calls.at(-1).route,'close');
  const status=await runAccountAction(f.account,{action:'status',key:'operation-lost'},f.root,f.fetcher);assert.equal(status.operation.state,'uncertain');assert.equal(f.calls.filter(c=>c.route==='login').length,1);
});
test('Studio rejects retired accounts without contacting any service',async t=>{
  const f=await fixture(t);await assert.rejects(runAccountAction({...f.account,status:'dead'},{action:'check'},f.root,f.fetcher));assert.equal(f.calls.length,0);
});

test('Studio sends one image publication or avatar update to the selected account with exact image/caption',async t=>{
  const imageBase64='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP1sAAAAASUVORK5CYII=';
  for(const action of ['upload','photo']){
    const f=await fixture(t),body={action,key:'image-operation-'+action,imageBase64,...(action==='upload'?{caption:'Fixture caption'}:{})};
    const result=await runAccountAction(f.account,body,f.root,f.fetcher);assert.equal(result.operation.state,'complete');
    const writes=f.calls.filter(c=>['upload','profile-photo'].includes(c.route));assert.equal(writes.length,1);assert.equal(writes[0].route,action==='upload'?'upload':'profile-photo');assert.equal(writes[0].body.imageBase64,imageBase64);assert.equal(writes[0].body.caption,body.caption);
  }
});

test('Studio follow and unfollow validate exact usernames and reject extra fields',()=>{
  for(const action of ['follow','unfollow']) {
    assert.deepEqual(validateAction({action,key:'follow-operation',username:'target.name'}),{action,key:'follow-operation',network:'direct',input:{username:'target.name'}});
    for(const input of [{},{username:''},{username:'https://instagram.com/target'},{username:'a'.repeat(31)},{username:['target']},{username:'target',network:'proxy'}])
      assert.throws(()=>validateAction({action,key:'follow-operation',...input}));
  }
});
test('Studio follow and unfollow send one selected-account write through verified direct HTTP',async t=>{
  for(const action of ['follow','unfollow']) {
    const f=await fixture(t);
    const result=await runAccountAction(f.account,{action,key:'follow-operation',username:'target.name'},f.root,f.fetcher);
    assert.equal(result.operation.state,'complete');
    assert.deepEqual(f.calls.map(c=>c.route),['account','close','login','diagnostic',action,'close']);
    assert.equal(f.calls[4].options.method,'POST');
    assert.equal(f.calls[4].options.headers['idempotency-key'],'follow-operation');
    assert.deepEqual(f.calls[4].body,{username:'target.name'});
  }
});
test('Studio self-follow is rejected before connection',async t=>{
  const f=await fixture(t);
  await assert.rejects(runAccountAction(f.account,{action:'follow',key:'self-operation',username:f.account.username.toUpperCase()},f.root,f.fetcher));
  assert.equal(f.calls.length,0);
});
test('Studio lost follow response recovers its journal without a second follow write',async t=>{
  const f=await fixture(t,{lost:true});
  const result=await runAccountAction(f.account,{action:'follow',key:'follow-lost-operation',username:'target.name'},f.root,f.fetcher);
  assert.equal(result.operation.state,'uncertain');
  assert.equal(f.calls.filter(c=>c.route==='follow').length,1);
  assert.equal(f.calls.at(-1).route,'close');
});

test('cookie-only accounts run actions on demand and release their temporary service',async t=>{
  const f=await fixture(t),{LocalVault}=require('../tools/epic-signup/local-vault.cjs'),dir=path.join(f.root,f.account.id,'saved-session'),v=new LocalVault(dir);v.data.accounts[0].port=null;v.save();let opened=0,closed=0;
  const result=await runAccountAction(f.account,{action:'check'},f.root,f.fetcher,{openOnDemand:async(account,directory)=>{opened++;assert.equal(account.id,f.account.id);assert.equal(directory,path.join(f.root,f.account.id));return {port:4116,close:async()=>{closed++}}}});
  assert.equal(opened,1);assert.equal(closed,1);assert.equal(result.identity.username,f.account.username);assert.equal(result.session.serviceConfigured,false);assert.equal(result.session.apiUrl,null);
});
test('on-demand service closes after a verification failure and never submits a write',async t=>{
 const f=await fixture(t,{proof:{verifiedIdentity:'wrong.account'}}),{LocalVault}=require('../tools/epic-signup/local-vault.cjs'),v=new LocalVault(path.join(f.root,f.account.id,'saved-session'));v.data.accounts[0].port=null;v.save();let closed=0;
 await assert.rejects(runAccountAction(f.account,{action:'bio',key:'temporary-proof',bio:'x'},f.root,f.fetcher,{openOnDemand:async()=>({port:4116,close:async()=>{closed++}})}));assert.equal(closed,1);assert.ok(!f.calls.some(c=>c.options.method==='PATCH'));
});
test('temporary HTTP endpoint preserves refreshed cookies and clears its dead port on close',async t=>{
 const {openOnDemandApi}=require('../tools/instagram-signup/on-demand-api.cjs'),{LocalVault}=require('../tools/epic-signup/local-vault.cjs');const f=await fixture(t),directory=path.join(f.root,f.account.id);let closed=0;
 const endpoint=await openOnDemandApi(f.account,directory,{factory:({port,backend})=>{assert.equal(backend,'http');const v=new LocalVault(path.join(directory,'saved-session'));v.data.accounts[0].port=port;v.data.accounts[0].storageState.cookies[0].value='refreshed-private-cookie';v.save();return {app:(_req,res)=>res.end('fixture'),driver:{close:async()=>{closed++}}}}});
 const response=await fetch('http://127.0.0.1:'+endpoint.port);assert.equal(await response.text(),'fixture');await endpoint.close();await endpoint.close();assert.equal(closed,1);const saved=new LocalVault(path.join(directory,'saved-session')).data.accounts[0];assert.equal(saved.port,null);assert.equal(saved.storageState.cookies[0].value,'refreshed-private-cookie');await assert.rejects(fetch('http://127.0.0.1:'+endpoint.port));
});

test('follow-history live check reads the selected relationship without a follow mutation',async t=>{
 const f=await fixture(t,{handle:(route,body)=>route==='follows/check'?{ok:true,json:async()=>({ok:true,result:{username:body.username,state:'following',verified:true}})}:null});
 const result=await runAccountAction(f.account,{action:'follow-status',key:'read-follow-status',username:'target.name'},f.root,f.fetcher);
 assert.equal(result.relationship.state,'following');assert.deepEqual(f.calls.map(c=>c.route),['account','close','login','diagnostic','follows/check','close']);assert.ok(!f.calls.some(c=>c.route==='follow'||c.route==='unfollow'));
});
