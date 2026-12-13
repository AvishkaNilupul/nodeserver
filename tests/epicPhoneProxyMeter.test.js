const test=require('node:test'),assert=require('node:assert/strict');
const {EventEmitter}=require('node:events'),http=require('node:http'),net=require('node:net'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createProxy,createTrafficMeter}=require('../extension/epic-claim-helper-android/phone/residential-proxy.cjs');
const listen=s=>new Promise(resolve=>s.listen(0,'127.0.0.1',()=>resolve(s.address().port)));
test('live and closed upstream sockets count both directions once, without storing payloads',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'epic-proxy-meter-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const file=path.join(dir,'traffic.json'),m=createTrafficMeter({file,now:()=>1000});
 const a=Object.assign(new EventEmitter(),{bytesWritten:100,bytesRead:200,password:'SECRET',url:'SECRET'}),b=Object.assign(new EventEmitter(),{bytesWritten:20,bytesRead:30});
 m.track(a);m.track(a);m.track(b);assert.equal(m.snapshot().totalBytes,350);a.emit('close');a.emit('close');
 assert.equal(m.snapshot().totalBytes,350);assert.equal(m.snapshot().connections,2);assert.equal(m.snapshot().activeConnections,1);
 b.bytesRead=50;assert.equal(m.snapshot().totalBytes,370);assert.equal(m.flush(),true);
 const raw=fs.readFileSync(file,'utf8');assert.equal(raw.includes('SECRET'),false);assert.equal(fs.statSync(file).mode&0o777,0o600);
 assert.notEqual(createTrafficMeter().snapshot().runId,m.snapshot().runId);
 assert.equal(createTrafficMeter({file:'/dev/null/traffic.json'}).flush(),false);
});
test('HTTP forwarding authenticates upstream and meters the actual upload/download stream',async t=>{
 const upload=Buffer.alloc(4096,65),download=Buffer.alloc(8192,66);let auth;
 const upstream=http.createServer((req,res)=>{auth=req.headers['proxy-authorization'];let bytes=0;req.on('data',d=>{bytes+=d.length});req.on('end',()=>{assert.equal(bytes,upload.length);res.end(download);});});
 t.after(()=>upstream.close());const port=await listen(upstream);
 const proxy=createProxy({host:'127.0.0.1',port,username:'fixture',password:'secret'});t.after(()=>proxy.close());const local=await listen(proxy);
 const body=await new Promise((resolve,reject)=>{const r=http.request({host:'127.0.0.1',port:local,method:'POST',path:'http://unit.test/claim',headers:{'content-length':upload.length}},s=>{const parts=[];s.on('data',d=>parts.push(d));s.on('end',()=>resolve(Buffer.concat(parts)));});r.on('error',reject);r.end(upload);});
 assert.deepEqual(body,download);assert.equal(auth,'Basic '+Buffer.from('fixture:secret').toString('base64'));
 const m=proxy.trafficSnapshot();assert.ok(m.sentBytes>=upload.length);assert.ok(m.receivedBytes>=download.length);
});
test('CONNECT forwards opaque bytes unchanged and counts tunnel traffic as it flows',async t=>{
 const sockets=[];const upstream=http.createServer();upstream.on('connect',(req,socket)=>{sockets.push(socket);socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');socket.on('data',data=>socket.write(data));});
 t.after(()=>{for(const s of sockets)s.destroy();upstream.close();});const port=await listen(upstream);
 const proxy=createProxy({host:'127.0.0.1',port,username:'fixture',password:'secret'});t.after(()=>proxy.close());const local=await listen(proxy),payload=Buffer.alloc(16384,77);
 await new Promise((resolve,reject)=>{const s=net.connect(local,'127.0.0.1',()=>s.write('CONNECT unit.test:443 HTTP/1.1\r\nHost: unit.test:443\r\n\r\n'));t.after(()=>s.destroy());let header=Buffer.alloc(0),body=Buffer.alloc(0),ready=false;
 s.on('error',reject);s.on('data',d=>{if(!ready){header=Buffer.concat([header,d]);const end=header.indexOf('\r\n\r\n');if(end<0)return;assert.match(header.subarray(0,end).toString(),/200 Connection Established/);ready=true;d=header.subarray(end+4);s.write(payload);}body=Buffer.concat([body,d]);if(body.length>=payload.length){assert.deepEqual(body,payload);resolve();}});});
 const m=proxy.trafficSnapshot();assert.ok(m.sentBytes>=payload.length);assert.ok(m.receivedBytes>=payload.length);
});
test('upstream authentication refusal stays a failure and never falls back to the target',async t=>{
 const upstream=http.createServer();upstream.on('connect',(_req,socket)=>socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nConnection: close\r\n\r\n'));t.after(()=>upstream.close());const port=await listen(upstream);
 const proxy=createProxy({host:'127.0.0.1',port,username:'fixture',password:'secret'});t.after(()=>proxy.close());const local=await listen(proxy);
 const response=await new Promise((resolve,reject)=>{const s=net.connect(local,'127.0.0.1',()=>s.write('CONNECT must-not-contact.invalid:443 HTTP/1.1\r\nHost: must-not-contact.invalid:443\r\n\r\n'));let result='';s.on('data',d=>{result+=d});s.on('error',reject);s.on('end',()=>resolve(result));});
 assert.match(response,/502 Bad Gateway/);
});
