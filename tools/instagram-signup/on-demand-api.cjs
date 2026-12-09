// Cookie-only accounts share Studio's process; no persistent per-account daemon.
const path=require('path'),http=require('http');
const {LocalVault}=require('../epic-signup/local-vault.cjs');
async function openOnDemandApi(account,directory,{factory}={}) {
 let runtime;const server=http.createServer((req,res)=>runtime?runtime.app(req,res):res.writeHead(503).end());
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)});
 const port=server.address().port;
 try {runtime=(factory||require('../instagram-api/server.cjs').createApp)({account,dataDir:directory,port,backend:'http'});}
 catch(error){server.close();throw error;}
 let closed=false;
 return {port,async close(){
  if(closed)return;closed=true;
  try {await runtime.driver.close();}
  finally {
   await new Promise(resolve=>{server.close(resolve);server.closeIdleConnections?.();});
   // Driver saves may have refreshed cookies with this temporary API port.
   // Keep refreshed cookies, but never advertise a service which no longer exists.
   const vault=new LocalVault(path.join(directory,'saved-session')),record=vault.data.accounts[0];
   if(record?.id!==account.id||record.username!==account.username)throw Error('On-demand session identity changed');
   if(record.port===port){record.port=null;vault.save();}
  }
 }};
}
module.exports={openOnDemandApi};
