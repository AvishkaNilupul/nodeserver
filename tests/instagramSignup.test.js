const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http'), vm = require('vm');
const {createApp, validSettings} = require('../tools/instagram-signup/local-app.cjs');
const {LocalVault} = require('../tools/epic-signup/local-vault.cjs');
const {confirmationCode, createMail, expiredGrant} = require('../tools/instagram-signup/mail.cjs');
const {completionEvidence} = require('../tools/instagram-signup/completion.cjs');
const SETTINGS = {password:'test-only-password', birthDate:'2001-04-05', fullName:'Test Studio', usernamePrefix:'test.studio', country:'US', autoSubmit:true,saveCookies:false};
const PROXY = {host:'rp.scrapegw.com', port:6060, scheme:'http', username:'test-user', password:'proxy-test-secret',
  location:{ip:'203.0.113.12', country:'US', city:'Example'}, expiresAt:new Date(Date.now()+600000).toISOString()};
async function harness(t, overrides = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'instagram-test-'));
  const result = createApp({dataDir:directory, port:4114, prepare:async()=>PROXY, ...overrides});
  const server = result.app.listen(0, '127.0.0.1'); await new Promise(resolve=>server.once('listening',resolve));
  t.after(()=>{server.close(); fs.rmSync(directory,{recursive:true,force:true});});
  function request(route, body, headers = {}) {
    return new Promise((resolve,reject)=>{
      const req = http.request({host:'127.0.0.1', port:server.address().port, path:route, method:body===undefined?'GET':'POST',
        headers:{Host:'127.0.0.1:4114','X-Local-Token':result.token,'Content-Type':'application/json',...headers}},res=>{
        let text=''; res.on('data',chunk=>text+=chunk); res.on('end',()=>{let data;try{data=JSON.parse(text);}catch{} resolve({status:res.statusCode,data,text});});
      }); req.on('error',reject); req.end(body===undefined?undefined:JSON.stringify(body));
    });
  }
  async function ticket(country = 'US') {const {data} = await request('/api/proxy/prepare',{country});return {ticket:data.ticket,browserLocation:{country:'US',ip:PROXY.location.ip}};}
  return {...result, directory, request, ticket};
}
test('Instagram code reader rejects stale, forged, login and password-reset mail',()=>{
  const now=Date.parse('2026-12-08T01:30:00Z'), since='2026-12-08T01:20:00Z';
  const message={from:{emailAddress:{address:'security@mail.instagram.com'}},subject:'002971 is your Instagram code',receivedDateTime:'2026-12-08T01:25:45Z',body:'Confirmation code 002971'};
  assert.equal(confirmationCode([message],since,now).code,'002971');
  for(const change of [{receivedDateTime:'2026-12-08T00:59:00Z'},{receivedDateTime:'2026-12-08T02:00:00Z'},
    {from:{emailAddress:{address:'security@mail.instagram.com.attacker.test'}}},{subject:'Your Instagram login code'},
    {subject:'Reset password confirmation'},{subject:'Unrelated message'}]) assert.equal(confirmationCode([{...message,...change}],since,now),null);
  assert.equal(confirmationCode([message],'invalid',now),null);
});
test('settings retain signup preferences and exclude the separately generated account identity',()=>{
  const saved=validSettings({...SETTINGS,signerMode:'http'});
  assert.deepEqual(Object.keys(saved).sort(),['autoSubmit','country','saveCookies','signerMode']);
  assert.equal(saved.country,SETTINGS.country);assert.equal(saved.signerMode,'http');
  assert.equal(validSettings({signerMode:'http'},{country:'SG',autoSubmit:false,saveCookies:false}).autoSubmit,false);
  assert.equal(validSettings({signerMode:'http'},{country:'SG',saveCookies:false}).saveCookies,false);
  assert.throws(()=>validSettings({...SETTINGS,country:'ZZ'}));
});
test('completion requires confirmed email and the expected signed-in identity, not generic feed words', () => {
  const proof = {url:'https://www.instagram.com/', username:'example.person', fullName:'Example Person',
    body:'example.person\nExample Person\nSwitch\nSuggested for you\nMessages', verificationSubmitted:true};
  assert.equal(completionEvidence(proof).source, 'instagram-home-feed');
  for (const change of [{verificationSubmitted:false}, {username:'someone.else'}, {fullName:'Someone Else'},
    {body:'Suggested for you\nSee all\nSwitch\nMessages'}, {url:'https://www.instagram.com/accounts/suspended/'},
    {url:'https://www.instagram.com.attacker.test/'}, {url:'https://www.instagram.com/accounts/emailsignup/'},
    {body:proof.body+'\nConfirm you’re human'}]) assert.equal(completionEvidence({...proof,...change}),null);
  assert.equal(completionEvidence({...proof,url:'https://www.instagram.com/example.person/',body:'example.person\nEdit profile'}).source,'instagram-own-profile');
  assert.equal(completionEvidence({...proof,url:'https://www.instagram.com/someone.else/'}),null);
  assert.equal(completionEvidence({...proof,url:'https://www.instagram.com/accounts/edit/',body:'Edit profile'}),null);
});
test('saved completion recovers the actual signer username and saves credentials before retryable cloud finalization', async t => {
  let completed=0;
  const h=await harness(t,{mail:{status:async()=>({authority:'cloud'}),complete:async session=>{
    completed++; assert.equal(session.username,'leowalker.50'); if(completed===1)throw Error('offline');
  }}});
  const session={...SETTINGS,id:'00000000-0000-4000-8000-000000000001',username:'example_abc123',fullName:'Example Person',email:'held@example.test',
    source:'instagram-puppeteer',status:'reserved',stage:'debug-capture',createdAt:'2026-12-08T06:41:59.554Z',verificationSubmitted:true,proxy:PROXY};
  h.vault.data.sessions.push(session); h.vault.save();
  const directory=path.join(h.directory,'profiles',session.id,'diagnostic');fs.mkdirSync(directory,{recursive:true});
  const capture={url:'https://www.instagram.com/',ts:'2026-12-08T06:43:19.636Z',bodyText:'leowalker.50\nExample Person\nSwitch\nSuggested for you\nMessages'};
  const route='/api/session/'+session.id+'/recover';
  assert.equal((await h.request(route,{})).status,409); assert.equal(h.vault.data.accounts.length,0);
  fs.writeFileSync(path.join(directory,'post-confirm-1000.json'),JSON.stringify({...capture,bodyText:'wrong.person\nExample Person\nSwitch\nMessages'}));
  assert.equal((await h.request(route,{})).status,409); assert.equal(h.vault.data.accounts.length,0);
  fs.writeFileSync(path.join(directory,'post-confirm-2000.json'),JSON.stringify(capture));
  assert.equal((await h.request(route,{}, {'X-Local-Token':'bad'})).status,403);
  assert.equal((await h.request(route,{})).status,503);
  const account=new LocalVault(h.directory).data.accounts[0];
  assert.equal(account.username,'leowalker.50');assert.equal(account.requestedUsername,'example_abc123');assert.equal(account.password,SETTINGS.password);
  assert.equal(account.status,'created');assert.equal(account.mailPending,true);assert.equal(account.proxy,undefined);
  assert.equal(account.completedAt,capture.ts);assert.equal(account.completionEvidence.observedAt,capture.ts);
  assert.equal((await h.request(route,{})).status,200);assert.equal(completed,2);
  assert.equal(h.vault.data.accounts.length,1);assert.equal(h.vault.data.accounts[0].mailPending,false);
  const state=(await h.request('/api/state')).data;
  assert.equal(state.active,null);assert.equal(state.history.length,1);assert.equal(state.history[0].username,'leowalker.50');assert.equal(state.history[0].password,undefined);
});
test('signer persists its chosen identity before completion and automatically saves a completed account',async t=>{
  let observedEarly=false, completed=0, chosenPassword;
  const h=await harness(t,{mail:{status:async()=>({authority:'cloud'}),reserve:async()=>({email:'test@example.test'}),
    complete:async s=>{assert.equal(s.username,'actual.person');completed++;}},signer:async({callbacks,identity})=>{
      chosenPassword=identity.password;
      await callbacks.onStage('opening',{username:'actual.person',fullName:'Actual Person'});
      observedEarly=h.vault.data.sessions[0].username==='actual.person';
      await callbacks.onStage('confirming');await callbacks.onStage('created',{username:'actual.person',source:'instagram-home-feed'});
      return {finalStage:'created'};
    }});
  await h.request('/api/settings',{...SETTINGS,signerMode:'puppeteer'});
  assert.equal((await h.request('/api/signer/start',{})).status,200);
  for(let i=0;i<30 && !completed;i++)await new Promise(r=>setTimeout(r,10));
  assert.equal(observedEarly,true);assert.equal(completed,1);
  const account=new LocalVault(h.directory).data.accounts[0];
  assert.equal(account.username,'actual.person');assert.equal(account.fullName,'Actual Person');assert.equal(account.password,chosenPassword);assert.notEqual(account.password,SETTINGS.password);
  assert.equal(account.completionEvidence.source,'instagram-home-feed');assert.equal(account.mailPending,false);
});
test('mail preflight skips only a proven expired grant and reads the replacement before returning it',async t=>{
  let picks=0, reads=0, marked=0;
  const server=http.createServer((req,res)=>{
    let body='';req.on('data',c=>body+=c);req.on('end',()=>{
      res.setHeader('Content-Type','application/json');
      if(req.url==='/api/pool/capabilities')return res.end(JSON.stringify({authority:'cloud'}));
      if(req.url==='/api/pool/pick')return res.end(JSON.stringify({ok:true,email:++picks===1?'expired@example.test':'healthy@example.test'}));
      if(req.url.includes('/read?')){reads++;return res.end(JSON.stringify(req.url.includes('expired')?{ok:false,error:'AADSTS70000: grant is expired. The user must sign in again.'}:{ok:true,messages:[]}));}
      if(req.url==='/api/pool/release'){const data=JSON.parse(body);assert.equal(data.status,'fail');assert.equal(data.for,'instagram');marked++;return res.end('{"ok":true}');}
      res.writeHead(404);res.end('{}');
    });
  }).listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));t.after(()=>server.close());
  const result=await createMail('http://127.0.0.1:'+server.address().port).reserve();
  assert.equal(result.email,'healthy@example.test');assert.equal(result.rejected[0].reason,'expired-mail-grant');
  assert.equal(picks,2);assert.equal(reads,2);assert.equal(marked,1);
  assert.equal(expiredGrant('AADSTS70000: scope consent missing'),false);
  assert.equal(expiredGrant('Server temporarily unavailable'),false);
});
test('expired mail during verification preserves the active attempt and records its actual blocker',async t=>{
  const h=await harness(t,{mail:{status:async()=>({authority:'cloud'}),reserve:async()=>'test@outlook.com',verify:async()=>{const error=Error('expired');error.code='EXPIRED_MAIL_GRANT';throw error;}}});
  await h.request('/api/settings',SETTINGS);const {session}=(await h.request('/api/start',await h.ticket())).data;
  assert.equal((await h.request('/api/session/'+session.id+'/verification',{})).status,503);
  assert.equal(h.vault.data.sessions[0].mailIssue.code,'expired-mail-grant');
  assert.equal(h.vault.data.sessions[0].stage,'mail-unavailable');
  assert.equal(h.vault.data.accounts.length,0);
});
test('signup validates browser proof before atomic mail allocation and resumes the same identity',async t=>{
  let picks=0, finishes=0;
  const mail={status:async()=>({authority:'cloud',eligible:3}),reserve:async()=>{picks++;await new Promise(r=>setTimeout(r,20));return 'test@outlook.com';},
    verify:async()=>({code:'123456'}),complete:async()=>{finishes++;if(finishes===1)throw Error('temporary cloud failure');}};
  const h=await harness(t,{mail}), {request,ticket,vault}=h;
  assert.equal((await request('/api/state',undefined,{'X-Local-Token':'bad'})).status,403);
  assert.equal((await request('/api/state',undefined,{Host:'attacker.test'})).status,403);
  assert.equal((await request('/api/settings',SETTINGS,{Origin:'https://attacker.test'})).status,403);
  assert.equal((await request('/api/settings',SETTINGS)).status,200);
  assert.equal((await request('/api/start',{})).status,503);assert.equal(picks,0);
  const wrong=await ticket();wrong.browserLocation.ip='203.0.113.99';
  assert.equal((await request('/api/start',wrong)).status,503);assert.equal(picks,0);
  const first=await ticket(), second=await ticket();
  const results=await Promise.all([request('/api/start',first),request('/api/start',second)]);
  assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);assert.equal(picks,1);
  const session=results.find(r=>r.status===200).data.session;
  assert.equal((await request('/api/start',await ticket())).status,409);
  const resumed=(await request('/api/resume',await ticket())).data.session;
  assert.equal(resumed.email,session.email);assert.equal(resumed.username,session.username);assert.equal(resumed.password,session.password);assert.equal(picks,1);
  assert.equal(resumed.proxyHistory.length,2);
  const state=await request('/api/state');assert.ok(!state.text.includes(SETTINGS.password));assert.ok(!state.text.includes(PROXY.password));
  assert.equal(state.data.active.creationLocation.ip,PROXY.location.ip);
  const url='/api/session/'+session.id;
  assert.equal((await request(url+'/complete',{evidence:{source:'instagram-own-profile',username:'different',emailVerified:true}})).status,400);
  assert.equal(vault.data.accounts.length,0);
  const evidence={source:'instagram-own-profile',username:session.username,emailVerified:true};
  assert.equal((await request(url+'/complete',{evidence})).status,503);
  assert.equal(vault.data.accounts.length,1);assert.equal(vault.data.accounts[0].mailPending,true);
  assert.equal((await request(url+'/complete',{evidence})).status,200);assert.equal(vault.data.accounts.length,1);assert.equal(finishes,2);
  assert.equal(vault.data.accounts[0].mailPending,false);assert.equal(vault.data.accounts[0].proxy,undefined);
  const saved=fs.readFileSync(path.join(h.directory,'accounts.vault'),'utf8');assert.ok(!saved.includes(SETTINGS.password));assert.ok(!saved.includes('test@outlook.com'));
  const reloaded=new LocalVault(h.directory);assert.equal(reloaded.data.accounts[0].password,session.password);assert.notEqual(session.password,SETTINGS.password);
  assert.equal((await request('/api/accounts/'+session.id+'/reveal',{})).data.account.password,session.password);
  assert.equal((await request('/api/accounts/'+session.id+'/reveal',{}, {'X-Local-Token':'bad'})).status,403);
});
test('an ambiguous mail-allocation failure blocks another reservation across service restarts',async t=>{
  let picks=0;
  const mail={status:async()=>({authority:'cloud'}),reserve:async()=>{picks++;throw Error('response lost');}};
  const h=await harness(t,{mail});await h.request('/api/settings',SETTINGS);
  assert.equal((await h.request('/api/start',await h.ticket())).status,503);
  assert.equal(h.vault.data.sessions[0].allocationUncertain,true);
  assert.equal((await h.request('/api/start',await h.ticket())).status,409);assert.equal(picks,1);
  assert.equal((await h.request('/api/resume',await h.ticket())).status,409);
  assert.equal(new LocalVault(h.directory).data.sessions[0].allocationUncertain,true);
});
test('a known reserved inbox is retained when its subsequent readability check fails',async t=>{
  const h=await harness(t,{mail:{status:async()=>({authority:'cloud'}),reserve:async()=>{throw Object.assign(Error('read offline'),{reservedEmail:'held@example.test',mailboxChecks:[]});}}});
  await h.request('/api/settings',SETTINGS);assert.equal((await h.request('/api/start',await h.ticket())).status,503);
  assert.equal(h.vault.data.sessions[0].email,'held@example.test');assert.equal(h.vault.data.sessions[0].allocationUncertain,true);
  assert.equal((await h.request('/api/start',await h.ticket())).status,409);
});
test('interrupted history is preserved and restoration cannot overtake another active signup',async t=>{
  let picks=0;
  const h=await harness(t,{mail:{status:async()=>({authority:'cloud'}),reserve:async()=>`test${++picks}@outlook.com`}});
  await h.request('/api/settings',SETTINGS);
  const first=(await h.request('/api/start',await h.ticket())).data.session;
  await h.request('/api/session/'+first.id+'/park',{});
  const second=(await h.request('/api/start',await h.ticket())).data.session;
  assert.equal((await h.request('/api/session/'+first.id+'/restore',{})).status,409);
  await h.request('/api/session/'+second.id+'/park',{});
  assert.equal((await h.request('/api/session/'+first.id+'/restore',{})).status,200);
  assert.equal((await h.request('/api/state')).data.history.length,2);
});
test('extension isolates account credentials and never responds to website authentication with proxy secrets',async()=>{
  let listener, authListener;const state={active:{session:{id:'example',username:'test.studio_123',password:'account-secret'},
    proxy:{host:'proxy.test',port:6060,username:'proxy-user',password:'proxy-secret'},tabId:7,windowId:1}};
  const event=()=>({addListener(){}});
  const chrome={runtime:{id:'extension-id',onMessage:{addListener:f=>listener=f}},storage:{session:{get:async()=>state}},
    action:{onClicked:event()},windows:{onRemoved:event()},alarms:{create(){},onAlarm:event()},
    webRequest:{onAuthRequired:{addListener:f=>authListener=f},onCompleted:event(),onErrorOccurred:event()}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../extension/instagram-signup/background.js'),'utf8'),{chrome,URL,Set,Map,AbortSignal});
  const send=sender=>new Promise(resolve=>listener({type:'identity'},sender,resolve));
  for(const sender of [{id:'extension-id',frameId:0,tab:{id:8},url:'https://www.instagram.com/'},
    {id:'extension-id',frameId:0,tab:{id:7},url:'https://attacker.test/'},
    {id:'extension-id',frameId:1,tab:{id:7},url:'https://www.instagram.com/'}])assert.equal((await send(sender)).ok,false);
  const identity=await send({id:'extension-id',frameId:0,tab:{id:7},url:'https://www.instagram.com/accounts/emailsignup/'});
  assert.equal(identity.identity.password,'account-secret');assert.equal(identity.identity.proxy,undefined);
  const auth=details=>new Promise(resolve=>authListener(details,resolve));
  assert.equal((await auth({isProxy:false,tabId:7,challenger:{host:'proxy.test',port:6060}})).authCredentials,undefined);
  assert.equal((await auth({isProxy:true,tabId:8,challenger:{host:'proxy.test',port:6060}})).authCredentials,undefined);
  assert.equal((await auth({isProxy:true,tabId:7,challenger:{host:'attacker.test',port:6060}})).authCredentials,undefined);
  assert.equal((await auth({requestId:'one',isProxy:true,tabId:7,challenger:{host:'proxy.test',port:6060}})).authCredentials.password,'proxy-secret');
});

test('account details expose only encrypted-session metadata and reject connect without local authentication', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'instagram-sessions-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const app = await harness(t, {apiSessionRoot:root, mail:{status:async()=>({authority:'fixture'})}});
  const account = {id:'saved-account', username:'test.first', status:'created'};
  app.vault.data.accounts.push(account);
  const {saveSession} = require('../tools/instagram-api/session.cjs');
  await saveSession({account, dataDir:path.join(root,account.id), apiPort:4116, state:'ready', identity:account.username,
    context:{storageState:async()=>({cookies:[{name:'sessionid',domain:'.instagram.com',value:'never-expose-cookie',expires:-1}],origins:[]})}});
  const result = await app.request('/api/state');
  assert.equal(result.data.history[0].apiSession.apiUrl,'http://127.0.0.1:4116');
  assert.equal(result.data.history[0].apiSession.encrypted,true);
  assert.ok(!result.text.includes('never-expose-cookie'));
  const revealed = await app.request('/api/accounts/saved-account/reveal',{});
  assert.ok(!revealed.text.includes('never-expose-cookie'));
  assert.equal((await app.request('/api/accounts/saved-account/api-connect',{}, {'X-Local-Token':'wrong'})).status,403);
  assert.equal((await app.request('/api/accounts/missing/api-connect',{})).status,404);
});

test('Studio publishing routes require local authentication and a created account before parsing an action', async t => {
  const h = await harness(t,{mail:{status:async()=>({authority:'fixture'})}});
  h.vault.data.accounts.push({id:'working',username:'example.working',status:'created'},{id:'retired',username:'example.retired',status:'dead'});
  assert.equal((await h.request('/api/accounts/working/actions',{action:'check'},{'X-Local-Token':'wrong'})).status,403);
  assert.equal((await h.request('/api/accounts/retired/actions',{action:'check'})).status,404);
  assert.equal((await h.request('/api/accounts/working/actions',{action:'unsupported'})).status,400);
});
test('suspended accounts remain in history without blocking signup or allowing live account actions',async t=>{const h=await harness(t,{mail:{status:async()=>({authority:'cloud'})}});const a={id:'suspended-fixture',username:'fixture.suspended',status:'suspended',stage:'suspended'};h.vault.data.sessions.push({...a});h.vault.data.accounts.push({...a});h.vault.save();assert.equal((await h.request('/api/signup-status')).data.active,null);const s=(await h.request('/api/state')).data;assert.equal(s.history.length,1);assert.equal(s.history[0].status,'suspended');assert.equal((await h.request('/api/accounts/'+a.id+'/api-connect',{})).status,404);assert.equal((await h.request('/api/accounts/'+a.id+'/actions',{action:'check'})).status,404);});
