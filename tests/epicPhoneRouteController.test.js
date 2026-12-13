const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createRouteController,createRouteClient,startControl,fingerprint}=require('../extension/epic-claim-helper-android/phone/proxy-routes.cjs');
function fixture(t){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'epic-phone-route-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));const file=path.join(dir,'routes.json'),selected=[];let clock=1000,ip='198.51.100.1',lookups=0;const opts={config:{host:'provider',port:6060,username:'fixture-country-jp-session-old-lifetime-30',password:'SECRET'},file,now:()=>clock,setConfig:c=>selected.push(c),lookup:async()=>{lookups++;return {ip,country:'JP'}}};return {dir,file,opts,selected,controller:createRouteController(opts),setIp:v=>{ip=v},advance:n=>{clock+=n},lookups:()=>lookups};}
test('blocked exits survive restart and cannot be used through another session',async t=>{
 const f=fixture(t),a='a'.repeat(24),b='b'.repeat(24),c='c'.repeat(24);assert.equal((await f.controller.select(a)).ok,true);const username=f.selected[0].username;
 f.controller.report(a,{status:'rate_limited'});assert.equal((await f.controller.select(a)).fromRouteCache,true);assert.equal(f.lookups(),1);
 assert.equal((await f.controller.select(b)).fromRouteCache,true);assert.equal(f.lookups(),2);
 f.setIp('198.51.100.2');assert.equal((await f.controller.select(c)).ok,true);
 const restored=createRouteController(f.opts);assert.equal((await restored.select(a)).fromRouteCache,true);
 f.advance(21600001);f.setIp('198.51.100.1');assert.equal((await restored.select(a)).ok,true);assert.equal(f.selected.at(-1).username,username);
 const raw=fs.readFileSync(f.file,'utf8');assert.equal(raw.includes('SECRET'),false);assert.equal(raw.includes('198.51.100'),false);assert.equal(fs.statSync(f.file).mode&0o777,0o600);
});
test('wrong countries and failed state persistence never allow checkout',async t=>{
 const f=fixture(t),id='a'.repeat(24);const wrong=createRouteController({...f.opts,lookup:async()=>({ip:'198.51.100.1',country:'US'})});await assert.rejects(wrong.select(id),/country/);
 await f.controller.select(id);fs.unlinkSync(f.file);fs.rmdirSync(f.dir);assert.throws(()=>f.controller.report(id,{status:'rate_limited'}),/persist/);await assert.rejects(f.controller.select('b'.repeat(24)),/unavailable/);
});
test('private Unix control socket roundtrips route proof and rejects invalid selectors',async t=>{
 const f=fixture(t),socketPath=path.join(f.dir,'control.sock'),server=startControl({socketPath,controller:f.controller});await new Promise(resolve=>server.once('listening',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));
 assert.equal(fs.statSync(socketPath).mode&0o777,0o600);const client=createRouteClient(socketPath),id='a'.repeat(24);const proof=await client.select(id);assert.equal(proof.proxyExitHash,fingerprint('198.51.100.1'));assert.equal(proof.ok,true);
 await client.report(id,{status:'rate_limited',retryAfterSeconds:120});assert.equal((await client.select(id)).retryAfterSeconds,120);await assert.rejects(client.select('../bad'),/unavailable/);
});
test('initial wrong country falls back once and pins the verified session across restart',async t=>{
 const f=fixture(t),id='d'.repeat(24);let calls=0;
 const opts={...f.opts,lookup:async()=>({ip:'198.51.100.9',country:++calls===1?'KG':'JP'})};
 const c=createRouteController(opts);assert.equal((await c.select(id)).ok,true);
 assert.equal(calls,2);const pinned=f.selected.at(-1).username;assert.match(pinned,new RegExp(id+'01-lifetime-120$'));
 assert.equal((await createRouteController(opts).select(id)).ok,true);assert.equal(f.selected.at(-1).username,pinned);
});
test('country fallback is bounded and never changes an already verified session',async t=>{
 const f=fixture(t),id='e'.repeat(24);let calls=0;
 const wrong=createRouteController({...f.opts,lookup:async()=>{calls++;return {ip:'198.51.100.9',country:'KG'}}});
 await assert.rejects(wrong.select(id),/country/);assert.equal(calls,3);assert.equal(fs.existsSync(f.file),false);
 await f.controller.select(id);const pinned=f.selected.at(-1).username;calls=0;
 const known=createRouteController({...f.opts,lookup:async()=>{calls++;return {ip:'198.51.100.9',country:'KG'}}});
 await assert.rejects(known.select(id),/country/);assert.equal(calls,1);assert.equal(f.selected.at(-1).username,pinned);
});
test('fallback encountering a blocked exit stops without another alternative',async t=>{
 const f=fixture(t),a='a'.repeat(24),b='b'.repeat(24);await f.controller.select(a);f.controller.report(a,{status:'rate_limited'});let calls=0;
 const c=createRouteController({...f.opts,lookup:async()=>++calls===1?{ip:'198.51.100.2',country:'KG'}:{ip:'198.51.100.1',country:'JP'}});
 assert.equal((await c.select(b)).fromRouteCache,true);assert.equal(calls,2);
 assert.equal((await c.select(b)).fromRouteCache,true);assert.equal(calls,2);
});
test('blocked exit cannot trigger fallback even when its geolocation changes',async t=>{
 const f=fixture(t),a='a'.repeat(24);await f.controller.select(a);f.controller.report(a,{status:'rate_limited'});let calls=0;
 const c=createRouteController({...f.opts,lookup:async()=>{calls++;return {ip:'198.51.100.1',country:'KG'}}});
 assert.equal((await c.select('c'.repeat(24))).fromRouteCache,true);assert.equal(calls,1);
});
test('transport failure never tries another session',async t=>{
 const f=fixture(t);let calls=0;const c=createRouteController({...f.opts,lookup:async()=>{calls++;throw Error('Transport failed')}});
 await assert.rejects(c.select('f'.repeat(24)),/Transport/);assert.equal(calls,1);assert.equal(f.selected.length,1);
});
