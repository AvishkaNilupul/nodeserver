const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
const {execFileSync}=require('node:child_process');
const root=path.join(__dirname,'..');execFileSync(process.execPath,[path.join(root,'extension/epic-claim-helper-android/build.cjs')]);
const background=fs.readFileSync(path.join(root,'extension/epic-claim-helper-android/dist/epic-claim-background.js'),'utf8');
const checkout=fs.readFileSync(path.join(root,'extension/epic-claim-helper-android/dist/epic-claim-checkout.js'),'utf8');
const flush=()=>new Promise(setImmediate);
test('a slow phone claim survives 130 seconds but a stuck lease still expires',async()=>{
 let clock=1000,listener,poll;const state={},results=[];
 const connection={origin:'http://127.0.0.1:8123',token:'fixture',isolateSessions:true};
 const ext={storage:{local:{get:async()=>({'epicclaim.connection':connection})},session:{get:async key=>typeof key==='string'?{[key]:state[key]}:{...state},set:async value=>Object.assign(state,value),remove:async key=>{delete state[key]}}},
 browsingData:{removeCookies:async()=>{}},tabs:{create:async()=>({id:7}),update:async()=>{},get:async()=>({url:'https://store.epicgames.com/purchase'}),onUpdated:{addListener(){}}},
 alarms:{create(){},onAlarm:{addListener(){}}},runtime:{onMessage:{addListener(fn){listener=fn}}}};
 vm.runInNewContext(background,{ext,Date:{now:()=>clock},URL,AbortSignal,setInterval:fn=>{poll=fn},setTimeout(){},fetch:async(url,opts)=>{if(url.endsWith('/extension/result'))results.push(JSON.parse(opts.body));return {ok:true,json:async()=>({job:{id:'job',lease:'lease',namespace:'ns',offerId:'offer',displayName:'Assigned',exchangeCode:'fixture'}})}}});
 await flush();assert.ok(state['epicclaim.job']);clock+=130000;await poll();assert.ok(state['epicclaim.job']);assert.equal(results.length,0);
 const context=await new Promise(resolve=>listener({type:'epicclaim-context'},{tab:{id:7,url:'https://store.epicgames.com/purchase'}},resolve));
 assert.equal(context.deadline,181000);
 clock=192000;await poll();assert.equal(state['epicclaim.job'],undefined);assert.equal(results.length,1);assert.equal(results[0].status,'error');
});
test('checkout loading at 130 seconds can submit and keeps the original finite deadline',async()=>{
 let timeoutMs,tick,clicks=0,text='Assigned $0.00 This is free',clock=131000;const results=[];
 const location={hostname:'store.epicgames.com',pathname:'/purchase',search:'?offers=1-ns-offer',hash:'#/free-checkout',origin:'https://store.epicgames.com'};
 const button={innerText:'Add to library',disabled:false,getBoundingClientRect:()=>({width:100,height:20}),click(){clicks++}};
 await vm.runInNewContext(checkout,{window:{addEventListener(){}},Date:{now:()=>clock},URLSearchParams,location,getComputedStyle:()=>({visibility:'visible'}),document:{body:{get innerText(){return text}},querySelectorAll:()=>[button]},setInterval:fn=>{tick=fn},clearInterval(){},setTimeout:(_fn,ms)=>{timeoutMs=ms},ext:{runtime:{sendMessage:async msg=>{if(msg.type==='epicclaim-context')return {ok:true,deadline:181000,job:{namespace:'ns',offerId:'offer',displayName:'Assigned'}};results.push(msg);return {ok:true}}}}});
 assert.equal(timeoutMs,50000);await tick();assert.equal(clicks,1);text='Thanks for your order';location.hash='#/receipt';await tick();assert.equal(results[0].status,'submitted');
});
