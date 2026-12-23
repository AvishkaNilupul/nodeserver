'use strict';
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

function createApi({ base=process.env.BOOST_API_URL, token=process.env.STEAM_BOOST_WORKER_TOKEN, fetchImpl=fetch, sleep=ms=>delay(ms) }={}) {
  const url = new URL('alienware/', base || 'http://127.0.0.1:18130/boost-worker/v1/');
  if (url.protocol !== 'http:' || !['127.0.0.1','localhost'].includes(url.hostname) || url.username || url.password)
    throw Error('Worker API must use the loopback SSH tunnel');
  if (!token || token.length < 32) throw Error('Worker token missing');
  return async (path, body) => {
    for(let attempt=0;attempt<2;attempt++){
      try{
      const response = await fetchImpl(new URL(path, url), { method:body === undefined?'GET':'POST', redirect:'error',
        headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
        body:body === undefined?undefined:JSON.stringify(body), signal:AbortSignal.timeout(25000) });
      const data = await response.json();
      if (!response.ok || !data.ok) {
        const reasons={'Invalid Steam result':'invalid_result','Invalid Steam worker status':'invalid_status',
          'Steam worker lease expired':'lease_expired','Stale Steam command':'stale_command',
          'Steam personal hold is not valid':'hold_invalid','Steam command changed before report':'command_changed',
          'Steam account has another owner or active reservation':'custody_conflict'};
        throw Object.assign(Error('worker_api_refused'),{status:response.status,reason:reasons[data.message]||'unknown'});
      }
      return data;
      }catch(e){if(e.status||attempt)throw e;await sleep(1000);}
    }
  };
}
function errorCode(e){return [e.name,e.code,e.cause?.code,(e.stack||'').match(/alienware-worker\.cjs:\d+:\d+/)?.[0]].filter(v=>typeof v==='string'&&/^[\w.:-]{1,70}$/.test(v)).join('_');}

const invoke = (object, method, ...args) => new Promise((resolve, reject) => {
  object[method](...args, (err, ...value) => err ? reject(err) : resolve(value));
});
class Session {
  constructor({ assignment, api, workerId, makeClient, now=Date.now, sleep=ms=>delay(ms),
    timers={set:setTimeout,clear:clearTimeout}, settleMs=95000, log=()=>{} }) {
    this.assignment=assignment; this.api=api; this.workerId=workerId; this.now=now; this.sleep=sleep;
    this.timers=timers; this.settleMs=settleMs; this.log=log;
    this.makeClient=makeClient || (options=>new (require('steam-user'))(options));
    this.identityVerified=false;this.phase='connecting';this.result={};this.games=[];this.done=false;this.ending=false;this.executing=false;
    this.tokenWrites=Promise.resolve();this.inFlight=Promise.resolve();this.handles=[];this.startedAt=null;this.claimed=false;
  }
  fields(extra={}) { const a=this.assignment;return {account:a.account,gen:a.gen,commandId:a.command.id,workerId:this.workerId,...extra}; }
  call(path, value={}) { return this.api(path,this.fields(value)); }
  schedule(fn, ms) { const h=this.timers.set(fn,ms);this.handles.push(h);return h; }
  async inventory() {
    const [data]=await invoke(this.client,'getUserOwnedApps',this.assignment.steamID,
      {includePlayedFreeGames:true,includeFreeSub:true,skipUnvettedApps:false});
    if (!Array.isArray(data.apps)) throw Error('inventory_unavailable');
    const rows=new Map(data.apps.map(a=>[a.appid,{appId:a.appid,name:String(a.name||a.appid).slice(0,160),
      minutes:Math.max(0,Math.floor(a.playtime_forever||0)),
      licensed:this.client.ownsApp(a.appid,{excludeShared:true,excludeExpiring:true})}]));
    const owned=this.client.getOwnedApps({excludeShared:true,excludeExpiring:true});
    for(const id of [...owned,...this.assignment.command.apps]) if(!rows.has(id)) rows.set(id,{appId:id,name:String(id),minutes:0,
      licensed:this.client.ownsApp(id,{excludeShared:true,excludeExpiring:true})});
    return [...rows.values()].slice(0,1000);
  }
  async report(phase=this.phase, extra={}) {
    await this.tokenWrites;
    return this.call('report',{phase,result:this.result,...extra});
  }
  async start() {
    const lease=await this.call('claim');this.claimed=true;
    if (this.ending) return;
    this.client=this.makeClient({dataDirectory:null,autoRelogin:false,renewRefreshTokens:true,
      webCompatibilityMode:true,enablePicsCache:true});
    const c=this.client;
    c.on('refreshToken', refreshToken=>{
      this.tokenWrites=this.tokenWrites.then(()=>this.call('token',{refreshToken}));
      this.tokenWrites.catch(()=>this.finish('failed','token_save_failed'));
    });
    c.on('loggedOn',()=>{
      if (c.steamID?.getSteamID64()!==this.assignment.steamID) return this.finish('failed','invalid_identity');
      this.identityVerified=true;c.setPersona(0);
    });
    c.on('ownershipCached',()=>{
      if(this.executing||this.ending||!this.identityVerified)return;
      this.executing=true;
      this.execute().catch(e=>this.finish('failed',e.message==='not_licensed'?'not_licensed':'inventory_unavailable'));
    });
    c.on('steamGuard',(domain,callback,lastWrong)=>{
      if(!domain||lastWrong)return this.finish('failed','guard_required');
      const since=new Date(this.now()).toISOString();
      (async()=>{
        for(let i=0;i<24&&!this.ending;i++){
          const hit=await this.call('guard',{since});if(hit.code){callback(hit.code);return;}
          await this.sleep(10000);
        }
        if(!this.ending)await this.finish('failed','guard_required');
      })().catch(()=>this.finish('failed','guard_required'));
    });
    c.on('error',e=>{
      this.log(this.assignment.account,'steam_error_'+(Number.isInteger(e.eresult)?e.eresult:'unknown'));
      if ([5,15,63,65].includes(e.eresult)) {
        this.tokenWrites=this.tokenWrites.then(()=>this.call('token',{clear:true}));
        this.tokenWrites.catch(()=>{});
      }
      this.finish('failed','steam_error');
    });
    c.on('disconnected',()=>{if(!this.ending)this.finish('failed','steam_disconnected');});
    c.on('playingState',blocked=>{if(blocked)this.finish('failed','another_session_playing');});
    this.schedule(()=>{if(!this.executing)this.finish('failed','login_timeout');},240000);
    this.schedule(()=>this.finish('failed','command_deadline'),(this.assignment.command.minutes+10)*60000);
    const login=lease.login;
    c.logOn(login.refreshToken?{refreshToken:login.refreshToken}:{accountName:login.accountName,password:login.password});
    this.log(this.assignment.account,'connecting');
  }
  async execute() {
    const command=this.assignment.command;
    const before=await this.inventory();if(this.ending)return;
    this.games=before;this.result={before};
    if(command.kind==='license'){
      for(const app of command.apps){
        if(this.ending)return;
        if(this.client.ownsApp(app,{excludeShared:true,excludeExpiring:true}))continue;
        await invoke(this.client,'requestFreeLicense',[app]);
        for(let n=0;n<10&&!this.ending&&!this.client.ownsApp(app,{excludeShared:true,excludeExpiring:true});n++)await this.sleep(1000);
      }
      this.games=await this.inventory();this.result.after=this.games;
      this.result.licensed=command.apps.filter(id=>this.games.some(g=>g.appId===id&&g.licensed));
      await this.finish('completed');return;
    }
    if(command.kind==='inventory'){this.result.after=before;await this.finish('completed');return;}
    if(command.apps.some(id=>!before.some(g=>g.appId===id&&g.licensed)))throw Error('not_licensed');
    await this.report('connecting',{inventory:before});if(this.ending)return;
    this.result.startedAt=new Date(this.now()).toISOString();
    this.client.gamesPlayed(command.apps);this.phase='playing';
    this.log(this.assignment.account,'playing');
    this.schedule(()=>this.settle().catch(()=>this.finish('failed','inventory_unavailable')),command.minutes*60000);
    await this.report('playing',{inventory:before});
  }
  async settle() {
    if(this.ending)return;
    this.client.gamesPlayed([]);this.result.stoppedAt=new Date(this.now()).toISOString();this.phase='settling';
    await this.report();await this.sleep(this.settleMs);if(this.ending)return;
    this.games=await this.inventory();this.result.after=this.games;
    await this.finish('completed');
  }
  async tick() {
    if(this.ending||this.done)return;
    await this.report(this.phase,this.games.length?{inventory:this.games}:{});
  }
  async finish(phase='failed',error='',{report=true}={}) {
    if(this.ending)return;
    this.ending=true;
    for(const h of this.handles)this.timers.clear(h);
    if(this.client){try{this.client.gamesPlayed([]);}catch{} }
    if(this.client){try{this.client.logOff();}catch{} }
    if(this.result.startedAt&&!this.result.stoppedAt)this.result.stoppedAt=new Date(this.now()).toISOString();
    try{
      // A failed token write cannot block cleanup or leak a still-playing client.
      await this.tokenWrites.catch(()=>{});
      if(report)await this.call('report',{phase,error,result:this.result,...(this.games.length?{inventory:this.games}:{})});
    }catch{}finally{
      if(this.client){try{this.client.logOff();}catch{} }
      this.phase=phase;this.done=true;this.log(this.assignment.account,phase);
    }
  }
}
class Worker {
  constructor({api,workerId=randomUUID(),makeSession=o=>new Session(o),now=Date.now,blindMs=90000,
    loginGapMs=20000,log=()=>{}}) {
    this.api=api;this.workerId=workerId;this.makeSession=makeSession;this.now=now;this.blindMs=blindMs;
    this.loginGapMs=loginGapMs;this.log=log;this.sessions=new Map();this.retired=new Set();this.lastRead=now();this.lastLogin=0;this.running=true;
  }
  retire(id) {this.retired.add(id);if(this.retired.size>200)this.retired.delete(this.retired.values().next().value);}
  async cycle() {
    let data;
    try{data=await this.api('assignments');this.lastRead=this.now();}
    catch(e){
      if(this.now()-this.lastRead>=this.blindMs)await this.stopSessions('lease_lost');
      throw e;
    }
    const desired=new Map(data.accounts.map(a=>[a.account,a]));
    for(const [name,s]of this.sessions){
      const a=desired.get(name);
      if(s.done){this.retire(s.assignment.gen+':'+s.assignment.command.id);this.sessions.delete(name);continue;}
      if(!a||a.gen!==s.assignment.gen||a.command.id!==s.assignment.command.id){
        await s.finish('failed','lease_lost',{report:false});this.retire(s.assignment.gen+':'+s.assignment.command.id);this.sessions.delete(name);
      }
    }
    for(const a of data.accounts){
      if(!this.running||this.now()-this.lastLogin<this.loginGapMs)break;
      if(this.retired.has(a.gen+':'+a.command.id)||this.sessions.has(a.account)||(a.workerId&&a.workerId!==this.workerId&&new Date(a.leaseUntil)>this.now()))continue;
      const s=this.makeSession({assignment:a,api:this.api,workerId:this.workerId,now:this.now,log:this.log});
      this.sessions.set(a.account,s);this.lastLogin=this.now();
      try{await s.start();}catch(e){this.log(a.account,'start_error_'+(Number.isInteger(e.status)?e.status:'local')+'_'+(e.reason||errorCode(e)||'unknown'));await s.finish('failed','worker_interrupted',{report:!!s.claimed});if(s.claimed)this.retire(a.gen+':'+a.command.id);this.sessions.delete(a.account);}
      break;
    }
    for(const s of this.sessions.values()){
      try{await s.tick();}catch(e){this.log(s.assignment.account,'report_error_'+(Number.isInteger(e.status)?e.status:'transport')+'_'+(e.reason||errorCode(e)||'unknown'));await s.finish('failed','lease_lost',{report:false});}
    }
  }
  async stopSessions(reason='worker_interrupted'){
    for(const s of this.sessions.values()){await s.finish('failed',reason,{report:reason!=='lease_lost'});if(s.claimed)this.retire(s.assignment.gen+':'+s.assignment.command.id);}
    this.sessions.clear();
  }
  async stop(){this.running=false;await this.stopSessions();}
}
async function main(){
  const worker=new Worker({api:createApi(),log:(account,phase)=>console.log(JSON.stringify({account,phase,at:new Date().toISOString()}))});
  let closing=false;
  const quit=async()=>{if(closing)return;closing=true;await worker.stop();process.exit(0);};
  process.on('SIGINT',quit);process.on('SIGTERM',quit);
  while(worker.running){try{await worker.cycle();}catch{console.error('alienware_steam_api_unavailable');}await delay(15000);}
}
if(require.main===module)main().catch(()=>{console.error('alienware_steam_start_failed');process.exit(1);});
module.exports={Worker,Session,createApi};
