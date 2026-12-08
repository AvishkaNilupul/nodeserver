const axios = require('axios');
const HttpsProxyAgent = require('https-proxy-agent');
const {ActionError} = require('./browser.cjs');

function allowed(url, media = false) {
  const u = new URL(url);
  if (u.protocol !== 'https:' || u.port || u.username || u.password ||
      !(u.hostname === 'www.instagram.com' || (u.hostname==='accountscenter.instagram.com' && /^\/(?:api\/graphql\/?)?$/.test(u.pathname)) || (u.hostname==='i.instagram.com' && /^\/rupload_igphoto\/fb_uploader_\d+$/.test(u.pathname)) || (media && /(^|\.)(?:cdninstagram\.com|fbcdn\.net)$/.test(u.hostname))))
    throw new ActionError('INVALID_REMOTE', 'Remote URL is outside the Instagram transport allowlist', 400);
  return u;
}
function cookieHeader(cookies, url, now = Date.now()) {
  const u = new URL(url);
  return cookies.filter(c => c.value && (c.expires <= 0 || c.expires * 1000 > now) &&
    (c.domain.startsWith('.') ? u.hostname === c.domain.slice(1) || u.hostname.endsWith(c.domain) : u.hostname === c.domain) &&
    (u.pathname === c.path || u.pathname.startsWith(c.path.endsWith('/') ? c.path : c.path + '/')) &&
    (!c.secure || u.protocol === 'https:'))
    .sort((a,b) => b.path.length-a.path.length).map(c => c.name+'='+c.value).join('; ');
}
function updateCookies(cookies, headers, url, now = Date.now()) {
  const host = new URL(url).hostname;
  for (const line of headers || []) {
    const parts = line.split(';'), at = parts[0].indexOf('=');
    if (at <= 0) continue;
    const c = {name: parts[0].slice(0,at).trim(), value: parts[0].slice(at+1), domain: host, path:'/', expires:-1, httpOnly:false, secure:false, sameSite:'Lax'};
    for (const part of parts.slice(1)) {
      const i = part.indexOf('='), key = (i < 0 ? part : part.slice(0,i)).trim().toLowerCase(), val = i < 0 ? '' : part.slice(i+1).trim();
      if (key === 'domain') c.domain = '.' + val.replace(/^\./,'').toLowerCase();
      if (key === 'path' && val.startsWith('/')) c.path = val;
      if (key === 'expires' && Number.isFinite(Date.parse(val))) c.expires = Date.parse(val)/1000;
      if (key === 'max-age' && /^-?\d+$/.test(val)) c.maxAge = Number(val);
      if (key === 'secure') c.secure = true;
      if (key === 'httponly') c.httpOnly = true;
      if (key === 'samesite' && /^(strict|lax|none)$/i.test(val)) c.sameSite = val[0].toUpperCase()+val.slice(1).toLowerCase();
    }
    if (c.maxAge !== undefined) {c.expires = now/1000+c.maxAge;delete c.maxAge;}
    if (!(host === c.domain.replace(/^\./,'') || (c.domain.startsWith('.') && host.endsWith(c.domain))) ||
        !/(^|\.)instagram\.com$/.test(c.domain.replace(/^\./,''))) continue;
    const index = cookies.findIndex(old => old.name === c.name && old.domain === c.domain && old.path === c.path);
    if (index >= 0) cookies.splice(index,1);
    if (c.expires <= 0 && c.expires !== -1) continue;
    if (c.expires > 0 && c.expires*1000 <= now) continue;
    cookies.push(c);
  }
}
class HttpTransport {
  constructor({proxy, networkMode='proxy', cookies, identity, request = axios.request, now = Date.now}) {
    this.cookies = structuredClone(cookies); this.identity = identity; this.request = request;this.now=now;
    if(!['proxy','direct'].includes(networkMode))throw new ActionError('INVALID_NETWORK','Choose proxy or direct',400);
    this.agent = networkMode==='direct'?undefined:new HttpsProxyAgent({host:proxy.host,port:proxy.port,auth:proxy.username+':'+proxy.password});
  }
  async send(url, {method='GET', data, headers={}, media=false, binary=false}={}) {
    const u = allowed(url,media), instagram = ['www.instagram.com','i.instagram.com','accountscenter.instagram.com'].includes(u.hostname);
    const defaults = {'User-Agent':this.identity.userAgent,'Accept-Language':this.identity.languages.join(',')};
    if (instagram) {
      defaults.Cookie = cookieHeader(this.cookies,url,this.now());
      defaults['X-CSRFToken'] = this.cookies.find(c=>c.name==='csrftoken' && (c.expires<=0 || c.expires*1000>this.now()))?.value || '';
      defaults['X-IG-App-ID']='936619743392459';
      defaults['X-Requested-With']='XMLHttpRequest';
      defaults['Sec-Fetch-Site']='same-origin';defaults['Sec-Fetch-Mode']='cors';defaults['Sec-Fetch-Dest']='empty';
      defaults['sec-ch-ua']=this.identity.secChUa;
      defaults['sec-ch-ua-mobile']=this.identity.secChUaMobile;
      defaults['sec-ch-ua-platform']=this.identity.secChUaPlatform;
      defaults.Referer='https://www.instagram.com/';
      defaults.Origin='https://www.instagram.com';
    }
    let result;
    try {result = await this.request({url,method,data,headers:{...defaults,...headers},httpsAgent:this.agent,
      proxy:false,timeout:60000,maxRedirects:0,validateStatus:()=>true,responseType:binary?'arraybuffer':'text',maxContentLength:25*1024*1024,maxBodyLength:15*1024*1024});}
    catch {throw new ActionError('HTTP_TRANSPORT_FAILED','Instagram HTTP connection failed; no automatic mutation retry was made',502);}
    if (instagram) updateCookies(this.cookies,result.headers['set-cookie'],url,this.now());
    return {status:result.status,headers:result.headers,body:result.data};
  }
  close() {this.agent?.destroy();}
}
module.exports={HttpTransport,cookieHeader,updateCookies,allowed};
