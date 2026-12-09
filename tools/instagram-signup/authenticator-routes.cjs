const fs=require('fs'),path=require('path'),crypto=require('crypto');
const {AuthenticatorStore}=require('../instagram-api/authenticator.cjs');
const {accountDirectory,accountSession}=require('../instagram-api/session.cjs');
function registerAuthenticator({app,auth,vault,dataDir,apiSessionRoot,runAction=require('./account-actions.cjs').runAccountAction}){
 const root=apiSessionRoot||path.join(require('os').homedir(),'Library/Application Support/InstagramApiTest/accounts'),file=path.join(dataDir,'authenticator-batch.json');
 let batch=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):null,busy=false;const settingsFile=path.join(dataDir,'authenticator-settings.json');let settings=fs.existsSync(settingsFile)?JSON.parse(fs.readFileSync(settingsFile,'utf8')):{includeFuture:false};
 const saveSettings=()=>{fs.writeFileSync(settingsFile+'.tmp',JSON.stringify(settings),{mode:0o600});fs.renameSync(settingsFile+'.tmp',settingsFile)};
 const save=()=>{if(!batch)return;fs.writeFileSync(file+'.tmp',JSON.stringify(batch,null,2),{mode:0o600});fs.renameSync(file+'.tmp',file)};
 if(batch){for(const a of batch.entries)if(a.state==='enabling'){a.state='uncertain';a.code='INTERRUPTED';}save()}
 const find=id=>vault.data.accounts.find(a=>a.id===id);
 const store=a=>new AuthenticatorStore(accountDirectory(a,root),a);
 const status=()=>({accounts:vault.data.accounts.filter(a=>a.status==='created'||store(a).read()).map(a=>({id:a.id,username:a.username,accountStatus:a.status,...store(a).metadata()})),batch,busy,settings:{...settings}});
 async function drain(){
  if(busy||!batch)return;busy=true;const current=batch,pending=current.entries.filter(e=>e.state==='queued'&&(!e.nextAttemptAt||Date.parse(e.nextAttemptAt)<=Date.now()));let cursor=0;
  const worker=async()=>{while(cursor<pending.length){const e=pending[cursor++],a=find(e.id);if(a?.status!=='created'){e.state='blocked';e.code='ACCOUNT_NOT_LIVE';save();continue;}e.state='enabling';save();try{const r=await runAction(a,{action:'authenticator-enable',key:e.key},root),op=r.operation;if(op?.state==='complete'&&op.result?.verified&&op.result?.enabled){e.state='enabled';e.result=op.result;}else{e.state=op?.state==='failed'?'blocked':'uncertain';e.code=op?.code||'NOT_VERIFIED'}}catch(error){e.state=error.code==='BUSY'&&!error.uncertain?'queued':error.uncertain?'uncertain':'blocked';if(e.state==='queued')e.nextAttemptAt=new Date(Date.now()+60000).toISOString();e.code=/^[A-Z_]{1,50}$/.test(error.code||'')?error.code:'SETUP_STOPPED'}e.finishedAt=new Date().toISOString();save();}};
  try{await Promise.all([worker(),worker()]);current.finishedAt=new Date().toISOString();save();}finally{busy=false}
 }

 async function syncFuture(){if(!settings.includeFuture)return;const covered=new Set(batch?.entries.map(e=>e.id)||[]),fresh=vault.data.accounts.filter(a=>a.status==='created'&&!covered.has(a.id)&&accountSession(a,root)?.backend==='http'&&!store(a).metadata().enabled);if(fresh.length){batch||={key:'auto-2fa-'+crypto.randomUUID(),startedAt:new Date().toISOString(),entries:[]};for(const a of fresh)batch.entries.push({id:a.id,username:a.username,key:'2fa-'+crypto.randomUUID(),state:'queued',source:'new-account'});delete batch.finishedAt;save()}await drain()}
 app.post('/api/authenticator/settings',auth,(q,r)=>{if(typeof q.body.includeFuture!=='boolean')return r.status(400).json({ok:false,error:'Choose the future-account setting'});settings={includeFuture:q.body.includeFuture};saveSettings();r.json({ok:true,...status()});syncFuture().catch(()=>{})});
 app.get('/api/authenticator',auth,(_q,r,next)=>{try{r.json({ok:true,...status()})}catch(e){next(e)}});
 app.post('/api/authenticator/enable',auth,(q,r,next)=>{try{const {key,ids}=q.body;if(!/^[A-Za-z0-9_-]{8,100}$/.test(key||''))throw Error('A setup operation key is required');if(batch?.key===key)return r.json({ok:true,...status()});if(busy||batch?.entries.some(e=>['queued','enabling','uncertain'].includes(e.state)))return r.status(409).json({ok:false,error:'Check the existing setup batch before starting another'});if(ids!==undefined&&(!Array.isArray(ids)||!ids.length||ids.some(id=>typeof id!=='string')||new Set(ids).size!==ids.length))throw Error('Choose valid accounts');const selected=ids?ids.map(id=>find(id)):vault.data.accounts.filter(a=>a.status==='created');if(!selected.length||selected.some(a=>a?.status!=='created'))throw Error('Choose live accounts');batch={key,startedAt:new Date().toISOString(),entries:selected.map(a=>({id:a.id,username:a.username,key:'2fa-'+crypto.randomUUID(),state:'queued'}))};save();r.json({ok:true,...status()});drain().catch(()=>{});}catch(e){r.status(400).json({ok:false,error:e.message})}});
 for(const action of ['code','recovery'])app.post('/api/accounts/:id/authenticator/'+action,auth,(q,r)=>{try{const a=find(q.params.id);if(!a)return r.sendStatus(404);r.json({ok:true,...(action==='code'?store(a).code():{codes:store(a).recovery()})})}catch{r.status(409).json({ok:false,error:'This account has no verified local authenticator or saved recovery codes'})}});
 setImmediate(()=>{drain().catch(()=>{});syncFuture().catch(()=>{})});const timer=setInterval(()=>syncFuture().catch(()=>{}),60000);timer.unref();
 return {status,drain,syncFuture,close:()=>clearInterval(timer)};
}
module.exports={registerAuthenticator};
