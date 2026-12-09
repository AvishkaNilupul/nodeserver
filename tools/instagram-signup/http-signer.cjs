// Experimental request-only signup protocol, observed 2026-12-09.
// Never launches a browser; no fallback or replay of an uncertain submission.
const crypto=require('crypto'),path=require('path');
const {HttpTransport}=require('../instagram-api/http-transport.cjs');
const {bootstrap}=require('../instagram-api/http-bootstrap.cjs');
const {LocalVault}=require('../epic-signup/local-vault.cjs');
const QUERIES={username:{name:'useCAARegistrationFieldValidationQuery',id:'26387190147557007'},submit:{name:'useCAARegistrationFormSubmitMutation',id:'28427496896889974'},confirmation:{name:'CAAConfirmationFormDesktopQuery',id:'29460993553532058'},confirm:{name:'useCAAFBConfirmationFormSubmitMutation',id:'24050931851170558'}};
class SignupError extends Error {constructor(code,message){super(message);this.code=code;}}
async function encryptPassword(password,config,now=Date.now()) {
 if(!/^\d{1,3}$/.test(String(config?.key_id))||Number(config.key_id)>255||!/^[a-f0-9]{64}$/i.test(config?.public_key||'')||!/^\d+$/.test(String(config?.version)))throw new SignupError('PROTOCOL_CHANGED','Signup password encryption configuration is missing');
 const sodium=require('../instagram-signup-http/node_modules/libsodium-wrappers');await sodium.ready;
 const timestamp=String(Math.floor(now/1000)),key=crypto.randomBytes(32),cipher=crypto.createCipheriv('aes-256-gcm',key,Buffer.alloc(12));cipher.setAAD(Buffer.from(timestamp));
 const encrypted=Buffer.concat([cipher.update(password,'utf8'),cipher.final()]);
 const sealed=Buffer.from(sodium.crypto_box_seal(key,Buffer.from(config.public_key,'hex'))),prefix=Buffer.alloc(4);prefix[0]=1;prefix[1]=Number(config.key_id);prefix.writeUInt16LE(sealed.length,2);
 key.fill(0);return '#PWD_BROWSER:'+config.version+':'+timestamp+':'+Buffer.concat([prefix,sealed,cipher.getAuthTag(),encrypted]).toString('base64');
}
function requestFields(parsed) {
 const m=parsed.modules,s=m.SiteData||{},lsd=m.LSD?.token;if(!lsd)throw new SignupError('PROTOCOL_CHANGED','Signup page did not provide request tokens');
 return {av:'0',__user:'0',__a:'1',__d:'www',__comet_req:'7',lsd,jazoest:'2'+[...lsd].reduce((n,c)=>n+c.charCodeAt(0),0),__spin_r:String(s.__spin_r||s.client_revision||''),__spin_b:String(s.__spin_b||'trunk'),__spin_t:String(s.__spin_t||''),__hsi:String(s.hsi||''),__hs:String(s.haste_session||''),__rev:String(s.client_revision||''),dpr:'2',fb_api_caller_class:'RelayModern',server_timestamps:'true'};
}
function jsonResponse(r) {
 if(r.status===429)throw new SignupError('RATE_LIMITED','Instagram rate limited this signup; no retry was made');
 if(r.status>=300&&r.status<400||/\/accounts\/(?:suspended|disabled)|\/challenge\/|\/checkpoint\//.test(r.headers?.location||''))throw new SignupError('CHALLENGE','Instagram redirected this signup to a verification step');
 let j;try{j=JSON.parse(String(r.body).replace(/^for \(;;\);/,''));}catch{throw new SignupError('PROTOCOL_CHANGED','Instagram returned an unexpected signup response');}
 if(j.challenge||j.checkpoint_url||/challenge_required|checkpoint_required/.test(j.message||''))throw new SignupError('CHALLENGE','Instagram requires verification');
 if(r.status>=400||j.errors?.length||j.error)throw new SignupError('REJECTED','Instagram rejected the signup request; no retry was made');return j;
}
async function runSigner({identity,proxy,country,dataDir,mail,callbacks={},transportFactory,now=Date.now}={}) {
 const fp=require('./fingerprint.cjs').generate(identity.id,country||identity.requestedCountry),transport=(transportFactory|| (options=>new HttpTransport(options)))({proxy,networkMode:identity.networkMode||'proxy',cookies:[],identity:fp});
 let requests=0,downloadedBytes=0,uploadedBytes=0,fields,sequence=0;const result={username:identity.username,finalStage:'failed',backend:'http'};
 const trace=identity.traceSignup?new LocalVault(path.join(dataDir,'signup-traces',identity.id)):null;if(trace){trace.data.trace={id:identity.id,backend:'http',startedAt:new Date(now()).toISOString(),requests:[]};trace.save();}
 const stage=(name,extra={})=>callbacks.onStage?.(name,{...extra,httpSignup:{backend:'http',browserUsed:false,requests,downloadedBytes,uploadedBytes}});
 async function send(url,options={}) {
  requests++;uploadedBytes+=Buffer.byteLength(options.data||'');const r=await transport.send(url,options);downloadedBytes+=Number(r.headers?.['content-length'])||Buffer.byteLength(typeof r.body==='string'?r.body:JSON.stringify(r.body));
  if(trace){trace.data.trace.requests.push({url,method:options.method||'GET',body:options.data||'',status:r.status,responseHeaders:r.headers,responseBody:r.body,at:new Date(now()).toISOString()});trace.save();}return r;
 }
 async function graphql(kind,variables){const q=QUERIES[kind];return jsonResponse(await send('https://www.instagram.com/api/graphql',{method:'POST',data:new URLSearchParams({...fields,__req:(++sequence).toString(36),fb_api_req_friendly_name:q.name,doc_id:q.id,variables:JSON.stringify(variables)}).toString(),headers:{'Content-Type':'application/x-www-form-urlencoded','X-FB-LSD':fields.lsd,'X-FB-Friendly-Name':q.name,Referer:'https://www.instagram.com/accounts/emailsignup/'}}));}
 try {
  await stage('opening',{username:identity.username,fullName:identity.fullName});
  const initial=await send('https://www.instagram.com/',{headers:{'Sec-Fetch-Mode':'navigate','Sec-Fetch-Dest':'document','Sec-Fetch-Site':'none',Accept:'text/html'}});
  if(initial.status!==200)jsonResponse(initial);
  const page=await send('https://www.instagram.com/accounts/emailsignup/',{headers:{'Sec-Fetch-Mode':'navigate','Sec-Fetch-Dest':'document','Sec-Fetch-Site':'none',Accept:'text/html'}});
  if(page.status!==200)jsonResponse(page);
  const parsed=bootstrap(page.body);fields=requestFields(parsed);const encrypted=await encryptPassword(identity.password,parsed.modules.InstagramPasswordEncryption,now());
  const mid=transport.cookies.find(c=>c.name==='mid')?.value;if(!mid)throw new SignupError('PROTOCOL_CHANGED','Signup page did not issue its session identifier');
  const waterfall=crypto.randomUUID(),[year,month,day]=identity.birthDate.split('-').map(Number);
  await stage('filling');
  let available=false;
  for(let attempt=0;attempt<3;attempt++){
   const validation=(await graphql('username',{input:{fetch_username_suggestions:true,field_name:'USERNAME',username:{sensitive_string_value:identity.username}},scale:2})).data?.xfb_caa_registration_field_validation;
   if(validation?.status==='SUCCESS'&&!validation.error?.code){available=true;break;}
   if(validation?.error?.code!=='USER_REGISTER_USERNAME_ERROR')throw new SignupError('REJECTED','Instagram did not approve the username availability check');
   if(attempt<2){identity.username=identity.username.slice(0,21)+String(crypto.randomInt(100000,999999));await stage('filling',{username:identity.username,phase:'username-unavailable-selecting-another'});}
  }
  if(!available)throw new SignupError('REJECTED','Three usernames were unavailable; mailbox and details retained');
  result.username=identity.username;
  const input={actor_id:'0',client_mutation_id:crypto.randomUUID(),machine_id:mid,next_uri:null,reg_data:{birthday_day:day,birthday_month:month,birthday_year:year,contactpoint:{sensitive_string_value:identity.email},contactpoint_type:'EMAIL',custom_gender:'',did_use_age:false,firstname:{sensitive_string_value:''},fullname:{sensitive_string_value:identity.fullName},ig_age_block_data:null,lastname:{sensitive_string_value:''},preferred_pronoun:null,reg_passwd__:{sensitive_string_value:encrypted},sex:null,use_custom_gender:false,username:{sensitive_string_value:identity.username}},sk_pipa_consent_given:null,waterfall_id:waterfall};
  await stage('submitted');const submitted=(await graphql('submit',{input})).data?.caa_registration_homepage_submit;
  if(submitted?.captcha_persist_data)throw new SignupError('CHALLENGE','Instagram requested signup verification');
  if(submitted?.errors?.creation_errors?.length)throw new SignupError('REJECTED','Instagram rejected the signup details; account and mailbox retained');
  const context=submitted?.context?.ntf_context;if(!context)throw new SignupError('PROTOCOL_CHANGED','Signup did not return an email-confirmation context');
  const confirmation=(await graphql('confirmation',{args:{context},scale:2})).data?.caa_registration;
  if(confirmation?.constants?.confirmation_code_length!==6||String(confirmation?.content?.confirmation_page?.contactpoint_type).toUpperCase()!=='EMAIL')throw new SignupError('PROTOCOL_CHANGED','The signup confirmation flow changed');
  await stage('verification');const code=await mail.pollCode(identity,{timeout:120000});if(!/^\d{6}$/.test(code||''))throw new SignupError('EMAIL_TIMEOUT','No fresh Instagram confirmation code arrived; signup retained');
  await stage('confirming');const confirmed=(await graphql('confirm',{input:{actor_id:'0',client_mutation_id:crypto.randomUUID(),conf_code:{sensitive_string_value:code},ig_reg_data:context,machine_id:mid,sk_pipa_consent_given:null,waterfall_id:waterfall,youth_consent_decision_time:null}})).data?.xfb_caa_registration_confirmation_submit;
  const createdId=confirmed?.created_user_id;if(!createdId)throw new SignupError('PROTOCOL_CHANGED','Confirmation did not verify account creation');
  const home=await send('https://www.instagram.com/',{headers:{'Sec-Fetch-Mode':'navigate','Sec-Fetch-Dest':'document','Sec-Fetch-Site':'same-origin'}});
  if(home.status!==200)jsonResponse(home);
  const viewer=bootstrap(home.body).viewer;
  if(!viewer?.id||String(viewer.id)!==String(createdId)||viewer.username!==identity.username||!transport.cookies.some(c=>c.name==='sessionid'&&c.value)||transport.cookies.find(c=>c.name==='ds_user_id')?.value!==String(viewer.id))throw new SignupError('IDENTITY_UNVERIFIED','Confirmation was submitted but the expected signed-in account could not be verified');
  result.finalStage='created';const saved=await stage('created',{source:'instagram-http-viewer',username:identity.username,storageState:{cookies:structuredClone(transport.cookies),origins:[]}});result.cookiesSaved=saved?.cookiesSaved===true;return result;
 }catch(error){result.finalStage=error.code==='CHALLENGE'?'challenge':error.code==='EMAIL_TIMEOUT'?'needs-action':'failed';await stage(result.finalStage,{error:error instanceof SignupError?error.message:'HTTP signup stopped; encrypted diagnostic retained',phase:error.code||'HTTP_ERROR'});return result;}
 finally{transport.close();if(trace){trace.data.trace.finishedAt=new Date(now()).toISOString();trace.save();}}
}
module.exports={runSigner,encryptPassword,requestFields,jsonResponse,QUERIES,SignupError};
