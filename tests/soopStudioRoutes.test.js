const test=require('node:test'),assert=require('node:assert/strict'),http=require('node:http');
const express=require('express');
test('studio route requires local transport and a dedicated bearer before running imports',async t=>{
 const app=express();app.use(express.json());app.use(require('../routes/soopStudioRoutes'));const server=http.createServer(app);await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>server.close(r)));
 const base='http://127.0.0.1:'+server.address().port+'/internal/soop-studio/import';
 for(const headers of [{'x-forwarded-for':'127.0.0.1'},{forwarded:'for=127.0.0.1'},{origin:'http://localhost'}])assert.equal((await fetch(base,{method:'POST',headers})).status,403);
 const r=await fetch(base,{method:'POST',headers:{Authorization:'Bearer fixture-invalid'}});assert.equal(r.status,401);assert.equal((await r.json()).reason,'authentication_failed');
});
