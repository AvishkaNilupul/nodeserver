// Finish one operator-requested giveaway run, honoring every Epic cooldown.
// No account credentials, token rotation, country changes or checkout bypasses.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {spawn}=require('node:child_process');
function decision(snapshot,state,now=Date.now()) {
 if(now>=Date.parse(state.deadline))return {action:'expired'};
 if(!snapshot?.success) return {action:'wait'};
 if(snapshot.pending===0)return {action:'complete'};
 const b=snapshot.batch||{};
 if(b.id&&state.expectedBatchId&&b.id!==state.expectedBatchId)return {action:'attention',reason:'Another operator replaced this run'};
 if(['stopped','error','complete'].includes(b.state)||(b.state==='paused'&&!/HTTP 429/.test(b.reason||'')))return {action:'attention',reason:b.reason||'Run stopped; inspect the phone before continuing'};
 const cooldown=Math.max(Date.parse(snapshot.rateLimitedUntil)||0,Date.parse(state.resumeAt)||0);
 if(cooldown>now)return {action:'wait',resumeAt:new Date(cooldown).toISOString()};
 if(['running','preparing'].includes(b.state))return {action:'supervise',batchId:b.id};
 if(b.state==='idle'||(b.state==='paused'&&/HTTP 429/.test(b.reason||'')))
  return snapshot.worker?.ready?{action:'start'}:{action:'wait'};
 return {action:'attention',reason:b.reason||'Run stopped; inspect the phone before continuing'};
}
async function finishRun({state,status,start,cap,save,wait,verify=async()=>({complete:true}),now=Date.now}) {
 async function record(patch){Object.assign(state,patch);await save(state);}
 for(;;) {
  const snap=await status();const next=decision(snap,state,now());
  if(['complete','expired','attention'].includes(next.action)) {
   const proof=next.action==='complete'?await verify():{};
   const phase=next.action==='complete'&&!proof.complete?'attention':next.action;
   await record({phase,reason:phase==='attention'&&next.action==='complete'?
    'Some unsold accounts have no verified ownership; inspect their login state':next.reason||'',
    ...proof,finishedAt:new Date(now()).toISOString()});return state;
  }
  if(next.action==='wait') {
   const at=next.resumeAt||state.resumeAt;
   if(state.phase!=='waiting'||at!==state.resumeAt)await record({phase:'waiting',resumeAt:at});
   await wait(30000);continue;
  }
  if(next.action==='start') {
   // Only the existing singleton Claim all API can create the next run.
   const started=await start();
   if(!started.success||!started.batch?.id||!['running','preparing','complete'].includes(started.batch.state)) {
    await wait(30000);continue;
   }
   await record({expectedBatchId:started.batch.id,phase:'running',resumeAt:null});
   continue;
  }
  await record({phase:'running',resumeAt:null});
  // This tested supervisor owns the allowance, restores it when this exact
  // batch ends/pauses and preserves a later operator's cap change. Saved
  // leases let a service restart recover an interrupted allowance.
  await cap(next.batchId);
  const after=await status();
  if(after.batch?.id===next.batchId&&['running','preparing'].includes(after.batch.state)) {
   await record({phase:'attention',reason:'Allowance ended while the queue is active',finishedAt:new Date(now()).toISOString()});return state;
  }
 }
}
async function main() {
 const [statePath,capRunner]=process.argv.slice(2);
 if(!path.isAbsolute(statePath||'')||!path.isAbsolute(capRunner||''))throw Error('Absolute state and cap-runner paths required');
 require(path.join(process.cwd(),'node_modules/dotenv')).config({quiet:true});
 const token=process.env.EPIC_CLAIM_WORKER_TOKEN;if(!token)throw Error('Worker token missing');
 const key=crypto.createHmac('sha256',token).update('epic-phone-controls-v1').digest('hex');
 const request=async(action='')=>{
  const r=await fetch('http://127.0.0.1:3000/api/epic/phone/claims'+action,{
   method:action?'POST':'GET',headers:{Authorization:'Bearer '+key},signal:AbortSignal.timeout(45000)});
  const d=await r.json();if(!r.ok||!d.success)throw Error('Claim control temporarily unavailable');return d;
 };
 const state=JSON.parse(fs.readFileSync(statePath,'utf8'));
 if(!Number.isFinite(Date.parse(state.deadline)))throw Error('A finite giveaway deadline is required');
 if(['complete','expired','attention'].includes(state.phase))return;
 let last='';
 const save=async s=>{
  fs.writeFileSync(statePath+'.tmp',JSON.stringify(s)+'\n',{mode:0o600});fs.renameSync(statePath+'.tmp',statePath);
  const summary=s.phase+' '+(s.resumeAt||s.reason||'');if(summary!==last){console.log(new Date().toISOString(),summary);last=summary;}
 };
 const cap=batchId=>new Promise((resolve,reject)=>{
  const lease=path.join(path.dirname(statePath),'cap-'+batchId+'.json');
  const child=spawn(process.execPath,[capRunner,lease,batchId],{cwd:process.cwd(),stdio:['ignore','inherit','inherit']});
  child.once('error',reject);child.once('exit',code=>code===0?resolve():reject(Error('Allowance supervisor needs recovery')));
 });
 const verify=async()=>{
  if(!/^[a-f0-9]{32}$/.test(state.targetNamespace||'')||!/^[a-f0-9]{32}$/.test(state.targetOfferId||''))
   throw Error('Verified target catalog IDs required');
  const root=process.cwd(),mongoose=require(path.join(root,'node_modules/mongoose'));
  try {
   await mongoose.connect(process.env.MONGO_URI);
   const Account=require(path.join(root,'models/EpicAccount'));
   const region=require(path.join(root,'utils/epicRegion'));
   const accounts=await Account.find({sold:{$ne:true}}).select('library accountDetails autoClaimLog status').lean();
   const blocked=await region.loadBlockedCountries(Account);let owned=0,regionBlocked=0,unverified=0;
   for(const a of accounts) {
    if(a.library?.some(g=>g.namespace===state.targetNamespace))owned++;
    else if(region.regionBlock(a,{offerId:state.targetOfferId},blocked))regionBlocked++;
    else unverified++;
   }
   return {complete:unverified===0,owned,regionBlocked,unverified};
  }finally{await mongoose.disconnect();}
 };
 const result=await finishRun({state,status:()=>request(),start:()=>request('/start'),cap,save,verify,
  wait:ms=>new Promise(resolve=>setTimeout(resolve,ms))});
 console.log('Epic recovery run ended:',result.phase);
}
if(require.main===module)main().catch(()=>{console.error('Epic recovery connection interrupted; service will recover saved state');process.exitCode=1;});
module.exports={decision,finishRun};
