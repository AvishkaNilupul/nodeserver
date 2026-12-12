const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {createHash}=require('node:crypto');
const {createClient}=require('../utils/g2gProofSessionClient');
const id='1795812441649QR7H-1';
async function setup(t, overrides={}){
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'g2g-proof-session-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const bytes=Buffer.from('89504e470d0a1a0a00000000','hex'),file=path.join(dir,'original.png');await fs.writeFile(file,bytes);
 const item={order_item_id:id,seller_id:'5700688',buyer_id:'1234',offer_id:'G123ABC',order_item_status:'completed',require_delivery_proof:true,purchased_qty:1,refunded_qty:0,delivered_qty:1,total_uploaded_proofs:0};
 let reads=0,writes=0;
 const mp={g2gSellerId:()=>item.seller_id,g2gOrder:async()=>({...item,total_uploaded_proofs:reads++?1:0}),g2gUploadDeliveryProof:async(got,data,opts)=>{writes++;assert.equal(got,id);assert.deepEqual(data,bytes);assert.equal(opts.contentType,'image/png');},...overrides};
 const input={sellerId:item.seller_id,buyerId:item.buyer_id,offerId:item.offer_id,purchasedQty:1,refundedQty:0,deliveredQty:1,proofCount:0,path:file,contentType:'image/png',sha256:createHash('sha256').update(bytes).digest('hex')};
 return {client:createClient(mp),input,mp,item,writes:()=>writes};
}
test('uploads original evidence and requires an increased proof count',async t=>{const s=await setup(t);assert.deepEqual(await s.client.uploadEvidence(id,s.input),{uploaded:true,orderItemId:id,proofCount:1});assert.equal(s.writes(),1)});
test('wrong buyer and changed original are rejected before upload',async t=>{const s=await setup(t);await assert.rejects(s.client.uploadEvidence(id,{...s.input,buyerId:'4321'}),{code:'PROOF_BEFORE_SUBMIT'});s.mp.g2gOrder=async()=>s.item;await assert.rejects(s.client.uploadEvidence(id,{...s.input,sha256:'invalid'}),{code:'INVALID_EVIDENCE'});assert.equal(s.writes(),0)});
test('an uncertain upload outcome remains unconfirmed for journal review',async t=>{const s=await setup(t,{g2gUploadDeliveryProof:async()=>{throw Error('timeout')}});await assert.rejects(s.client.uploadEvidence(id,s.input),{code:'PROOF_UPLOAD_UNCONFIRMED'})});
test('unchanged proof count after attachment is not acknowledged',async t=>{const s=await setup(t);s.mp.g2gOrder=async()=>s.item;await assert.rejects(s.client.uploadEvidence(id,s.input),{code:'PROOF_UPLOAD_UNCONFIRMED'});assert.equal(s.writes(),1)});

test('symlinked original cannot be uploaded',async t=>{const s=await setup(t);const link=path.join(path.dirname(s.input.path),'link.png');await fs.symlink(s.input.path,link);await assert.rejects(s.client.uploadEvidence(id,{...s.input,path:link}),{code:'PROOF_BEFORE_SUBMIT'});assert.equal(s.writes(),0)});
test('wrong seller after submission remains unconfirmed',async t=>{const s=await setup(t);let reads=0;s.mp.g2gOrder=async()=>reads++?{...s.item,seller_id:'9999',total_uploaded_proofs:1}:s.item;await assert.rejects(s.client.uploadEvidence(id,s.input),{code:'PROOF_UPLOAD_UNCONFIRMED'});assert.equal(s.writes(),1)});
test('original video MIME is preserved by the session adapter',async t=>{const s=await setup(t);const bytes=Buffer.from('000000186674797069736f6d00000000','hex');const file=path.join(path.dirname(s.input.path),'original.mp4');await fs.writeFile(file,bytes);let sent=false;s.mp.g2gUploadDeliveryProof=async(id,data,opts)=>{sent=true;assert.equal(opts.contentType,'video/mp4');assert.equal(opts.fileName,'original.mp4');assert.deepEqual(data,bytes)};const r=await s.client.uploadEvidence(id,{...s.input,path:file,contentType:'video/mp4',sha256:createHash('sha256').update(bytes).digest('hex')});assert.equal(r.uploaded,true);assert.equal(sent,true)});

test("fresh order eligibility is checked before the main login attaches proof", async t => {
  const s = await setup(t);
  for (const changes of [
    {require_delivery_proof: false}, {delivered_qty: 0}, {refunded_qty: 1},
    {total_uploaded_proofs: null}, {total_uploaded_proofs: 150}, {order_item_status: "cancelled"},
  ]) {
    s.mp.g2gOrder = async () => ({...s.item, ...changes});
    const input = {...s.input, proofCount: changes.total_uploaded_proofs ?? 0};
    await assert.rejects(s.client.uploadEvidence(id, input), {code: "PROOF_BEFORE_SUBMIT"});
  }
  assert.equal(s.writes(), 0);
});

test("staging failure is retryable, but the same error from readback requires review", async t => {
  const s = await setup(t);
  const interrupted = async () => { throw Object.assign(Error(), {code: "PROOF_BEFORE_SUBMIT"}); };
  s.mp.g2gUploadDeliveryProof = interrupted;
  await assert.rejects(s.client.uploadEvidence(id, s.input), {code: "PROOF_BEFORE_SUBMIT"});
  s.mp.g2gOrder = async () => s.item;
  s.mp.g2gUploadDeliveryProof = async () => { s.mp.g2gOrder = interrupted; };
  await assert.rejects(s.client.uploadEvidence(id, s.input), {code: "PROOF_UPLOAD_UNCONFIRMED"});
});

test("a raw order read is mandatory for desktop receipts and never required for originals", async t => {
  const s = await setup(t);
  let reads = 0, submissions = 0;
  s.mp.g2gOrder = async (got, opts) => {
    reads++;
    assert.equal(got, id);
    assert.equal(opts.source, "main_session");
    throw Error("seller session unavailable");
  };
  const desktop = require("../utils/g2gProofSessionClient").createDesktopClient(s.mp, {
    uploadEvidence: async () => { submissions++; return {uploaded: true}; },
  });
  await assert.rejects(desktop.uploadEvidence(id, s.input, () => true), {code: "PROOF_BEFORE_SUBMIT"});
  assert.equal(submissions, 0);
  assert.equal((await desktop.uploadEvidence(id, s.input)).uploaded, true);
  assert.equal(submissions, 1);
  assert.equal(reads, 1);
});

test("a lost native receipt response stays uncertain after a successful preflight", async t => {
  const s = await setup(t);
  let submissions = 0;
  const desktop = require("../utils/g2gProofSessionClient").createDesktopClient(s.mp, {
    uploadEvidence: async () => {
      submissions++;
      throw Object.assign(Error("missing acknowledgement"), { code: "PROOF_UPLOAD_UNCONFIRMED" });
    },
  });
  await assert.rejects(desktop.uploadEvidence(id, s.input, () => true), {code: "PROOF_UPLOAD_UNCONFIRMED"});
  assert.equal(submissions, 1);
  assert.equal(s.writes(), 0);
});
