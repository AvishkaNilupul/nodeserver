const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createReader } = require('../utils/outlookMailbox');
const account = {email:'fixture@outlook.com',clientId:'fixture-client',refreshToken:'fixture-refresh'};
const mismatch = async () => { throw Error('AADSTS70000: unauthorized scope'); };
const receipt = new Date('2026-12-20T06:00:00Z');
const source = Buffer.from('From: =?UTF-8?B?U09PUA==?= <notice@sooplive.com>\r\nSubject: =?UTF-8?B?VmVyaWZ5?=\r\nDate: Mon, 1 Jan 2001 00:00:00 +0000\r\nMIME-Version: 1.0\r\nContent-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n<p>Verification code: <b>829341</b></p><a href="https://sooplive.com/verify?id=fixture">Verify</a>');
function setup({headers, messageSource=source, tokenScope='https://outlook.office.com/IMAP.AccessAsUser.All', ...options}={}) {
  const calls = [], clients = [];
  class Client extends EventEmitter {
    constructor(config){ super();this.config=config;clients.push(this); }
    async connect(){calls.push('connect');}
    async mailboxOpen(name, opts){calls.push({name,...opts});return {exists:3,uidValidity:47n};}
    async *fetch(range,query,opts){calls.push({range,query,opts});for(const h of headers||[{uid:9,size:source.length,flags:new Set(),internalDate:receipt,envelope:{from:[{address:'notice@sooplive.com'}]}}])yield h;}
    async fetchOne(uid,query,opts){calls.push({uid,query,opts});return {source:messageSource};}
    close(){calls.push('close');}
  }
  const requests=[];
  const reader=createReader({Client,request:async(url,opts)=>{requests.push({url,opts});return {ok:true,json:async()=>({access_token:'fixture-access',scope:tokenScope,expires_in:3600})};},...options});
  return {reader,calls,clients,requests};
}

test('Graph succeeds without opening IMAP or refreshing extra permissions',async()=>{
 const s=setup(),messages=[{id:'graph-fixture'}];assert.deepEqual(await s.reader.read(account,async()=>messages),{via:'graph',messages});assert.equal(s.clients.length,0);assert.equal(s.requests.length,0);
});
test('IMAP scope fallback preserves MIME text, links, sender, receipt time and read flags',async()=>{
 const s=setup();const result=await s.reader.read(account,mismatch,{top:50});assert.equal(result.via,'imap');assert.equal(result.messages.length,1);
 const m=result.messages[0];assert.equal(m.id,'imap:47:9');assert.equal(m.subject,'Verify');assert.equal(m.from.emailAddress.address,'notice@sooplive.com');assert.equal(m.receivedDateTime,receipt.toISOString());assert.equal(m.isRead,false);assert.match(m.body.content,/829341/);assert.match(m.body.content,/https:\/\/sooplive.com\/verify\?id=fixture/);
 const body=new URLSearchParams(s.requests[0].opts.body);assert.equal(body.get('scope'),null);assert.equal(body.get('refresh_token'),'fixture-refresh');assert.equal(s.clients[0].config.logger,false);assert.equal(s.clients[0].config.auth.accessToken,'fixture-access');assert.deepEqual(s.calls.find(c=>c.name==='INBOX'),{name:'INBOX',readOnly:true});assert.ok(s.calls.some(c=>c.uid===9&&c.query.source===true&&c.opts.uid));assert.equal(s.calls.at(-1),'close');
 await s.reader.read(account,()=>{throw Error('cached IMAP must not call Graph');},{checkOnly:true});assert.equal(s.requests.length,1);
});
test('Graph transport errors do not trigger another backend or grant request',async()=>{
 const s=setup();await assert.rejects(s.reader.read(account,async()=>{throw Error('network unavailable');}),/network unavailable/);assert.equal(s.requests.length,0);
});
test('missing IMAP permission fails without connecting',async()=>{
 const s=setup({tokenScope:'Mail.Read'});await assert.rejects(s.reader.read(account,mismatch),/permission unavailable/);assert.equal(s.clients.length,0);
});
test('buyer filtering rejects older and unrelated mail before fetching bodies',async()=>{
 const header=(uid,address,time)=>({uid,size:source.length,flags:new Set(),internalDate:new Date(time),envelope:{from:[{address}]}});
 const s=setup({headers:[header(1,'notice@sooplive.com','2026-12-01'),header(2,'private@example.test','2026-12-20'),header(3,'notice@sooplive.com','2026-12-20')]});
 const result=await s.reader.read(account,mismatch,{top:10,sinceIso:'2026-12-19T00:00:00Z',allowed:address=>address==='notice@sooplive.com'});assert.deepEqual(result.messages.map(m=>m.id),['imap:47:3']);assert.deepEqual(s.calls.filter(c=>c.uid).map(c=>c.uid),[3]);
});
test('stale UIDVALIDITY and forbidden sender cannot retrieve a buyer message',async()=>{
 const s=setup();await assert.rejects(s.reader.read(account,mismatch,{id:'imap:46:9'}),{code:'not_found'});assert.equal(s.calls.filter(c=>c.uid).length,0);
 await assert.rejects(s.reader.read(account,mismatch,{id:'imap:47:9',allowed:()=>false}),{code:'not_found'});assert.equal(s.calls.filter(c=>c.uid).length,0);
});
test('new credentials invalidate cached original-grant access tokens',async()=>{
 const s=setup();await s.reader.read(account,mismatch,{checkOnly:true});await s.reader.read({...account,refreshToken:'replacement-refresh'},mismatch,{checkOnly:true});assert.equal(s.requests.length,2);assert.equal(new URLSearchParams(s.requests[1].opts.body).get('refresh_token'),'replacement-refresh');
});
test('large bodies fail explicitly and the mailbox is always closed',async()=>{
 const s=setup({headers:[{uid:9,size:3*1024*1024,flags:new Set(),internalDate:receipt,envelope:{from:[{address:'notice@sooplive.com'}]}}]});await assert.rejects(s.reader.read(account,mismatch),/size limit/);assert.equal(s.calls.at(-1),'close');assert.equal(s.calls.filter(c=>c.uid).length,0);
});

test('timeout closes a stalled IMAP connection and releases its concurrency slot',async()=>{
 let closed=0;
 class Stalled extends EventEmitter {
  async connect(){return new Promise((resolve,reject)=>{this.reject=reject;});}
  close(){closed++;this.reject?.(Error('fixture connection closed'));}
 }
 const reader=createReader({Client:Stalled,timeoutMs:15,request:async()=>({ok:true,json:async()=>({access_token:'fixture',scope:'IMAP.AccessAsUser.All',expires_in:3600})})});
 await assert.rejects(reader.read(account,mismatch),/timed out/);assert.ok(closed>=1);
 await assert.rejects(reader.read(account,mismatch),/timed out/);
});

test('buyer HTTP routes keep bearer auth, Steam custody, cutoff and SOOP sender exclusion with IMAP',async t=>{
 const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http'),vm=require('node:vm');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'imap-buyer-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const file=path.join(dir,'accounts.txt'),usage=path.join(dir,'usage.json');fs.writeFileSync(file,'fixture@outlook.com|fixture-pass|fixture-refresh|fixture-client\n');fs.writeFileSync(usage,'{}');
 let server;const s=setup();const nativeHttp={...http,createServer:handler=>{server=http.createServer(handler);const listen=server.listen.bind(server);server.listen=(_port,host,cb)=>listen(0,host,cb);return server;}};
 const text=fs.readFileSync(path.join(__dirname,'../scripts/epic-mail-proxy.js'),'utf8');
 vm.runInNewContext(text,{require:name=>name==='http'?nativeHttp:name==='../utils/outlookMailbox'?{reader:s.reader}:require(name),__dirname:dir,process:{env:{EPIC_MAIL_PROXY_TOKEN:'fixture-bearer',EPIC_MAIL_PROXY_PORT:'0',EPIC_MAIL_PROXY_OUTLOOKS:file,EPIC_MAIL_PROXY_USAGE:usage}},console:{log(){},error(){}},Buffer,URL,URLSearchParams,Map,Date,AbortController,setTimeout,clearTimeout,fetch:async()=>({ok:false,status:400,text:async()=>JSON.stringify({error_description:'AADSTS70000: scope mismatch'})})});
 await new Promise(resolve=>server.once('listening',resolve));t.after(()=>server.close());const base='http://127.0.0.1:'+server.address().port;
 const post=(route,body,auth=true)=>fetch(base+route,{method:'POST',headers:{'Content-Type':'application/json',...(auth?{Authorization:'Bearer fixture-bearer'}:{})},body:JSON.stringify({email:account.email,...body})});
 assert.equal((await post('/list',{},false)).status,401);
 assert.equal((await post('/list',{kind:'steam'})).status,403);assert.equal(s.clients.length,0);
 let r=await post('/list',{sinceIso:'2026-12-01T00:00:00Z'});assert.deepEqual((await r.json()).messages,[]);assert.equal(s.calls.filter(c=>c.uid).length,0);
 r=await post('/message',{id:'imap:47:9'});assert.equal(r.status,404);assert.equal(s.calls.filter(c=>c.uid).length,0);
 r=await post('/list',{sinceIso:'invalid'});assert.equal(r.status,400);
});


test('multipart plain text cannot discard an HTML-only verification button',async()=>{
 const url='https://entryweb.sooplive.com/web.php?szMethodName=EMAIL_SHORT_URL&hash=fixture';
 const mime=Buffer.from([
  'From: SOOP <no_reply@sooplive.com>', 'Subject: Email Verification Required',
  'MIME-Version: 1.0', 'Content-Type: multipart/alternative; boundary="fixture-boundary"', '',
  '--fixture-boundary', 'Content-Type: text/plain; charset=utf-8', '',
  'Your registration is almost complete. Click Verify Email in the HTML message.',
  '--fixture-boundary', 'Content-Type: text/html; charset=utf-8', '',
  '<p>Complete registration</p><a HREF="'+url.replace('&','&amp;')+'">Verify Email</a>',
  '<a href="javascript:alert(1)">Ignore</a><a href="https://user:pass@example.test/">Ignore</a>',
  '--fixture-boundary--', ''
 ].join('\r\n'));
 const s=setup({messageSource:mime});const {messages}=await s.reader.read(account,mismatch);
 assert.match(messages[0].body.content,/Click Verify Email/);
 assert.ok(messages[0].body.content.includes(url));
 assert.ok(!messages[0].body.content.includes('javascript:'));
 assert.ok(!messages[0].body.content.includes('user:pass'));
 assert.equal(messages[0].body.contentType,'text');
});
