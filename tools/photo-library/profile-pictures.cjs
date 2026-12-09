const fs=require('fs'),crypto=require('crypto');
// Random spacing between per-account picture updates. Each account waits a
// fresh 60-300s so a batch of pending accounts doesn't update in lockstep.
const MIN_SPACING_MS=60_000,MAX_SPACING_MS=300_000;
function nextSpacingMs(random=()=>crypto.randomInt(0,1e9)/1e9){return MIN_SPACING_MS+Math.floor(random()*(MAX_SPACING_MS-MIN_SPACING_MS+1));}
function createPictureWorker({file,accounts,check,photo,apply,now=Date.now,spacing=nextSpacingMs}={}){
 let data=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{enabled:false,includeFuture:false,entries:{}};let busy=false,draining=false;
 const save=()=>{fs.writeFileSync(file+'.tmp',JSON.stringify(data,null,2),{mode:0o600});fs.renameSync(file+'.tmp',file)};
 for(const a of Object.values(data.entries)){if(a.state==='checking')a.state='pending';if(a.state==='updating'){a.state='uncertain';a.error='Service stopped during the picture update. Check its original operation before retrying.';}}save();
 const status=()=>({...data,busy,entries:Object.values(data.entries)});
 async function sync(force=false){const available=await accounts();if(force||data.includeFuture)for(const a of available)if(!Object.hasOwn(data.entries,a.id))data.entries[a.id]={id:a.id,username:a.username,state:'pending'};save();return available;}
 async function configure({enabled,includeFuture=data.includeFuture,retryChecks=false}){if(typeof enabled!=='boolean'||typeof includeFuture!=='boolean'||typeof retryChecks!=='boolean')throw Error('Choose valid picture settings');if(enabled)await sync(true);if(retryChecks)for(const a of Object.values(data.entries))if(a.state==='needs-attention'&&!a.key){a.state='pending';delete a.error;}data.enabled=enabled;data.includeFuture=includeFuture;save();return status();}
 async function tick(){if(busy||!data.enabled)return false;busy=true;let entry;try{const available=await sync();delete data.error;const ids=new Set(available.map(a=>a.id));entry=Object.values(data.entries).find(a=>a.state==='pending'&&ids.has(a.id)&&(!a.retryAt||Date.parse(a.retryAt)<=now()));if(!entry)return false;entry.state='checking';delete entry.retryAt;delete entry.error;entry.startedAt=new Date(now()).toISOString();save();const result=await check(entry);
 if(result!==true&&result!==false)throw Error('Profile-picture state could not be verified');
 if(result===true){entry.state='kept';entry.finishedAt=new Date(now()).toISOString();save();return true;}
 const selected=await photo(entry);if(!data.enabled){entry.state='pending';save();return false;}
 entry.photoId=selected.id;entry.key='avatar-'+crypto.randomUUID();entry.state='updating';save();
 try{const op=await apply(entry,selected);if(op.state==='complete'&&op.result?.verified===true){entry.state=op.result.skipped?'kept':'updated';entry.finishedAt=new Date(now()).toISOString();entry.result=op.result;}else{entry.state=op.state==='failed'?'needs-attention':'uncertain';entry.error='Picture update was not verified. Check the original operation before retrying.'}}catch(error){entry.state=error.uncertain===false?'needs-attention':'uncertain';entry.error='Picture update did not finish. Check the saved operation before retrying.'}save();return true;
 }catch(error){if(entry){if(error.code==='BUSY'&&!entry.key){entry.state='pending';entry.retryAt=new Date(now()+60000).toISOString();entry.error='Waiting for another action on this account to finish.';}else{entry.state='needs-attention';entry.error='Could not read this account or prepare its picture. Its existing picture was not changed.';}save()}else{data.error='Instagram Studio is unavailable. Picture queue is preserved.';save()}return !!entry}finally{busy=false}}
 async function drain(){if(draining)return;draining=true;try{
  while(data.enabled&&await tick()){
   if(!data.enabled)break;
   const wait=spacing();data.nextRunAt=new Date(now()+wait).toISOString();save();
   await new Promise(r=>setTimeout(r,wait));
  }
 }finally{draining=false;delete data.nextRunAt;save();}}
 return {configure,status,tick,drain};
}
module.exports={createPictureWorker,nextSpacingMs,MIN_SPACING_MS,MAX_SPACING_MS};
