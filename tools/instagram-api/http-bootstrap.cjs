function documents(html) {
  const result=[];
  for (const match of html.matchAll(/<script\b[^>]*type="application\/json"[^>]*>([\s\S]*?)<\/script>/g)) {
    try {result.push(JSON.parse(match[1]));} catch {}
  }
  return result;
}
function visit(value, run) {
  if (!value || typeof value !== 'object') return;
  run(value);
  for (const v of Object.values(value)) if (v && typeof v === 'object') visit(v,run);
}
function bootstrap(html) {
  const modules={}, objects=[];
  for (const doc of documents(html)) visit(doc, value => {
    if (Array.isArray(value) && typeof value[0]==='string' && value[2] && typeof value[2]==='object' && !Array.isArray(value[2]))
      modules[value[0]]=value[2];
    if (!Array.isArray(value)) objects.push(value);
  });
  return {modules,objects,viewer:modules.PolarisViewer?.data || null};
}
function formTokens(parsed) {
  const m=parsed.modules,token=m.DTSGInitialData?.token,lsd=m.LSD?.token;
  if (!token || !lsd) throw Error('Authenticated form tokens missing');
  return {av:m.CurrentUserInitialData?.NON_FACEBOOK_USER_ID || '0',__user:'0',__a:'1',__d:'www',__comet_req:'7',
    fb_dtsg:token,lsd,jazoest:'2'+[...token].reduce((sum,c)=>sum+c.charCodeAt(0),0),
    __spin_r:String(m.SiteData?.__spin_r || ''),__spin_b:String(m.SiteData?.__spin_b || 'trunk'),__spin_t:String(m.SiteData?.__spin_t || '')};
}
module.exports={documents,visit,bootstrap,formTokens};
