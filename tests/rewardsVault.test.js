"use strict";
process.env.CRED_SECRET = "synthetic-test-only-reward-key";
const test = require("node:test"), assert = require("node:assert/strict"), fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { validate, createVault } = require("../utils/rewardsVault");
const express = require("express"), {createRouters}=require("../routes/rewardsStudioRoutes");
const code="ABCDE-FGHIJ-KLMNO-PQRST-UVWXY", id="fixture_quest", secret="synthetic-rewards-publisher-secret-01234567890123456789";
const body=()=>({version:1,account:"fixture",reportedAt:new Date().toISOString(),rewards:[{id,title:"Fixture reward",url:"https://rewards.bing.com/earn/quest/"+id,kind:"code",code,claimedAt:new Date().toISOString()}]});
test("vault encrypts, deduplicates, rejects reassignment and never lists reward values",()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"reward-vault-"));try{
 const vault=createVault(dir),rows=validate(body(),"fixture");vault.save(rows);vault.save(rows);
 assert.equal(vault.list().length,1);assert.equal(vault.reveal(id),code);assert(!JSON.stringify(vault.list()).includes(code));
 assert(!fs.readFileSync(path.join(dir,"reward-vault.json"),"utf8").includes(code));assert.equal(fs.statSync(path.join(dir,"reward-vault.json")).mode&511,384);
 assert.throws(()=>vault.save([{...rows[0],code:"different"}]),/changed/);assert.equal(vault.reveal(id),code);
 assert.throws(()=>validate({...body(),account:"other"},"fixture"),/scope/);assert.throws(()=>validate({...body(),cookies:[]},"fixture"),/scope/);
 }finally{fs.rmSync(dir,{recursive:true,force:true})}
});
test("HTTP reward write is scoped; reveal requires superadmin, 2FA and same origin",async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"reward-http-")),vault=createVault(dir);const settings=require("../utils/settings"),old=settings.getRequire2fa;settings.getRequire2fa=()=>true;
 const {router,reporter}=createRouters({vault,store:{read:()=>null},getConfig:()=>({account:"fixture",secret}),limiter:(_q,_s,n)=>n()});
 const app=express();app.use(express.json());app.use(reporter);app.use((q,_s,n)=>{if(q.get("x-role"))q.session={admin:{role:q.get("x-role"),tfa:q.get("x-tfa")==="yes"}};n()});app.use(router);
 const server=await new Promise(r=>{const s=app.listen(0,"127.0.0.1",()=>r(s))}),base="http://127.0.0.1:"+server.address().port;
 try{
 const write=headers=>fetch(base+"/api/rewards-studio/rewards",{method:"POST",headers:{"content-type":"application/json",...headers},body:JSON.stringify(body())});
 assert.equal((await write({})).status,401);let r=await write({authorization:"Bearer "+secret});assert.equal(r.status,200);assert(!(await r.text()).includes(code));
 for(const [role,tfa,origin,expected] of [["","",base,401],["admin","yes",base,403],["superadmin","no",base,403],["superadmin","yes","https://other.example",403],["superadmin","yes",base,200]]){
 r=await fetch(base+"/api/rewards-studio/rewards/"+id+"/reveal",{method:"POST",headers:{accept:"application/json","x-role":role,"x-tfa":tfa,origin}});assert.equal(r.status,expected);if(expected===200){assert.equal((await r.json()).code,code);assert.equal(r.headers.get("cache-control"),"no-store")}}
 r=await fetch(base+"/api/rewards-studio/status",{headers:{"x-role":"superadmin","x-tfa":"yes"}});assert(!(await r.text()).includes(code));
 }finally{settings.getRequire2fa=old;await new Promise(r=>server.close(r));fs.rmSync(dir,{recursive:true,force:true})}
});
