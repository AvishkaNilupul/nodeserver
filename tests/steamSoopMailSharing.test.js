const test = require("node:test");
const assert = require("node:assert/strict");
const axios = require("axios");
const sales = require("../utils/steamSales");
const outlook = require("../utils/outlookGraphReader");

test("Steam stock permits SOOP sharing while refusing other uses and missing Steam ownership", async () => {
  const cases = [
    {uses:["steam"],ok:true},
    {uses:["steam","soop"],ok:true},
    {uses:["steam","soop","epic"],ok:false},
    {uses:["steam","other"],ok:false},
    {uses:["soop"],ok:false},
    {uses:[],ok:false},
    {uses:["steam","soop"],status:"unknown",ok:false},
  ];
  for (const [i,c] of cases.entries()) {
    sales._setDeps({outlook:{checkInbox:async()=>({status:c.status||"live",uses:c.uses})}});
    const result=await sales._shared.checkInbox(`case${i}@example.test`,{fresh:true});
    assert.equal(result.ok,c.ok,JSON.stringify(c));
  }
  sales._setDeps({outlook});
});

test("Steam buyer reads cannot expose SOOP or Microsoft mail from a shared inbox", async () => {
  const original=axios.post;
  const oldUrl=process.env.OUTLOOK_PROXY_URL, oldToken=process.env.OUTLOOK_PROXY_TOKEN;
  process.env.OUTLOOK_PROXY_URL="http://mail.example.test";
  process.env.OUTLOOK_PROXY_TOKEN="test-only";
  const receivedDateTime="2026-12-25T00:00:00Z";
  const messages=[
    {id:"steam",from:"noreply@steampowered.com",receivedDateTime},
    {id:"soop",from:"no_reply@sooplive.com",receivedDateTime},
    {id:"microsoft",from:"account-security-noreply@accountprotection.microsoft.com",receivedDateTime},
  ];
  try {
    axios.post=async(_url,body)=>{
      assert.equal(body.kind,"steam");
      return {data:{ok:true,messages,message:messages.find(m=>m.id===body.id)}};
    };
    const result=await outlook.readMailFor({inboxAddress:"shared@example.test",sinceIso:"2026-12-24T00:00:00Z",kind:"steam"});
    assert.deepEqual(result.messages.map(m=>m.id),["steam"]);
    for(const messageId of ["soop","microsoft"])
      await assert.rejects(outlook.readOneMessage({inboxAddress:"shared@example.test",messageId,kind:"steam"}),{code:"not_found"});
  } finally {
    axios.post=original;
    for(const [key,value] of [["OUTLOOK_PROXY_URL",oldUrl],["OUTLOOK_PROXY_TOKEN",oldToken]])
      if(value===undefined) delete process.env[key]; else process.env[key]=value;
  }
});
