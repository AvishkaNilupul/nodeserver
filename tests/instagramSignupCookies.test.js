const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const vm = require('vm');
const {createApp, validSettings} = require('../tools/instagram-signup/local-app.cjs');
const {captureCreatedSession} = require('../tools/instagram-signup/puppeteer-signer.cjs');
const {saveSignupSession, saveSession, readSession, metadata} = require('../tools/instagram-api/session.cjs');
const {LocalVault} = require('../tools/epic-signup/local-vault.cjs');
const SETTINGS = {password:'fixture-password',birthDate:'2001-04-05',fullName:'Fixture Person',usernamePrefix:'fixture',country:'SG',autoSubmit:true,signerMode:'puppeteer'};
const STORAGE = {cookies:[{name:'sessionid',value:'synthetic-session-secret',domain:'.instagram.com',path:'/',expires:-1,httpOnly:true,secure:true,sameSite:'None'},
  {name:'ds_user_id',value:'12345',domain:'.instagram.com',path:'/',expires:-1},
  {name:'foreign',value:'other-site-secret',domain:'.example.com',path:'/',expires:-1}],
  origins:[{origin:'https://www.instagram.com',localStorage:[{name:'fixture',value:'synthetic-local-state'}]},
    {origin:'https://example.com',localStorage:[{name:'foreign',value:'other-site-state'}]}]};
function temporary(t) {const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ig-signup-cookies-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;}
function account() {return {id:'fixture-created-id',username:'fixture.person',status:'created',requestedCountry:'SG',
  completionEvidence:{source:'instagram-home-feed',username:'fixture.person',observedAt:new Date().toISOString()}};}
async function harness(t, {saveCookies=true, storageState=STORAGE, cloudFails=false, stage='created'}={}) {
  const root=temporary(t),apiRoot=path.join(root,'api'),dataDir=path.join(root,'maker');let mailFinishes=0,keepBrowserOpen;
  const app=createApp({dataDir,apiSessionRoot:apiRoot,prepare:async()=>({host:'fixture-proxy',port:8080,scheme:'http',location:{country:'SG',ip:'203.0.113.1'}}),
    mail:{status:async()=>({authority:'cloud'}),reserve:async()=>({email:'fixture@example.test'}),complete:async()=>{mailFinishes++;if(cloudFails)throw Error('cloud unavailable');}},
    signer:async({identity,callbacks})=>{
      await callbacks.onStage('opening',{username:'fixture.person',fullName:'Fixture Person'});
      await callbacks.onStage('confirming');
      if(stage==='created')keepBrowserOpen=await captureCreatedSession({storageState:async()=>storageState},identity,{source:'instagram-home-feed',username:identity.username},callbacks.onStage);
      else await callbacks.onStage(stage);
      return {finalStage:stage};
    }});
  const listener=app.app.listen(0,'127.0.0.1');await new Promise(r=>listener.once('listening',r));t.after(()=>listener.close());
  const request=(route,body)=>new Promise((resolve,reject)=>{
    const req=http.request({host:'127.0.0.1',port:listener.address().port,path:route,method:body===undefined?'GET':'POST',
      headers:{Host:'127.0.0.1:4114','X-Local-Token':app.token,'Content-Type':'application/json'}},res=>{
      let text='';res.on('data',c=>text+=c);res.on('end',()=>resolve({status:res.statusCode,data:JSON.parse(text)}));
    });req.on('error',reject);req.end(body===undefined?undefined:JSON.stringify(body));
  });
  await request('/api/settings',{...SETTINGS,saveCookies});await request('/api/signer/start',{});
  for(let i=0;i<100;i++){if(!(await request('/api/signer/running')).data.running.length)break;await new Promise(r=>setTimeout(r,5));}
  return {...app,root,apiRoot,request,get mailFinishes(){return mailFinishes;},get keepBrowserOpen(){return keepBrowserOpen;}};
}
test('cookie saving defaults on, preserves a saved preference, and can be disabled',()=>{
  assert.equal(validSettings(SETTINGS).saveCookies,true);
  assert.equal(validSettings(SETTINGS,{saveCookies:false}).saveCookies,false);
  assert.equal(validSettings({...SETTINGS,saveCookies:false}).saveCookies,false);
});
test('signup cookie storage uses the existing encrypted format, excludes other sites, and has no fabricated API service',async t=>{
  const root=temporary(t),owner=account();const saved=await saveSignupSession(owner,STORAGE,root);
  assert.equal(saved.encrypted,true);assert.equal(saved.cookieCount,2);assert.equal(saved.apiUrl,null);assert.equal(saved.serviceConfigured,false);
  const dir=path.join(root,owner.id),record=readSession(dir,owner);
  assert.equal(record.storageState.cookies[0].value,'synthetic-session-secret');assert.equal(record.storageState.cookies[0].httpOnly,true);
  assert.equal(record.storageState.origins.length,1);assert.equal(record.storageState.origins[0].origin,'https://www.instagram.com');
  assert.ok(!fs.readFileSync(path.join(dir,'saved-session/accounts.vault'),'utf8').includes('synthetic-session-secret'));
  assert.ok(!JSON.stringify(metadata(record)).includes('synthetic-session-secret'));
  assert.equal(fs.statSync(path.join(dir,'saved-session/vault.key')).mode&0o777,0o600);
  await assert.rejects(saveSignupSession({...owner,status:'parked'},STORAGE,root));
  await assert.rejects(saveSignupSession({...owner,completionEvidence:{username:'wrong'}},STORAGE,root));
  await assert.rejects(saveSignupSession(owner,{cookies:[{...STORAGE.cookies[0],expires:1}],origins:[]},root));
});
test('new signup snapshot retains an existing configured API port',async t=>{
  const root=temporary(t),owner=account(),dataDir=path.join(root,owner.id);
  await saveSession({account:owner,dataDir,apiPort:5501,backend:'http',identity:owner.username,state:'ready',context:{storageState:async()=>STORAGE}});
  const saved=await saveSignupSession(owner,STORAGE,root);assert.equal(saved.apiUrl,'http://127.0.0.1:5501');assert.equal(saved.serviceConfigured,true);
});
test('successful signup saves cookies before browser close, even when cloud finalization fails',async t=>{
  const h=await harness(t,{cloudFails:true});const owner=h.vault.data.accounts[0];
  assert.equal(owner.status,'created');assert.equal(owner.cookieSave.status,'saved');assert.equal(owner.mailPending,true);
  assert.equal(h.keepBrowserOpen,false);assert.equal(h.mailFinishes,1);
  const persisted=new LocalVault(path.join(h.root,'maker')).data.accounts[0];assert.equal(persisted.cookieSave.status,'saved');
  const saved=readSession(path.join(h.apiRoot,owner.id),owner);assert.equal(saved.storageState.cookies[0].value,'synthetic-session-secret');
  const state=(await h.request('/api/state')).data;assert.equal(state.history[0].apiSession.cookieCount,2);
  assert.ok(!JSON.stringify(state).includes('synthetic-session-secret'));assert.ok(!JSON.stringify(state).includes('synthetic-local-state'));
  const reveal=(await h.request('/api/accounts/'+owner.id+'/reveal',{})).data;assert.ok(!JSON.stringify(reveal).includes('synthetic-session-secret'));
});
test('disabled cookie option never reads browser storage or creates a saved cookie vault',async t=>{
  let reads=0;await captureCreatedSession({storageState:async()=>{reads++;return STORAGE;}},{saveCookies:false},{username:'fixture.person'},async()=>({cookiesSaved:true}));
  assert.equal(reads,0);const h=await harness(t,{saveCookies:false});assert.equal(h.vault.data.accounts[0].cookieSave.status,'disabled');
  assert.equal(fs.existsSync(h.apiRoot),false);assert.equal(h.keepBrowserOpen,false);
});
test('missing cookies preserve the completed account and keep its browser open with an explicit failure status',async t=>{
  const h=await harness(t,{storageState:{cookies:[],origins:[]}});const owner=h.vault.data.accounts[0];
  assert.equal(owner.status,'created');assert.equal(owner.cookieSave.status,'failed');assert.equal(h.keepBrowserOpen,true);assert.equal(h.mailFinishes,1);
  assert.equal(fs.existsSync(path.join(h.apiRoot,owner.id,'saved-session/accounts.vault')),false);
});
test('a checkpoint never saves authenticated cookies as a completed account',async t=>{
  const h=await harness(t,{stage:'challenge'});assert.equal(h.vault.data.accounts.length,0);assert.equal(fs.existsSync(h.apiRoot),false);assert.equal(h.mailFinishes,0);
});
test('extension completion reads only the assigned private cookie store and sends cookies to the authenticated local saver',async()=>{
  const state={localToken:'fixture-token',active:{session:{id:'fixture-created-id',username:'fixture.person',saveCookies:true},
    tabId:7,windowId:8,verificationSubmitted:true}};let listener,submitted,closed=false;
  const event=()=>({addListener(){}});
  const chrome={runtime:{id:'fixture-extension',onMessage:{addListener:f=>listener=f}},
    storage:{session:{get:async keys=>Object.fromEntries((Array.isArray(keys)?keys:[keys]).map(k=>[k,state[k]])),
      set:async value=>Object.assign(state,value),remove:async keys=>{for(const key of keys)delete state[key];}}},
    cookies:{getAllCookieStores:async()=>[{id:'normal',tabIds:[9]},{id:'private',tabIds:[7]}],getAll:async args=>{
      assert.equal(args.storeId,'private');assert.equal(args.domain,'instagram.com');
      return [{name:'sessionid',value:'synthetic-session-secret',domain:'.instagram.com',path:'/',session:true,httpOnly:true,secure:true,sameSite:'no_restriction'},
        {name:'foreign',value:'other-site-secret',domain:'.example.com',path:'/'}];}},
    windows:{remove:async id=>{assert.equal(id,8);closed=true;},onRemoved:event()},proxy:{settings:{clear:async()=>{}}},
    action:{onClicked:event()},alarms:{create(){},onAlarm:event()},webRequest:{onAuthRequired:event(),onCompleted:event(),onErrorOccurred:event()}};
  const fetcher=async(url,options)=>{assert.equal(url,'http://127.0.0.1:4114/api/session/fixture-created-id/complete');
    assert.equal(options.headers['X-Local-Token'],'fixture-token');submitted=JSON.parse(options.body);return {ok:true,status:200,json:async()=>({ok:true})};};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../extension/instagram-signup/background.js'),'utf8'),{chrome,fetch:fetcher,AbortSignal,URL,Set,Map});
  const response=await new Promise(resolve=>listener({type:'complete',username:'fixture.person'},
    {id:'fixture-extension',frameId:0,tab:{id:7},url:'https://www.instagram.com/fixture.person/'},resolve));
  assert.equal(response.ok,true);assert.equal(closed,true);assert.equal(submitted.storageState.cookies.length,1);
  assert.equal(submitted.storageState.cookies[0].httpOnly,true);assert.equal(submitted.storageState.cookies[0].sameSite,'None');
  assert.equal(submitted.storageState.cookies[0].expires,-1);
});
