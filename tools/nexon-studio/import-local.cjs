"use strict";
const fs = require("node:fs"),
  path = require("node:path"),
  os = require("node:os"),
  { spawn } = require("node:child_process");
const home = os.homedir();
const { Vault } = require(
  path.join(home, "projects/nexon-studio/lib/vault.cjs"),
);
const v = new Vault(path.join(home, ".local/share/nexon-studio"));
const a = v.data.accounts[0];
if (
  !a?.emailVerifiedAt ||
  !a?.freshLoginVerifiedAt ||
  !a.password ||
  !a.nexonTag
)
  throw Error("The original account is not fully verified");
const config = JSON.parse(
  fs.readFileSync(
    path.join(home, ".local/share/soop-studio/config.json"),
    "utf8",
  ),
);
const input =
  "const args=" +
  JSON.stringify({
    app: config.app,
    account: {
      email: a.email,
      password: a.password,
      nexonTag: a.nexonTag,
      country: a.country,
      fullName: a.fullName,
      dateOfBirth: a.dateOfBirth,
      emailVerifiedAt: a.emailVerifiedAt,
      freshLoginVerifiedAt: a.freshLoginVerifiedAt,
      signupJobId: a.id,
    },
  }) +
  ";\n" +
  String.raw`
process.chdir(args.app);const rq=require('module').createRequire(args.app+'/package.json');rq('dotenv').config({quiet:true});
(async()=>{const m=rq('mongoose');await m.connect(rq('./config/config').MONGO_URI);try{
 const a=args.account;
 const r=await fetch('http://127.0.0.1:3999/api/nexon/owner',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:a.email,jobId:a.signupJobId})});const owner=await r.json();if(!r.ok||!owner.ok||owner.status!=='ok')throw Error('mail_owner_mismatch');
 const A=rq('./models/NexonAccount'),box=rq('./utils/secretBox');await A.init();
 const old=await A.findOne({email:a.email}).select('+password');if(old&&(old.nexonTag!==a.nexonTag||box.decrypt(old.password)!==a.password))throw Error('existing_identity_mismatch');
 const row=await A.findOneAndUpdate({email:a.email},{$setOnInsert:{...a,password:box.encrypt(a.password),source:'verified-local-test',gameAccess:'untested'}},{upsert:true,returnDocument:'after',runValidators:true}).select('+password');
 if(box.decrypt(row.password)!==a.password||!box.isEncrypted(row.password))throw Error('credential_roundtrip_failed');
 console.log(JSON.stringify({ok:true,id:String(row._id),nexonTag:row.nexonTag,emailVerified:!!row.emailVerifiedAt,freshLoginVerified:!!row.freshLoginVerifiedAt,encrypted:true,gameAccess:row.gameAccess}));
}finally{await m.disconnect();}})().catch(e=>{console.log(JSON.stringify({ok:false,error:/^[a-z_]+$/.test(e.message)?e.message:'import_failed'}));process.exitCode=1;});`;
const child = spawn(
  "ssh",
  ["-i", config.sshKey, "-o", "BatchMode=yes", config.host, "node -"],
  { stdio: ["pipe", "pipe", "ignore"] },
);
let out = "";
const timer = setTimeout(() => child.kill(), 60000);
child.stdout.on("data", (d) => (out += d));
child.on("close", (code) => {
  clearTimeout(timer);
  let result;
  try {
    result = JSON.parse(out.trim().split("\n").at(-1));
  } catch {}
  if (!result) result = { ok: false, error: "import_connection_failed" };
  console.log(JSON.stringify(result));
  process.exitCode = code || (!result.ok ? 1 : 0);
});
child.stdin.end(input);
