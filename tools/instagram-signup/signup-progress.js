(function(root,factory){if(typeof module==='object'&&module.exports)module.exports=factory();else root.SignupProgress=factory();})(typeof window!=='undefined'?window:globalThis,function(){
 const steps={reserved:'Reserving an email inbox…',opening:'Connecting to Instagram…',filling:'Checking account details…',ready:'Waiting for you to submit the form.',submitted:'Submitting signup details…',verification:'Waiting for the email code. This can take up to two minutes.',confirming:'Confirming the email code…','checking-profile':'Verifying the new account…','debug-capture':'Checking the signup result…'};
 function present(snapshot={},now=Date.now()){
  const a=snapshot.active||snapshot.latest,runs=snapshot.running||[];
  const result={id:a?.id||null,username:a?.username||'',elapsed:a?.createdAt?Math.max(0,Math.floor((now-Date.parse(a.createdAt))/1000)):0};
  if(snapshot.starting)return {...result,username:snapshot.active?.username||'',elapsed:snapshot.active?result.elapsed:0,kind:'running',title:'Creating account',detail:'Checking the connection and reserving an inbox…'};
  if(snapshot.startError&&(!a||Date.parse(snapshot.startError.at)>Date.parse(a.createdAt)))return {...result,kind:'failed',title:'Could not start signup',detail:snapshot.startError.message};
  if(!a)return {...result,kind:'idle',title:'Ready to create an account',detail:'Choose your signup mode, then press Start signup.'};
  if(a.status==='created')return {...result,kind:'created',title:'Account created',detail:a.cookieSave?.status==='saved'?a.cookieSave.cookieCount+' login cookies saved securely. Find the account in Account History.':a.cookieSave?.status==='failed'?'Account saved, but login cookies could not be saved. Check its account details.':'Account saved in Account History.'};
  if(a.status==='parked')return {...result,kind:'stopped',title:'Signup set aside',detail:'Its account details and inbox are preserved.'};
  const errors={'challenge':['Verification required','Instagram requested an additional verification check. This account is not ready to use.'],'phone-required':['Phone verification required','Instagram requested phone verification. This account is not ready to use.'],'mail-unavailable':['Account creation failed','The reserved inbox could not be read. Account details have been preserved.'],'failed':['Account creation failed','Signup did not finish. Its details have been preserved.'],'needs-action':['Account creation failed','Signup could not finish and needs attention.']};
  if(errors[a.stage])return {...result,kind:'failed',title:errors[a.stage][0],detail:(a.lastSignerError&&!a.lastSignerError.includes(' @ https:')?a.lastSignerError:errors[a.stage][1])+(snapshot.active?' Set aside this attempt before starting another.':'')};
  const managed=a.signupBackend==='http'||['instagram-http','instagram-puppeteer'].includes(a.source);
  if(snapshot.active&&managed&&!runs.includes(a.id))return {...result,kind:'stopped',title:'Signup stopped',detail:'The signup worker is no longer running. Set aside this attempt before starting another.'};
  return {...result,kind:'running',title:'Creating account',detail:steps[a.stage]||'Waiting for Instagram…'};
 }
 return {present};
});
