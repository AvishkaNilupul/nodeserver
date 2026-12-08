const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('fs'),os=require('os'),path=require('path');
const {LocalVault}=require('../tools/epic-signup/local-vault.cjs');
const {HttpDriver,parseResponse}=require('../tools/instagram-api/http.cjs');
const {HttpTransport,cookieHeader,updateCookies,allowed}=require('../tools/instagram-api/http-transport.cjs');
const {bootstrap,formTokens}=require('../tools/instagram-api/http-bootstrap.cjs');
function html(username='test_account',id='123',bio=''){
  const modules=[['PolarisViewer',[],{data:{id,username,biography:bio,full_name:'Test Name',external_url:'',has_profile_pic:false,fbid:'456'}},1],
    ['CurrentUserInitialData',[],{USER_ID:'0',NON_FACEBOOK_USER_ID:'789',IG_USER_EIMU:'999'},1],
    ['DTSGInitialData',[],{token:'synthetic-dtsg'},1],['LSD',[],{token:'synthetic-lsd'},1]];
  const route={rootView:{props:{id:'234'}},params:{username:'target_account'}};
  return '<script type="application/json">'+JSON.stringify({define:modules,route})+'</script>';
}
function fixture(t,options={}){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ig-http-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const account={id:'test-id',username:'test_account',requestedCountry:'SG'};
  const cookies=[{name:'sessionid',value:'synthetic-session',domain:'.instagram.com',path:'/',expires:-1,secure:true},
    {name:'ds_user_id',value:'123',domain:'.instagram.com',path:'/',expires:-1,secure:true}];
  const vault=new LocalVault(path.join(dir,'saved-session'));vault.data.accounts=[{...account,port:4117,storageState:{cookies,origins:[]}}];vault.save();
  const requests=[];const transport={cookies,close(){},async send(url,opts={}){requests.push({url,...opts});
    return options.send?options.send(url,opts):{status:200,body:html(),headers:{}};}};
  const driver=new HttpDriver({account,dataDir:dir,apiPort:4117,now:()=>1000000,
    browserIdentity:{userAgent:'test',languages:['en-US']},prepare:async()=>({location:{country:'SG'},expiresAt:new Date(1100000).toISOString()}),
    transportFactory:()=>transport,...options.driver});
  return {driver,dir,requests,transport,account};
}
test('bootstrap uses the native non-Facebook actor rather than the EIMU or zero user',()=>{
  const b=bootstrap(html());assert.equal(b.viewer.username,'test_account');assert.equal(formTokens(b).av,'789');
  assert.equal(formTokens(b).jazoest,'2'+[...'synthetic-dtsg'].reduce((s,c)=>s+c.charCodeAt(0),0));
});
test('cookie scope respects domain, path boundary, HTTPS and expiration',()=>{
  const list=[{name:'a',value:'1',domain:'.instagram.com',path:'/',expires:-1,secure:true},
    {name:'b',value:'2',domain:'www.instagram.com',path:'/accounts',expires:-1},
    {name:'c',value:'3',domain:'.instagram.com',path:'/',expires:1}];
  assert.equal(cookieHeader(list,'https://www.instagram.com/accounts/edit/',2000),'b=2; a=1');
  assert.equal(cookieHeader(list,'https://www.instagram.com/accounts-elsewhere',2000),'a=1');
  assert.equal(cookieHeader(list,'https://evilinstagram.com/',2000),'');
  assert.equal(cookieHeader(list,'https://scontent.cdninstagram.com/',2000),'');
});
test('Set-Cookie refuses foreign domains and processes removal without extending expired cookies',()=>{
  const cookies=[];updateCookies(cookies,['a=first; Domain=.instagram.com; Path=/; Secure','foreign=x; Domain=evil.com'], 'https://www.instagram.com/',2000);
  assert.equal(cookies.length,1);updateCookies(cookies,['a=; Domain=.instagram.com; Max-Age=0; Path=/'],'https://www.instagram.com/',3000);
  assert.equal(cookies.length,0);
});
test('transport uses proxy and fetch headers, never follows redirects or gives CDN a session cookie',async()=>{
  const requests=[];const t=new HttpTransport({proxy:{host:'proxy.test',port:6060,username:'synthetic',password:'synthetic'},
    cookies:[{name:'sessionid',value:'synthetic',domain:'.instagram.com',path:'/',expires:-1}],identity:{userAgent:'test',languages:['en']},
    request:async options=>{requests.push(options);return {status:200,headers:{},data:'{}'};}});
  await t.send('https://www.instagram.com/api/graphql',{method:'POST'});
  assert.equal(requests[0].headers['Sec-Fetch-Site'],'same-origin');assert.equal(requests[0].proxy,false);assert.equal(requests[0].maxRedirects,0);
  await t.send('https://scontent.cdninstagram.com/test.jpg',{media:true,binary:true});assert.equal(requests[1].headers.Cookie,undefined);
  assert.throws(()=>allowed('https://i.instagram.com/arbitrary/'),/allowlist/);
  assert.throws(()=>allowed('https://www.instagram.com.evil.test/'),/allowlist/);
  t.close();
});
test('HTTP login binds returned viewer to saved account and ds_user_id, then saves encrypted snapshot',async t=>{
  const f=fixture(t);const result=await f.driver.login();assert.equal(result.backend,'http');assert.equal(f.driver.state,'ready');
  assert.equal(f.requests.length,1);assert.equal(f.requests[0].url,'https://www.instagram.com/');
  const raw=fs.readFileSync(path.join(f.dir,'saved-session/accounts.vault'),'utf8');assert.ok(!raw.includes('synthetic-session'));await f.driver.close();
});
test('wrong HTTP identity fails without password submission or browser fallback',async t=>{
  const f=fixture(t,{send:async()=>({status:200,body:html('wrong_account'),headers:{}})});
  await assert.rejects(f.driver.login(),{code:'IDENTITY_UNVERIFIED'});assert.equal(f.requests.length,1);assert.equal(f.requests[0].method,undefined);await f.driver.close();
});
test('expired proxy blocks HTTP calls before any remote request',async t=>{
  let now=1000000;const f=fixture(t,{driver:{now:()=>now}});await f.driver.login();const count=f.requests.length;now=1200000;
  await assert.rejects(f.driver.profile(),{code:'CONNECTION_EXPIRED'});assert.equal(f.requests.length,count);await f.driver.close();
});
test('HTTP follow submits once and verifies using independent profile queries',async t=>{
  let following=false,writes=0,submitted=0;
  const f=fixture(t,{send:async(url,opts)=>{
    if(!url.endsWith('/api/graphql'))return {status:200,headers:{},body:html()};
    const p=new URLSearchParams(opts.data),name=p.get('fb_api_req_friendly_name');
    if(name==='usePolarisFollowMutation'){writes++;following=true;return {status:200,headers:{},body:JSON.stringify({data:{xdt_create_friendship:{}}})};}
    return {status:200,headers:{},body:JSON.stringify({data:{user:{pk:'234',username:'target_account',friendship_status:{following,outgoing_request:false}}}})};
  }});
  await f.driver.login();const result=await f.driver.follow('target_account',true,()=>submitted++);
  assert.equal(result.changed,true);assert.equal(result.verified,true);assert.equal(writes,1);assert.equal(submitted,1);
  const noOp=await f.driver.follow('target_account',true,()=>submitted++);assert.equal(noOp.changed,false);assert.equal(writes,1);
  await f.driver.close();
});
test('follow mismatch after a submitted write remains uncertain and is not resubmitted',async t=>{
  let writes=0;
  const f=fixture(t,{send:async(url,opts)=>{
    if(!url.endsWith('/api/graphql'))return {status:200,headers:{},body:html()};
    if(new URLSearchParams(opts.data).get('fb_api_req_friendly_name')==='usePolarisFollowMutation'){writes++;return {status:200,headers:{},body:'{"data":{}}'};}
    return {status:200,headers:{},body:'{"data":{"user":{"pk":"234","username":"target_account","friendship_status":{"following":false,"outgoing_request":false}}}}'};
  }});
  await f.driver.login();await assert.rejects(f.driver.follow('target_account',true,()=>{}),{code:'RESULT_UNCERTAIN'});assert.equal(writes,1);await f.driver.close();
});
test('prefixed errors, checkpoints and rate limits are not success',()=>{
  assert.throws(()=>parseResponse({status:200,body:'for (;;);{"error":1357054}'}),{code:'INSTAGRAM_REJECTED'});
  assert.throws(()=>parseResponse({status:200,body:'{"message":"challenge_required"}'}),{code:'NEEDS_ACTION'});
  assert.throws(()=>parseResponse({status:429,body:''}),{code:'RATE_LIMITED'});
  assert.throws(()=>parseResponse({status:302,body:''}),{code:'NEEDS_ACTION'});
});
test('only the observed unrelated Accounts Center text error can be ignored on an explicit read',()=>{
  const path=['fx_identity_management','screen_resources_v3','name_editor_content','revert_name_confirmation'];
  const response={status:200,body:JSON.stringify({errors:[{path}],data:{fxim_identity_for_id:{full_name:'Test'}}})};
  assert.throws(()=>parseResponse(response),{code:'INSTAGRAM_REJECTED'});
  assert.equal(parseResponse(response,{ignoredErrorPaths:[path]}).data.fxim_identity_for_id.full_name,'Test');
  assert.throws(()=>parseResponse({status:200,body:'{"errors":[{"path":["fxim_update_identity_name"]}]}'},{ignoredErrorPaths:[path]}),{code:'INSTAGRAM_REJECTED'});
});
test('username likes include photo carousels and choose actual newest date over a pinned first item',async t=>{
  const f=fixture(t);await f.driver.login();f.driver.user=async()=>({username:'target_account'});
  f.driver.graphql=async()=>({data:{xdt_api__v1__feed__user_timeline_graphql_connection:{edges:[
    {node:{media_type:8,user:{username:'target_account'},code:'older-pinned',taken_at:100}},
    {node:{media_type:8,user:{username:'target_account'},code:'latest-carousel',taken_at:300}},
    {node:{media_type:2,user:{username:'target_account'},code:'reel',taken_at:500}},
    {node:{media_type:1,user:{username:'wrong_account'},code:'wrong',taken_at:900}},
  ]}}});
  let selected,target;f.driver.like=async(url,enabled,submitted)=>{selected=url;submitted();return {verified:true,liked:enabled};};
  await f.driver.likeLatest('target_account',value=>target=value);
  assert.equal(selected,'https://www.instagram.com/p/latest-carousel/');assert.equal(target.username,'target_account');await f.driver.close();
});
test('name reads bind canonical Instagram identity, not the opaque GraphQL node ID',async t=>{
  const f=fixture(t);await f.driver.login();let canonical='456';
  f.driver.centerQuery=async()=>({data:{fxim_identity_for_id:{id:'opaque-node-id',canonical_id:canonical,identity_type:'IG_USER',username:'test_account',full_name:'Test Name',screen_rules:{name:{cooldown_status:false}}}}});
  assert.equal((await f.driver.name()).name,'Test Name');canonical='other-id';
  await assert.rejects(f.driver.name(),{code:'IDENTITY_UNVERIFIED'});await f.driver.close();
});
test('explicit direct login never prepares a proxy, allows the actual local country and resets on close',async t=>{
  let proxyCalls=0,directCalls=0,transportOptions;
  const f=fixture(t,{driver:{prepare:async()=>{proxyCalls++;throw Error('Must not use a proxy');},
    prepareDirect:async()=>{directCalls++;return {location:{country:'JP'},networkMode:'direct',expiresAt:new Date(1100000).toISOString()};}}});
  const factory=f.driver.transportFactory;f.driver.transportFactory=opts=>{transportOptions=opts;return factory(opts);};
  const result=await f.driver.login({network:'direct'});
  assert.equal(result.proxyUsed,false);assert.equal(proxyCalls,0);assert.equal(directCalls,1);
  assert.equal(transportOptions.proxy,null);assert.equal(transportOptions.networkMode,'direct');
  await assert.rejects(f.driver.login({network:'proxy'}),{code:'CLOSE_REQUIRED'});
  await f.driver.close();assert.equal(f.driver.networkMode,'proxy');
});
test('direct HTTP transport has no proxy agent and disables environment proxy discovery',async()=>{
  let options;const t=new HttpTransport({networkMode:'direct',proxy:null,cookies:[],identity:{userAgent:'test',languages:['en']},
    request:async opts=>{options=opts;return {status:200,headers:{},data:'{}'};}});
  await t.send('https://www.instagram.com/');assert.equal(options.httpsAgent,undefined);assert.equal(options.proxy,false);t.close();
});
test('failed direct connection does not fall back to a paid proxy',async t=>{
  let calls=0;const f=fixture(t,{driver:{prepare:async()=>{calls++;},prepareDirect:async()=>{throw Error('offline');}}});
  await assert.rejects(f.driver.login({network:'direct'}),{code:'DIRECT_UNAVAILABLE'});assert.equal(calls,0);assert.equal(f.requests.length,0);await f.driver.close();
});
