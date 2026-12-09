const fs=require('fs'),crypto=require('crypto');
function createScheduler({file,accounts,photo,publish,verify,now=Date.now,random=()=>crypto.randomInt(0,1e9)/1e9}={}){
 let data=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{enabled:false,includeFuture:true,accounts:{},lastCheck:null};let busy=false;
 const save=()=>{fs.writeFileSync(file+'.tmp',JSON.stringify(data,null,2),{mode:0o600});fs.renameSync(file+'.tmp',file)};
 const next=()=>new Date(now()+(48+24*random())*3600000).toISOString();
 for(const entry of Object.values(data.accounts))if(entry.job?.state==='publishing'){entry.paused=true;entry.error='Publication was interrupted. Check its result before resuming.';entry.job.state='uncertain';save()}
 async function sync(){const available=await accounts();const ids=new Set(available.map(a=>a.id));for(const a of Object.values(data.accounts))a.inactive=!ids.has(a.id);for(const a of available){if(!data.accounts[a.id]&&data.enabled&&data.includeFuture)data.accounts[a.id]={id:a.id,username:a.username,country:a.country,paused:false,nextAt:next()};else if(data.accounts[a.id])Object.assign(data.accounts[a.id],{username:a.username,country:a.country})}return available;}
 async function configure(body){if(typeof body.enabled!=='boolean')throw Error('Choose whether automatic posting is enabled');if(body.accountId){const a=data.accounts[body.accountId];if(!a)throw Error('Account not found');if(a.inactive&&body.enabled)throw Error('This account is no longer live');if(a.job?.state==='uncertain')throw Error('Check the unresolved publication before resuming this account');a.paused=!body.enabled;if(body.enabled)a.nextAt=next();save();return status()}
  const previous=data.enabled;data.enabled=body.enabled;data.includeFuture=true;try{if(data.enabled){const available=await sync();for(const a of available){const e=data.accounts[a.id];if(e&&!e.paused&&Date.parse(e.nextAt)<=now())e.nextAt=next()}}save();return status();}catch(error){data.enabled=previous;save();throw error}
 }
 function status(){return {...data,busy,intervalHours:{min:48,max:72},accounts:Object.values(data.accounts).filter(e=>!e.inactive).map(e=>({...e})).sort((a,b)=>Date.parse(a.nextAt)-Date.parse(b.nextAt))};}
 async function tick(){if(busy||!data.enabled)return;busy=true;try{const available=await sync();const ids=new Set(available.map(a=>a.id));data.lastCheck=new Date(now()).toISOString();delete data.error;const due=Object.values(data.accounts).filter(a=>ids.has(a.id)&&!a.paused&&Date.parse(a.nextAt)<=now()).sort((a,b)=>Date.parse(a.nextAt)-Date.parse(b.nextAt));
   // Sleeping/offline Macs do not publish an accumulated batch on wake.
   const overdue=due.filter(a=>now()-Date.parse(a.nextAt)>3600000);for(const a of overdue)a.nextAt=new Date(now()+(1+random()*5)*3600000).toISOString();save();
   const a=due.find(a=>!overdue.includes(a));if(!a)return;
   let selected;try{selected=await photo(a);if(!data.enabled||a.paused)return;}catch{a.error='Could not prepare a photo. Will check again later.';a.nextAt=new Date(now()+6*3600000).toISOString();save();return}
   const {captionFor}=require('./captions.cjs');const job={key:'auto-'+crypto.randomUUID(),photoId:selected.id,caption:captionFor(selected,random),state:'publishing',startedAt:new Date(now()).toISOString()};a.job=job;a.error=null;save();
   try{const result=await publish({photoId:selected.id,accountId:a.id,caption:job.caption,key:job.key});job.state=result.state||'uncertain';job.result=result.result;job.finishedAt=new Date(now()).toISOString();if(job.state==='complete'&&result.result?.verified===true){a.lastPost={at:job.finishedAt,url:result.result.url,photoId:selected.id,caption:job.caption};a.nextAt=next()}else{a.paused=true;a.error='Publication was not verified. Check its result before resuming.'}}
   catch{job.state='uncertain';a.paused=true;a.error='Publication result is unknown. Check Instagram Studio before resuming.'}save();
  }catch{data.error='Instagram Studio is unavailable. Existing schedules are preserved.';save()}finally{busy=false}}
 async function reconcile(accountId){
  const a=data.accounts[accountId];if(!a?.job||a.job.state!=='uncertain'||!verify)throw Error('No uncertain publication to check');
  const op=await verify(accountId,a.job.key);if(op.account!==accountId||op.key!==a.job.key)throw Error('Publication result identity mismatch');
  if(op.state==='complete'&&op.result?.verified===true){a.job.state='complete';a.job.result=op.result;a.lastPost={at:op.finishedAt||new Date(now()).toISOString(),url:op.result.url,photoId:a.job.photoId,caption:a.job.caption};a.nextAt=next();a.paused=false;a.error=null;}
  else if(op.state==='failed'){a.job.state='failed';a.error='The publication failed. You can resume this account to schedule a new attempt.';}
  else throw Error('Publication is still unresolved. No repost was made');save();return status();
 }
 return {configure,status,tick,reconcile};
}
module.exports={createScheduler};
