const test = require('node:test'), assert = require('node:assert/strict');
const {createImporter} = require('../utils/soop/studioImport');
function fixture({before=null, receipt=null, identity='fixture01', rejectCustody=false, failLink=false}={}) {
 const calls=[];
 const deps={
  accounts:{findOne:async q=>q.loginId==='fixture01'?before:null},
  receipts:{findOne:async()=>receipt,updateOne:async()=>calls.push('receipt')},
  db:{collection:()=>({findOne:async()=>({usernameLower:'fixture'})})},
  custody:async()=>{if(rejectCustody)throw Error('custody_refused');},
  sessions:{findOne:()=>({select:()=>({lean:async()=>({login:'fixture',capturedAt:new Date()})})})},
  validateToken:async()=>{},
  openJar:()=>({cookies:[{name:'auth-token',value:'PRIVATE_TWITCH'}]}),
  client:()=>({privateInfo:async()=>({loggedIn:true,loginId:identity}),missions:async()=>[]}),
  jar:{saveJar:async()=>calls.push('jar'),linkJar:async()=>({state:failLink?'conflict':'linked'})},
  farm:{bots:new Map([['1',{active:true,name:'Existing automatic farm',accountIds:['fixture01']}]]),importAccounts:async()=>{calls.push('import');return [{ok:true,id:'fixture01'}];},_autoJoin:async()=>calls.push('join'),setTwitchLogin:async()=>{}},
 };
 return {run:createImporter(deps),calls};
}
const body={loginId:'fixture01',twitchLogin:'fixture',cookies:[{name:'AuthTicket',value:'PRIVATE_SOOP',domain:'.sooplive.com'}]};
test('verified import stores renewal jar, uses live farm and reports assignment without secrets',async()=>{const f=fixture();const out=await f.run(body);assert.equal(out.assigned,true);assert.equal(out.linked,true);assert.equal(JSON.stringify(out).includes('PRIVATE'),false);assert.deepEqual(f.calls,['receipt','jar','import','join','receipt']);});
test('sold, linked elsewhere, unmanaged existing and wrong identity never write',async()=>{for(const options of [{before:{sold:true}},{before:{twitchLogin:'other'}},{before:{}},{identity:'other01'},{rejectCustody:true},{receipt:{twitchLogin:'other'}}]){const f=fixture(options);await assert.rejects(f.run(body));assert.deepEqual(f.calls,[]);}});
test('partial receipt retries assignment while completed receipt preserves a manual removal',async()=>{for(const completedAt of [null,new Date()]){const f=fixture({before:{twitchLogin:'fixture'},receipt:{twitchLogin:'fixture',completedAt}});await f.run(body);assert.equal(f.calls.includes('join'),!completedAt);}});
test('bad cookies and failed renewal linking cannot report successful transfer',async()=>{const f=fixture();for(const cookies of [[],[{name:'AuthTicket',value:'x',domain:'.twitch.tv'}],[...body.cookies,{...body.cookies[0],value:'other'}]])await assert.rejects(f.run({...body,cookies}));assert.deepEqual(f.calls,[]);const broken=fixture({failLink:true});await assert.rejects(broken.run(body),/renewal_link_failed/);assert.equal(broken.calls.includes('join'),false);});
test('concurrent transfer rejected, lock released after failure',async()=>{const f=fixture();const first=f.run(body);await assert.rejects(f.run(body),/studio_import_busy/);await first;await f.run(body);});
