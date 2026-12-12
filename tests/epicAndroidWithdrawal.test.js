const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
require('node:child_process').execFileSync(process.execPath,[path.join(__dirname,'../extension/epic-claim-helper-android/build.cjs')]);
const source=fs.readFileSync(path.join(__dirname,'../extension/epic-claim-helper-android/dist/epic-claim-checkout.js'),'utf8');
async function fixture(){
 let tick,libraryClicks=0,acceptClicks=0,modal=false,text='AssignedName £0.00 This is free. Add to library';const results=[];
 const button={innerText:'Add to library',disabled:false,getBoundingClientRect:()=>({width:100,height:20}),click(){libraryClicks++}};
 const accept={innerText:'I accept',disabled:false,getBoundingClientRect:()=>({width:modal?100:0,height:20}),click(){acceptClicks++}};
 const location={hostname:'store.epicgames.com',pathname:'/purchase',search:'?offers=1-ns-offer',hash:'#/free-checkout',origin:'https://store.epicgames.com'};
 const context={Date,URLSearchParams,location,window:{addEventListener(){}},getComputedStyle:()=>({visibility:'visible'}),
 document:{body:{get innerText(){return text}},querySelectorAll:()=>[button,accept]},
 ext:{runtime:{sendMessage:async msg=>{if(msg.type==='epicclaim-context')return {ok:true,job:{namespace:'ns',offerId:'offer',displayName:'AssignedName'},deadline:Date.now()+120000};results.push(msg);return {ok:true}}}},
 setInterval:fn=>{tick=fn},clearInterval(){},setTimeout(){}};
 await vm.runInNewContext(source,context);
 return {tick:()=>tick(),location,results,libraryClicks:()=>libraryClicks,acceptClicks:()=>acceptClicks,
   notice(t='AssignedName £0.00 This is free. Right of Withdrawal Information I accept'){modal=true;text=t},text(t){text=t}};
}
test('the same verified free order accepts its withdrawal notice once and confirms its receipt',async()=>{
 const f=await fixture();await f.tick();assert.equal(f.libraryClicks(),1);
 f.notice();await f.tick();await f.tick();assert.equal(f.acceptClicks(),1);
 f.location.hash='#/receipt';f.text('Thanks for your order');await f.tick();assert.equal(f.results[0].status,'submitted');
});
test('a withdrawal notice cannot accept a changed account or nonzero total',async()=>{
 for(const text of ['OtherName £0.00 This is free. Right of Withdrawal Information',
  'AssignedName £1.00 This is free. Right of Withdrawal Information',
  'AssignedName This is free. Right of Withdrawal Information',
  'AssignedName £0.00 Right of Withdrawal Information']){
  const f=await fixture();await f.tick();f.notice(text);await f.tick();assert.equal(f.acceptClicks(),0);
 }
});
test('a generic acceptance button and a changed offer are never accepted',async()=>{
 const f=await fixture();await f.tick();f.notice('AssignedName £0.00 This is free. Other agreement I accept');await f.tick();assert.equal(f.acceptClicks(),0);
 f.notice();f.location.search='?offers=1-ns-other';await f.tick();assert.equal(f.acceptClicks(),0);assert.equal(f.results[0].status,'error');
});
