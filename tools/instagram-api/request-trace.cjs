// Explicit development trace. Never runs from an API action. Raw HTTP material
// is stored only in the account's encrypted, private data directory.
const path=require('path');
const {LocalVault}=require('../epic-signup/local-vault.cjs');
function captureRequests(driver) {
  const vault=new LocalVault(path.join(driver.dataDir,'http-trace'));
  vault.data.requests ||= [];
  const pending=new Set();
  const observe=response=>{
    const req=response.request(),u=new URL(req.url());
    if (!['www.instagram.com','accountscenter.instagram.com','i.instagram.com','rupload.facebook.com'].includes(u.hostname) ||
        !/graphql|\/api\/v1\/|rupload|ig_photo|upload/.test(u.pathname)) return;
    const body=req.postData()||'',params=new URLSearchParams(body);
    const friendly=params.get('fb_api_req_friendly_name')||'';
    if (/IGD|Promotion|StoriesV3|CreatorMarketplace|Gender|APIGetFrCookie/.test(friendly)) return;
    const task=(async()=>{
      let result;try{result=await response.json();}catch{result=null;}
      vault.data.requests.push({url:req.url(),method:req.method(),headers:await req.allHeaders(),body,
        status:response.status(),response:result,at:new Date().toISOString()});
      vault.data.requests=vault.data.requests.slice(-200);vault.save();
      if (/Mutation|\/web\/accounts\/|rupload|configure/.test(friendly+u.pathname))
        console.log(JSON.stringify({trace:friendly||u.pathname,status:response.status()}));
    })().catch(()=>{});
    pending.add(task);task.finally(()=>pending.delete(task));
  };
  driver.context.on('response',observe);
  return {async stop(){driver.context.off('response',observe);await Promise.allSettled([...pending]);}};
}
module.exports={captureRequests};
