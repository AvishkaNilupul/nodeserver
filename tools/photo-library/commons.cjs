const axios=require('axios');
const AGENT='LocalPhotoLibrary/1.0 (personal Wikimedia Commons photo browser)';
function text(value=''){return String(value).replace(/<[^>]*>/g,'').replace(/&#(x[0-9a-f]+|\d+);/gi,(_,n)=>{const i=n[0].toLowerCase()==='x'?parseInt(n.slice(1),16):Number(n);return i>0&&i<=0x10ffff?String.fromCodePoint(i):''}).replace(/&(?:amp|quot|apos|lt|gt|nbsp);/g,x=>({'&amp;':'&','&quot;':'"','&apos;':"'",'&lt;':'<','&gt;':'>','&nbsp;':' '})[x]).trim();}
function mediaUrl(raw){const u=new URL(raw);if(u.protocol!=='https:'||!['upload.wikimedia.org','thumb.wikimedia.org'].includes(u.hostname)||u.username||u.password||u.port||!u.pathname.startsWith('/wikipedia/commons/'))throw Error('Invalid Wikimedia image URL');return u.href;}
function normalized(page){
 const i=page.imageinfo?.[0],m=i?.extmetadata||{},license=text(m.LicenseShortName?.value);if(!i||i.mime!=='image/jpeg'||i.mediatype!=='BITMAP'||i.width<600||i.height<400)return null;
 if(!/^(?:CC0(?: 1\.0)?|Public domain|CC BY(?:-SA)? [1-4]\.0)$/i.test(license))return null;
 if(/\b(?:map|logo|flag|diagram|coat of arms)\b/i.test(page.title))return null;
 let image;try{image=mediaUrl(i.thumburl||i.url)}catch{return null}
 const source=new URL(i.descriptionurl);if(source.protocol!=='https:'||source.hostname!=='commons.wikimedia.org'||!source.pathname.startsWith('/wiki/File:'))return null;
 const artist=text(m.Artist?.value)||'See source for photographer';const licenseUrl=text(m.LicenseUrl?.value)||(license.match(/^CC BY(-SA)? ([1-4]\.0)$/i)?'https://creativecommons.org/licenses/'+(license.includes('-SA')?'by-sa':'by')+'/'+license.match(/[1-4]\.0/)[0]+'/':'');
 const credit=`Photo: ${artist} · ${license}\n${source.href}`+(licenseUrl?'\n'+licenseUrl:'');
 return {id:String(page.pageid),title:text(page.title).replace(/^File:/,'').replace(/_/g,' '),artist,license,source:source.href,licenseUrl,description:text(m.ImageDescription?.value).slice(0,1200),image,width:i.width,height:i.height,credit,captionCredit:credit+(license.startsWith('CC BY-SA')?'\nImage resized; shared under the same license.':license.startsWith('CC BY')?'\nImage resized.':'')};
}
async function search(query,offset=0,{request=axios.get}={}){
 if(typeof query!=='string'||!query.trim()||query.length>160)throw Error('Enter a place or photo topic (up to160 characters)');
 if(!Number.isInteger(offset)||offset<0||offset>500)throw Error('Invalid results page');
 const {data}=await request('https://commons.wikimedia.org/w/api.php',{params:{action:'query',generator:'search',gsrsearch:query.trim()+' filetype:bitmap',gsrnamespace:6,gsrlimit:24,gsroffset:offset,prop:'imageinfo',iiprop:'url|size|mime|mediatype|extmetadata',iiurlwidth:1280,format:'json',formatversion:2},headers:{'User-Agent':AGENT},timeout:25000,proxy:false,maxContentLength:5*1024*1024});
 if(data.error)throw Error('Wikimedia could not complete this search');
 const pages=data.query?.pages||[];return {photos:(Array.isArray(pages)?pages:Object.values(pages)).sort((a,b)=>(a.index||0)-(b.index||0)).map(normalized).filter(Boolean),next:data.continue?.gsroffset??null};
}
async function download(photo,{request=axios.get}={}){
 const {data}=await request(mediaUrl(photo.image),{headers:{'User-Agent':AGENT},responseType:'arraybuffer',timeout:30000,proxy:false,maxRedirects:0,maxContentLength:16*1024*1024});
 const sharp=require('sharp'),bytes=Buffer.from(data),meta=await sharp(bytes,{limitInputPixels:40000000}).metadata();if(meta.format!=='jpeg')throw Error('The source did not return a JPEG photo');return sharp(bytes).rotate().resize(1080,1080,{fit:'inside',withoutEnlargement:true}).jpeg({quality:90}).toBuffer();
}
module.exports={search,download,normalized,mediaUrl,text};
