// Opt-in protocol research. Sensitive request/response data stays encrypted locally.
const path=require('path');
const {LocalVault}=require('../epic-signup/local-vault.cjs');
const HOSTS=new Set(['www.instagram.com','accountscenter.instagram.com','i.instagram.com']);
function traceable(raw,type) {try {const u=new URL(raw);return u.protocol==='https:'&&HOSTS.has(u.hostname)&&['document','xhr','fetch'].includes(type);}catch{return false;}}
function attachSignupTrace(context,{dataDir,id,maxBytes=24*1024*1024,maxBodyBytes=2*1024*1024}={}) {
 if(!/^[a-f0-9-]{36}$/.test(id||''))throw Error('Invalid trace identity');
 const vault=new LocalVault(path.join(dataDir,'signup-traces',id));
 vault.data.trace={id,startedAt:new Date().toISOString(),requests:[],bytes:0,truncated:false};vault.save();
 const pending=new Set();let sequence=0;
 const observe=response=>{
  const req=response.request();if(!traceable(req.url(),req.resourceType()))return;
  const index=++sequence;
  const task=(async()=>{
   const headers=await response.allHeaders();
   const declared=Number(headers['content-length']||0);
   let body='';
   if(declared<=maxBodyBytes && vault.data.trace.bytes<maxBytes){
    try{const raw=await response.body();if(raw.length<=maxBodyBytes)body=raw.toString('utf8');else vault.data.trace.truncated=true;}catch{}
   } else vault.data.trace.truncated=true;
   const record={index,url:req.url(),method:req.method(),type:req.resourceType(),headers:await req.allHeaders(),body:req.postData()||'',status:response.status(),responseHeaders:headers,responseBody:body,at:new Date().toISOString()};
   const size=Buffer.byteLength(JSON.stringify(record));
   if(vault.data.trace.bytes+size>maxBytes){vault.data.trace.truncated=true;return;}
   vault.data.trace.requests.push(record);vault.data.trace.bytes+=size;vault.save();
  })().catch(()=>{});pending.add(task);task.finally(()=>pending.delete(task));
 };
 context.on('response',observe);
 return {async stop(){context.off('response',observe);await Promise.allSettled([...pending]);vault.data.trace.finishedAt=new Date().toISOString();vault.data.trace.requests.sort((a,b)=>a.index-b.index);vault.save();return {requests:vault.data.trace.requests.length,bytes:vault.data.trace.bytes,truncated:vault.data.trace.truncated};}};
}
module.exports={attachSignupTrace,traceable};
