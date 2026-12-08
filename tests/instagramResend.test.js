const test=require('node:test'),assert=require('node:assert/strict'),vm=require('vm');
const {requestCodeResend,pollWithOneResend}=require('../tools/instagram-signup/resend.cjs');

function pageFixture({menu=false,rename=false,disabled=false,throwClick=false}={}) {
  let clicks=0,sends=0,opened=false;const entry={innerText:"I didn't get the code",disabled,
    getClientRects:()=>[{}],getAttribute:()=>null};
  const confirm={...entry,disabled:false,innerText:'Resend code'};
  const dialog={getClientRects:()=>[{}],querySelectorAll:()=>[confirm]};
  const document={querySelectorAll:selector=>selector.startsWith('[role="dialog"]')?(opened&&menu?[dialog]:[]):[entry]};
  const page={url:()=> 'https://www.instagram.com/accounts/emailsignup/',evaluateHandle:async(fn,argument)=>{
    const value=vm.runInNewContext('('+fn.toString()+')(argument)',{document,argument,getComputedStyle:()=>({visibility:'visible'})});
    return{asElement:()=>value?{evaluate:async f=>f(value),scrollIntoViewIfNeeded:async()=>{},click:async()=>{
      clicks++;if(throwClick)throw Error('uncertain click');
      if(value===entry&&menu)opened=true;else sends++;
      if(rename)entry.innerText='Resend code';
    }}:null,dispose:async()=>{}};
  }};
  return{page,get clicks(){return clicks;},get sends(){return sends;}};
}
test('resend uses one direct entry action and does not click its renamed replacement',async()=>{
  const f=pageFixture({rename:true}),result=await requestCodeResend(f.page,async()=>{});
  assert.equal(result.entryClicked,true);assert.equal(result.confirmationClicked,false);assert.equal(f.clicks,1);assert.equal(f.sends,1);
});
test('resend opens the entry then confirms once only inside its visible menu',async()=>{
  const f=pageFixture({menu:true}),result=await requestCodeResend(f.page,async()=>{});
  assert.equal(result.confirmationClicked,true);assert.equal(f.clicks,2);assert.equal(f.sends,1);
});
test('resend does not click disabled controls, other sites or checkpoint pages',async()=>{
  const f=pageFixture({disabled:true});assert.equal((await requestCodeResend(f.page,async()=>{})).entryClicked,false);assert.equal(f.clicks,0);
  for(const url of ['https://example.com/accounts/emailsignup/','https://www.instagram.com/accounts/suspended/'])
    assert.equal((await requestCodeResend({...f.page,url:()=>url},async()=>{})).reason,'page-changed');
});
test('a delivered initial code skips resend entirely',async()=>{
  let resends=0;const result=await pollWithOneResend({identity:{id:'same'},page:{},mail:{pollCode:async()=> '123456'},resend:async()=>{resends++;}});
  assert.equal(result.code,'123456');assert.equal(result.resendAttempted,false);assert.equal(resends,0);
});
test('one resend polls the SAME identity before and after with bounded waits',async()=>{
  const identity={id:'same-identity',email:'same@example.test'};let polls=0,resends=0;const events=[];
  const result=await pollWithOneResend({identity,page:{},mail:{pollCode:async(who,options)=>{
    assert.equal(who,identity);assert.equal(options.timeout,++polls===1?30000:120000);return polls===2?'654321':null;
  }},resend:async()=>{resends++;return{entryClicked:true};},onResend:async evidence=>events.push(evidence)});
  assert.equal(result.code,'654321');assert.equal(resends,1);assert.equal(polls,2);assert.equal(events[0].attempted,true);
});
test('missing controls stop the resend flow without allocating or polling another identity',async()=>{
  let polls=0;const result=await pollWithOneResend({identity:{id:'same'},page:{},mail:{pollCode:async()=>{polls++;return null;}},resend:async()=>({entryClicked:false,reason:'control-unavailable'})});
  assert.equal(result.code,null);assert.equal(polls,1);
});
test('an uncertain resend click is never retried',async()=>{
  const f=pageFixture({throwClick:true});let attempted=0;
  await assert.rejects(pollWithOneResend({identity:{id:'same'},page:f.page,mail:{pollCode:async()=>null},
    resend:page=>requestCodeResend(page,async()=>{}),onResend:async evidence=>{if(evidence.attempted)attempted++;}}));
  assert.equal(attempted,1);assert.equal(f.clicks,1);
});
