const fs=require('fs'),path=require('path');
const {ActionError,username,postUrl}=require('./browser.cjs');
const {readSession,saveSession}=require('./session.cjs');
const {prepareAccountProxy}=require('./proxy.cjs');
const {HttpTransport}=require('./http-transport.cjs');
const {bootstrap,formTokens}=require('./http-bootstrap.cjs');
const queries=require('./http-queries.cjs');
const {validateProfilePatch}=require('./profile.cjs');
const {validateName}=require('./name.cjs');
const fail=(code,message,status=409)=>{throw new ActionError(code,message,status);};
function parseResponse(response,{ignoredErrorPaths=[]}={}) {
  if (response.status===429) fail('RATE_LIMITED','Instagram rate-limited this HTTP request; no automatic retry was made',429);
  if (response.status>=300 && response.status<400) fail('NEEDS_ACTION','Instagram redirected this session; no browser fallback was opened');
  let value;
  try {value=typeof response.body==='string'?JSON.parse(response.body.replace(/^for \(;;\);/,'')):response.body;}catch{fail('HTTP_RESPONSE_INVALID','Instagram did not return the expected JSON response',502);}
  if (value?.challenge || value?.checkpoint_url || /challenge_required|checkpoint_required|login_required/i.test(value?.message||''))
    fail('NEEDS_ACTION','Instagram requires session verification; no browser fallback was opened');
  const errors=value?.errors?.filter(e=>!ignoredErrorPaths.some(p=>JSON.stringify(p)===JSON.stringify(e.path)));
  if (response.status>=400 || value?.error || errors?.length || ['fail','error'].includes(value?.status))
    fail('INSTAGRAM_REJECTED','Instagram rejected the direct HTTP request',502);
  return value;
}
class HttpDriver {
  constructor({account,dataDir,apiPort=4115,browserIdentity,prepare,prepareDirect,transportFactory,now=Date.now}) {
    Object.assign(this,{account,dataDir,apiPort,now});this.backend='http';this.state='closed';this.identity=null;this.context=null;
    this.country=account.requestedCountry||account.creationLocation?.country;
    this.fingerprint=browserIdentity||require('../instagram-signup/fingerprint.cjs').generate(account.id,this.country);
    this.prepare=prepare||(()=>prepareAccountProxy(this.country,dataDir));
    this.prepareDirect=prepareDirect||require('./proxy.cjs').prepareDirectConnection;this.networkMode='proxy';
    this.transportFactory=transportFactory||(options=>new HttpTransport(options));
    this.transport=null;this.tokens=null;this.viewer=null;
  }
  async open() {
    if(this.transport)return;
    const saved=readSession(this.dataDir,this.account);
    if(!saved || !saved.storageState.cookies.some(c=>c.name==='sessionid'&&c.value&&(c.expires<=0||c.expires*1000>this.now())))
      fail('SAVED_SESSION_REQUIRED','An active encrypted saved session is required; no password login or browser fallback is used');
    this.state='opening';let proxy;
    try{proxy=await(this.networkMode==='direct'?this.prepareDirect():this.prepare());}catch{this.state='connection-unavailable';fail(this.networkMode==='direct'?'DIRECT_UNAVAILABLE':'PROXY_UNAVAILABLE',this.networkMode==='direct'?'Could not verify the direct internet connection':'Could not prepare the account-country proxy',503);}
    if((this.networkMode==='proxy'&&proxy.location?.country!==this.country)||Date.parse(proxy.expiresAt)<=this.now())fail('PROXY_MISMATCH','The verified connection does not match the requested mode');
    this.connectionExpiresAt=proxy.expiresAt;
    this.transport=this.transportFactory({proxy:this.networkMode==='direct'?null:proxy,networkMode:this.networkMode,cookies:saved.storageState.cookies,identity:this.fingerprint,now:this.now});
    // Compatibility with the shared encrypted-session writer. This is a data
    // snapshot adapter, not a Playwright context; it never starts a browser.
    this.context={storageState:async()=>({cookies:structuredClone(this.transport.cookies),origins:saved.storageState.origins||[]})};
    fs.writeFileSync(path.join(this.dataDir,'connection-check.json'),JSON.stringify({country:proxy.location?.country,accountCountry:this.country,backend:'http',networkMode:this.networkMode,proxyUsed:this.networkMode==='proxy',
      configurationSource:proxy.configurationSource,observedAt:new Date(this.now()).toISOString(),expiresAt:proxy.expiresAt}),{mode:0o600});
    this.state='opened';
  }
  check() {
    if(!this.transport)fail('LOGIN_REQUIRED','Open the saved HTTP session first');
    if(this.now()>=Date.parse(this.connectionExpiresAt)){this.state='connection-expired';this.identity=null;fail('CONNECTION_EXPIRED','The verified proxy window expired; close and reconnect the HTTP session');}
  }
  async document(pathname='/') {
    this.check();
    const response=await this.transport.send('https://www.instagram.com'+pathname,{headers:{'Sec-Fetch-Mode':'navigate','Sec-Fetch-Dest':'document','Sec-Fetch-Site':'none'}});
    if(response.status===429)fail('RATE_LIMITED','Instagram rate-limited the page bootstrap; no retry was made',429);
    if(response.status!==200 || typeof response.body!=='string')fail('NEEDS_ACTION','Instagram did not return a usable authenticated page');
    const parsed=bootstrap(response.body),viewer=parsed.viewer;
    const cookieId=this.transport.cookies.find(c=>c.name==='ds_user_id')?.value;
    if(!viewer?.id||viewer.username!==this.account.username||viewer.id!==cookieId){this.state='unverified';this.identity=null;fail('IDENTITY_UNVERIFIED','The HTTP response does not identify the selected signed-in account');}
    try{this.tokens=formTokens(parsed);}catch{fail('TOKEN_UNAVAILABLE','Instagram did not provide current authenticated form tokens');}
    this.viewer=viewer;return parsed;
  }
  async login({network}={}) {
    if(network!==undefined){
      if(!['proxy','direct'].includes(network))fail('INVALID_NETWORK','Choose proxy or direct',400);
      if(this.transport&&network!==this.networkMode)fail('CLOSE_REQUIRED','Close the current connection before switching network mode');
      this.networkMode=network;
    }
    await this.open();return {...await this.verify(),network:this.networkMode,proxyUsed:this.networkMode==='proxy'};
  }
  async verify() {
    await this.document('/');this.identity=this.account.username;this.state='ready';this.verifiedAt=new Date(this.now()).toISOString();
    await saveSession(this);return {username:this.identity,source:'authenticated-http-viewer-and-session-id',backend:'http',observedAt:this.verifiedAt};
  }
  async ready(){this.check();if(this.state!=='ready'||this.identity!==this.account.username)fail('LOGIN_REQUIRED','Verify the selected HTTP session first');}
  async graphql(kind,variables={}) {
    await this.ready();const definition=queries[kind];if(!definition)fail('QUERY_UNAVAILABLE','The requested HTTP operation has not been traced',501);
    const p=new URLSearchParams({...this.tokens,fb_api_caller_class:'RelayModern',fb_api_req_friendly_name:definition.name,
      variables:JSON.stringify({...structuredClone(definition.variables),...variables}),doc_id:definition.id,server_timestamps:'true'});
    return parseResponse(await this.transport.send('https://www.instagram.com/api/graphql',{method:'POST',data:p.toString(),headers:{
      'Content-Type':'application/x-www-form-urlencoded','X-FB-LSD':this.tokens.lsd,'X-FB-Friendly-Name':definition.name,'X-ASBD-ID':'359341'}}));
  }
  async user(target) {
    username(target);await this.ready();
    const page=await this.document('/'+target+'/');
    const route=page.objects.find(o=>o.rootView?.props?.id&&o.params?.username?.toLowerCase()===target.toLowerCase());
    const id=route?.rootView?.props?.id;
    if(!/^\d+$/.test(id||''))fail('PROFILE_UNAVAILABLE','Could not resolve the requested profile identity');
    const data=await this.graphql('profile',{id});const user=data.data?.user;
    if(!user||String(user.pk||user.id)!==id||user.username?.toLowerCase()!==target.toLowerCase())fail('PROFILE_UNAVAILABLE','Instagram returned a different profile');
    return user;
  }
  followHistory(){return new (require('./follow-history.cjs').FollowHistory)(this.dataDir,this.account);}
  async followStatus(target){
    username(target);await this.ready();const user=await this.user(target),status=user.friendship_status;
    if(typeof status?.following!=='boolean'||typeof status?.outgoing_request!=='boolean')fail('FRIENDSHIP_UNAVAILABLE','Cannot determine the current follow state');
    const record=this.followHistory().record(target,String(user.pk||user.id),status,this.now());
    return {...record,verified:true,verification:'live-instagram',backend:'http'};
  }
  async follow(target,enabled=true,submitted=()=>{}) {
    username(target);await this.ready();if(target.toLowerCase()===this.account.username.toLowerCase())fail('SELF_FOLLOW','Cannot follow the signed-in account',400);
    const history=this.followHistory();
    const skip=record=>{
      if(record?.state==='uncertain')fail('FOLLOW_UNCERTAIN','A previous follow change is unresolved. Check its live status before sending another request');
      if(enabled&&['following','pending'].includes(record?.state))return {username:target,following:record.following,requested:record.requested,changed:false,skipped:true,reason:record.state==='pending'?'request-pending':'already-followed',verified:true,verification:'saved-follow-history',verifiedAt:record.verifiedAt,backend:'http'};
    };
    const cached=skip(history.find(target));if(cached)return cached;
    const before=await this.user(target),status=before.friendship_status,id=String(before.pk||before.id);
    if(typeof status?.following!=='boolean'||typeof status?.outgoing_request!=='boolean')fail('FRIENDSHIP_UNAVAILABLE','Cannot determine the current follow state');
    const renamed=skip(history.find(target,id));if(renamed)return renamed;
    const active=status.following||status.outgoing_request;
    if(active!==enabled){history.record(target,id,'uncertain',this.now());submitted();await this.graphql(enabled?'follow':'unfollow',{target_user_id:id});}
    const after=(await this.user(target)).friendship_status;
    if(typeof after?.following!=='boolean'||typeof after?.outgoing_request!=='boolean'||(after.following||after.outgoing_request)!==enabled)fail('RESULT_UNCERTAIN','The follow write was sent but a fresh HTTP read does not confirm it');
    history.record(target,id,after,this.now());await saveSession(this);
    return {username:target,following:after.following,requested:after.outgoing_request,changed:active!==enabled,verified:true,verification:'live-instagram',backend:'http'};
  }
  async profile() {
    await this.ready();await this.document('/');const v=this.viewer;
    return {username:v.username,bio:v.biography,name:v.full_name,editableFields:['bio'],profilePhoto:{present:v.has_profile_pic},
      websiteEditable:false,websiteReason:'Link editing is outside this API',displayNameEndpointAvailable:true,backend:'http'};
  }
  async centerQuery(kind,variables={}) {
    await this.ready();const definition=queries[kind];
    const response=await this.transport.send('https://accountscenter.instagram.com/',{headers:{'Sec-Fetch-Mode':'navigate','Sec-Fetch-Dest':'document','Sec-Fetch-Site':'same-site'}});
    if(response.status!==200||typeof response.body!=='string')fail('NEEDS_ACTION','Accounts Center did not return authenticated HTTP form tokens');
    const parsed=bootstrap(response.body);let tokens;
    try{tokens=formTokens(parsed);}catch{fail('TOKEN_UNAVAILABLE','Accounts Center did not return usable authenticated form tokens');}
    delete tokens.__d;tokens.__comet_req='24';
    const p=new URLSearchParams({...tokens,fb_api_caller_class:'RelayModern',fb_api_req_friendly_name:definition.name,
      variables:JSON.stringify({...structuredClone(definition.variables),...variables}),doc_id:definition.id,server_timestamps:'true'});
    return parseResponse(await this.transport.send('https://accountscenter.instagram.com/api/graphql/',{method:'POST',data:p.toString(),headers:{
      'Content-Type':'application/x-www-form-urlencoded','Origin':'https://accountscenter.instagram.com','Referer':'https://accountscenter.instagram.com/',
      'X-FB-LSD':tokens.lsd,'X-FB-Friendly-Name':definition.name,'X-ASBD-ID':'359341'}}),kind==='name'?{
        // The native editor returns this same unrelated text-resource error.
        // Identity/name/cooldown fields below still must be present and bound.
        ignoredErrorPaths:[['fx_identity_management','screen_resources_v3','name_editor_content','revert_name_confirmation']]}:{});
  }
  async name(){
    await this.profile();const result=await this.centerQuery('name',{identity_id:this.viewer.fbid});
    const identity=result.data?.fxim_identity_for_id;
    if(!identity||identity.username!==this.account.username||identity.canonical_id!==this.viewer.fbid||identity.identity_type!=='IG_USER'||typeof identity.full_name!=='string'||typeof identity.screen_rules?.name?.cooldown_status!=='boolean')
      fail('IDENTITY_UNVERIFIED','Accounts Center did not identify the selected account');
    return {name:identity.full_name,editable:identity.screen_rules?.name?.cooldown_status!==true,changeLimit:'Twice within 14 days',backend:'http'};
  }
  async updateName(input,submitted=()=>{}) {
    const {name}=validateName(input),before=await this.name();
    if(before.name===name)return {name,changed:false,verified:true,changeLimit:before.changeLimit,backend:'http'};
    if(!before.editable)fail('NAME_COOLDOWN','Instagram currently prevents another display-name change');
    const vars={client_mutation_id:require('crypto').randomUUID(),identity_ids:[this.viewer.fbid],full_name:name};
    // Fetch the editor/tokens before marking submission; centerQuery performs
    // its own read bootstrap but never retries the mutation.
    submitted();const result=await this.centerQuery('updateName',vars);
    if(result.data?.fxim_update_identity_name?.error)fail('INSTAGRAM_REJECTED','Accounts Center rejected this display-name change');
    const after=await this.name();if(after.name!==name)fail('RESULT_UNCERTAIN','Name was submitted but a fresh HTTP editor read does not confirm it');
    await saveSession(this);return {name,changed:true,verified:true,changeLimit:after.changeLimit,backend:'http'};
  }
  async updateProfile(input,submitted=()=>{}) {
    const patch=validateProfilePatch(input),before=await this.profile();
    if(before.bio===patch.bio)return {username:this.account.username,bio:patch.bio,changed:false,verified:true,backend:'http'};
    const body=new URLSearchParams({biography:patch.bio,chaining_enabled:'on',external_url:this.viewer.external_url||'',first_name:this.viewer.full_name,username:this.account.username,
      fb_dtsg:this.tokens.fb_dtsg,jazoest:this.tokens.jazoest});
    submitted();parseResponse(await this.transport.send('https://www.instagram.com/api/v1/web/accounts/edit/',{method:'POST',data:body.toString(),headers:{'Content-Type':'application/x-www-form-urlencoded'}}));
    const after=await this.profile();if(after.bio!==patch.bio)fail('RESULT_UNCERTAIN','Bio was submitted but a fresh HTTP read does not confirm it');
    await saveSession(this);return {username:this.account.username,bio:patch.bio,changed:true,verified:true,backend:'http'};
  }
  async rest(pathname,{method='GET',data,headers={}}={}) {
    await this.ready();return parseResponse(await this.transport.send('https://www.instagram.com'+pathname,{method,data,headers}));
  }
  async media(id,code) {
    if(!/^\d+$/.test(String(id)))fail('INVALID_MEDIA','Invalid media identity',400);
    const response=await this.rest('/api/v1/media/'+id+'/info/'),item=response.items?.[0];
    if(!item || String(item.pk||item.id?.split('_')[0])!==String(id) || (code&&item.code!==code))
      fail('MEDIA_UNAVAILABLE','Instagram did not return the requested post');
    return item;
  }
  async post(url) {
    url=postUrl(url);const u=new URL(url),code=u.pathname.split('/')[2],page=await this.document(u.pathname);
    const route=page.objects.find(o=>o.media_id && o.media_owner_id && o.polaris_preload);
    if(!route)fail('MEDIA_UNAVAILABLE','Could not resolve this Instagram post');
    return this.media(String(route.media_id),code);
  }
  async like(url,enabled=true,submitted=()=>{}) {
    await this.ready();url=postUrl(url);const item=await this.post(url);
    if(typeof item.has_liked!=='boolean')fail('LIKE_STATE_UNAVAILABLE','Cannot determine this post’s like state');
    const id=String(item.pk||item.id.split('_')[0]),changed=item.has_liked!==enabled;
    if(changed){
      const input={actor_id:this.viewer.fbid,client_mutation_id:'1',media_id:id,tracking_token:item.organic_tracking_token||''};
      if(enabled)input.container_module='single_post';
      submitted();await this.graphql(enabled?'like':'unlike',{input});
    }
    const after=await this.media(id,item.code);
    if(after.has_liked!==enabled)fail('RESULT_UNCERTAIN','Like write was sent but a fresh HTTP read does not confirm it');
    await saveSession(this);return {url,liked:enabled,changed,verified:true,backend:'http'};
  }
  async likeLatest(target,submitted=()=>{}) {
    username(target);await this.user(target);
    const data=await this.graphql('posts',{username:target});
    const nodes=data.data?.xdt_api__v1__feed__user_timeline_graphql_connection?.edges?.map(e=>e.node)||[];
    const photos=nodes.filter(n=>[1,8].includes(n.media_type)&&n.user?.username?.toLowerCase()===target.toLowerCase()&&/^[A-Za-z0-9_-]+$/.test(n.code||'')&&Number.isFinite(n.taken_at));
    if(!photos.length)fail('NO_ACCESSIBLE_POSTS','No accessible dated photo posts were returned for this profile');
    photos.sort((a,b)=>b.taken_at-a.taken_at);
    const url='https://www.instagram.com/p/'+photos[0].code+'/';
    return {...await this.like(url,true,()=>submitted({username:target,url})),username:target};
  }
  async comment(url,text,submitted=()=>{}) {
    if(typeof text!=='string'||!text.trim()||text.length>2200)fail('INVALID_COMMENT','Comment must contain 1–2200 characters',400);
    url=postUrl(url);const item=await this.post(url),id=String(item.pk||item.id.split('_')[0]);
    submitted();const result=await this.graphql('comment',{data:{comment_text:text,media_id:id},root_connections:[
      'client:POLARIS_'+id+':__PolarisPostComments__comments_connection_connection(input:{"sort_order":"popular"})']});
    const created=result.data?.xig_comment_create?.comment,commentId=created?.pk||created?.id;
    if(!commentId||created.text!==text||created.user?.username!==this.account.username)
      fail('RESULT_UNCERTAIN','The comment response did not confirm the expected author and text');
    const fresh=await this.rest('/api/v1/media/'+id+'/comments/?can_support_threading=true&permalink_enabled=false&target_comment_id='+encodeURIComponent(commentId));
    if(!fresh.comments?.some(c=>String(c.pk||c.id)===String(commentId)&&c.text===text&&c.user?.username===this.account.username))
      fail('RESULT_UNCERTAIN','Comment was sent but a fresh HTTP read does not confirm it');
    await saveSession(this);return {url,text,commentId:String(commentId),verified:true,backend:'http'};
  }
  async stagePhoto(file) {
    await this.ready();const bytes=fs.readFileSync(file),meta=await require('sharp')(bytes,{limitInputPixels:40000000}).metadata();
    if(meta.format!=='jpeg'||!meta.width||!meta.height)fail('INVALID_IMAGE','The staged image must be normalized JPEG',400);
    const id=String(this.now()),entity='fb_uploader_'+id;
    const response=parseResponse(await this.transport.send('https://i.instagram.com/rupload_igphoto/'+entity,{method:'POST',data:bytes,headers:{
      'Content-Type':'image/jpeg','Sec-Fetch-Site':'same-site','Offset':'0','X-Entity-Length':String(bytes.length),'X-Entity-Name':entity,'X-Entity-Type':'image/jpeg',
      'X-Instagram-Rupload-Params':JSON.stringify({media_type:1,upload_id:id,upload_media_height:meta.height,upload_media_width:meta.width,provenance_metadata:JSON.stringify({origin:['EXTERNAL']})})}}));
    if(String(response.upload_id)!==id)fail('RESULT_UNCERTAIN','Instagram did not confirm the staged image identity');
    return id;
  }
  async upload(file,caption,submitted=()=>{}) {
    await this.ready();if(typeof caption!=='string'||caption.length>2200)fail('INVALID_CAPTION','Caption must be at most 2200 characters',400);
    submitted();const uploadId=await this.stagePhoto(file);
    const fields={caption,clips_share_preview_to_feed:'1',disable_comments:'0',like_and_view_counts_disabled:'0',media_share_flow:'creation_flow',source_type:'library',upload_id:uploadId,
      video_subtitles_enabled:'0',jazoest:this.tokens.jazoest,fb_dtsg:this.tokens.fb_dtsg};
    const response=await this.rest('/api/v1/media/configure/',{method:'POST',data:new URLSearchParams(fields).toString(),headers:{'Content-Type':'application/x-www-form-urlencoded'}});
    const created=response.media,id=created?.pk||created?.id?.split('_')[0],code=created?.code;
    if(!id||!code)fail('RESULT_UNCERTAIN','Publish was sent but Instagram did not confirm a post identity');
    const persisted=await this.media(String(id),code);
    if(persisted.user?.username!==this.account.username || (persisted.caption?.text||'')!==caption)
      fail('RESULT_UNCERTAIN','Publish was sent but a fresh HTTP read does not confirm owner and caption');
    await saveSession(this);return {shared:true,url:'https://www.instagram.com/p/'+code+'/',caption,verified:true,backend:'http'};
  }
  async photoBytes(url) {
    const response=await this.transport.send(url,{media:true,binary:true});
    if(response.status!==200)fail('PHOTO_UNAVAILABLE','Could not read the persisted profile image',502);
    return Buffer.from(response.body);
  }
  async updatePhoto(file,submitted=()=>{},{onlyIfMissing=false}={}) {
    await this.profile();if(onlyIfMissing&&this.viewer.has_profile_pic===true)return {changed:false,skipped:true,reason:'profile-picture-already-set',verified:true,backend:'http'};
    if(onlyIfMissing&&this.viewer.has_profile_pic!==false)fail('PROFILE_UNVERIFIED','Cannot determine whether this account already has a profile picture');
    const expected=fs.readFileSync(file),{imageDifference}=require('./image.cjs');
    if(this.viewer.has_profile_pic && await imageDifference(expected,await this.photoBytes(this.viewer.profile_pic_url_hd||this.viewer.profile_pic_url))<8)
      return {changed:false,removed:false,verified:true,backend:'http'};
    submitted();const uploadId=await this.stagePhoto(file);await this.graphql('photo',{upload_id:uploadId});
    for(let attempt=0;attempt<4;attempt++){
      await this.profile();
      if(this.viewer.has_profile_pic && await imageDifference(expected,await this.photoBytes(this.viewer.profile_pic_url_hd||this.viewer.profile_pic_url))<16){
        await saveSession(this);return {changed:true,removed:false,verified:true,backend:'http'};
      }
      if(attempt<3)await new Promise(resolve=>setTimeout(resolve,1500));
    }
    fail('RESULT_UNCERTAIN','Photo was sent but fresh HTTP image comparison does not confirm it');
  }
  async removePhoto(submitted=()=>{}) {
    await this.profile();if(!this.viewer.has_profile_pic)return {changed:false,removed:true,verified:true,backend:'http'};
    submitted();await this.graphql('removePhoto');await this.profile();
    if(this.viewer.has_profile_pic)fail('RESULT_UNCERTAIN','Photo removal was sent but a fresh HTTP read does not confirm it');
    await saveSession(this);return {changed:true,removed:true,verified:true,backend:'http'};
  }
  async diagnostic(){return {backend:'http',state:this.state,network:this.networkMode,proxyUsed:this.networkMode==='proxy',verifiedIdentity:this.identity,connectionExpiresAt:this.connectionExpiresAt};}
  async close(){try{if(this.transport&&this.state==='ready'&&this.identity===this.account.username)await saveSession(this);}finally{this.transport?.close();this.transport=null;this.context=null;this.tokens=null;this.viewer=null;this.identity=null;this.state='closed';this.networkMode='proxy';}}
}
module.exports={HttpDriver,parseResponse};
