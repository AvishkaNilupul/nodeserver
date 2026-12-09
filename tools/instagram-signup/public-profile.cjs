// Public, logged-out profile visibility only. Never reads or sends saved cookies.
const fs = require('fs');
const path = require('path');
const axios = require('axios');

function classify(response, username) {
  const status = response.status;
  if (status === 429) return {state:'inconclusive', reason:'rate-limited'};
  if (status >= 300 && status < 400) return {state:'inconclusive', reason:'redirected'};
  if (status >= 500 || status === 401 || status === 403) return {state:'inconclusive', reason:'access-blocked'};
  const body = String(response.data || '');
  // Parse route data, rather than matching names of unused JavaScript modules.
  let missing = false;
  for (const script of body.matchAll(/<script\b[^>]*type="application\/json"[^>]*>([\s\S]*?)<\/script>/gi)) {
    let value;
    try {value = JSON.parse(script[1]);} catch {continue;}
    const pending = [value];
    while (pending.length) {
      const node = pending.pop();
      if (!node || typeof node !== 'object') continue;
      if (node.page_type === 'PROFILE' && node.show_lox_redesigned_404_page === true &&
          node.failure_reason == null && node.restricted_age == null) missing = true;
      for (const child of Object.values(node)) if (child && typeof child === 'object') pending.push(child);
    }
  }
  if (status === 404 || status === 410 || (status === 200 && missing))
    return {state:'unavailable', reason:'profile-not-available'};
  if (status !== 200) return {state:'inconclusive', reason:'unexpected-response'};
  const title = body.match(/<title\b[^>]*>([^<]*)<\/title>/i)?.[1] || '';
  const normalized = title.replace(/&#0*64;|&#x0*40;|&commat;/gi,'@').toLowerCase();
  // A generic login shell/HTTP 200 is not proof that a profile exists.
  const escaped = username.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  if (normalized.includes('(@' + username.toLowerCase() + ')') &&
      new RegExp('"username"\\s*:\\s*"'+escaped+'"','i').test(body))
    return {state:'visible', reason:'matching-public-profile'};
  return {state:'inconclusive', reason:'profile-not-confirmed'};
}

async function checkPublicProfile(username, {request = axios.request, now = Date.now} = {}) {
  if (!/^[A-Za-z0-9._]{1,30}$/.test(username || '')) throw Error('Invalid saved username');
  let outcome;
  try {
    const response = await request({url:'https://www.instagram.com/'+encodeURIComponent(username)+'/', method:'GET',
      proxy:false, maxRedirects:0, timeout:20000, responseType:'text', maxContentLength:3*1024*1024,
      validateStatus:()=>true, headers:{'User-Agent':'Mozilla/5.0', 'Accept-Language':'en-US,en;q=0.9', Accept:'text/html'}});
    outcome = classify(response, username);
  } catch {outcome = {state:'inconclusive', reason:'connection-failed'};}
  return {...outcome, username, checkedAt:new Date(now()).toISOString(), network:'direct', authenticated:false};
}

function moveUnavailable(vault, account, result, now=Date.now()) {
  if (account?.status !== 'created' || result?.state !== 'unavailable' ||
      result.reason !== 'profile-not-available' || result.username !== account.username ||
      result.authenticated !== false || result.network !== 'direct' ||
      !Number.isFinite(Date.parse(result.checkedAt)) || now-Date.parse(result.checkedAt)>86400000 ||
      Date.parse(result.checkedAt)>now+60000) return false;
  const at=new Date(now).toISOString();
  for (const record of [...vault.data.accounts,...(vault.data.sessions||[])].filter(a=>a.id===account.id)) {
    record.status='suspended';record.stage='suspended';record.updatedAt=at;
    record.suspendedAt=at;record.suspendedSource='public-profile-unavailable';
    record.suspendedReason='Public profile unavailable; moved automatically by the local visibility rule.';
    record.publicProfileEvidence={username:result.username,checkedAt:result.checkedAt,reason:result.reason};
    record.events||=[];
    if(record.events.at(-1)?.stage!=='suspended')record.events.push({stage:'suspended',at,source:'public-profile-unavailable'});
  }
  vault.save();return true;
}

function registerPublicProfiles({app, auth, vault, dataDir, check = checkPublicProfile, now = Date.now, delay = 1500}) {
  const file = path.join(dataDir,'public-profile-checks.json');
  let data = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file,'utf8')) : {version:1, results:{}, batch:null};
  let busy = false, closed = false;
  const save = () => {fs.writeFileSync(file+'.tmp',JSON.stringify(data,null,2),{mode:0o600});fs.renameSync(file+'.tmp',file);};
  if (data.batch?.state === 'running') {data.batch.state='interrupted';save();}
  const status = () => ({results:data.results,batch:data.batch,busy});
  async function run(accounts) {
    busy = true;
    try {
      for (const account of accounts) {
        if (closed) break;
        const result = await check(account.username);
        data.results[account.id] = result;
        moveUnavailable(vault, account, result, now());
        data.batch.done++;
        save();
        // Stop the batch on server throttling; never rotate IP or use cookies.
        if (result.reason === 'rate-limited' || result.reason === 'access-blocked') {data.batch.state='blocked';break;}
        if (data.batch.done < accounts.length && delay) await new Promise(resolve=>setTimeout(resolve,delay));
      }
      if (data.batch.state === 'running') data.batch.state=closed?'interrupted':'complete';
      data.batch.finishedAt=new Date(now()).toISOString();save();
    } finally {busy=false;}
  }
  app.get('/api/public-profiles',auth,(_q,r)=>r.json({ok:true,...status()}));
  app.post('/api/public-profiles/move-unavailable',auth,(q,r)=>{
    if(busy)return r.status(409).json({ok:false,error:'Wait for the running public check to finish.'});
    const ids=q.body?.ids;
    if(!Array.isArray(ids)||!ids.length||ids.length>200||new Set(ids).size!==ids.length||ids.some(id=>typeof id!=='string'||!vault.data.accounts.some(a=>a.id===id)))
      return r.status(400).json({ok:false,error:'Choose valid saved accounts.'});
    const moved=ids.filter(id=>moveUnavailable(vault,vault.data.accounts.find(a=>a.id===id),data.results[id],now()));
    r.json({ok:true,moved,...status()});
  });
  app.post('/api/public-profiles/check',auth,(q,r)=>{
    if (busy) return r.status(409).json({ok:false,error:'A public-profile check is already running.'});
    const ids=q.body?.ids;
    const eligible=vault.data.accounts.filter(a=>['created','suspended'].includes(a.status));
    if (ids !== undefined && (!Array.isArray(ids)||!ids.length||ids.length>200||ids.some(id=>typeof id!=='string')||new Set(ids).size!==ids.length))
      return r.status(400).json({ok:false,error:'Choose valid saved accounts.'});
    const accounts=ids?ids.map(id=>eligible.find(a=>a.id===id)):eligible;
    if (!accounts.length||accounts.some(a=>!a)) return r.status(400).json({ok:false,error:'Choose completed or suspended accounts.'});
    const recent=data.batch && now()-Date.parse(data.batch.startedAt)<60000;
    if (recent) return r.status(429).json({ok:false,error:'Wait one minute between public-profile checks.'});
    data.batch={state:'running',total:accounts.length,done:0,startedAt:new Date(now()).toISOString()};save();
    // Lock before responding so simultaneous starts cannot overlap.
    busy=true;r.json({ok:true,...status()});
    run(accounts).catch(()=>{busy=false;data.batch.state='interrupted';save();});
  });
  return {status,close:()=>{closed=true;}};
}
module.exports = {classify,checkPublicProfile,registerPublicProfiles,moveUnavailable};
