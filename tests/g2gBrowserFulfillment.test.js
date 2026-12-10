"use strict";
const {test,before,after} = require("node:test");
const assert = require("node:assert/strict");
const {chromium} = require("playwright");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const {readFulfillmentOrder,readFulfillmentPage,advanceDelivery} = require("../utils/g2gBrowserFulfillment");

let browser;
before(async () => {browser = await chromium.launch({headless:true});});
after(async () => {await browser?.close();});
const id="1700000000000TST0-1", sellerId="12345", buyerId="34567", offerId="G000TST";
const args={orderItemId:id,sellerId,buyerId,offerId,purchasedQty:4,refundedQty:1};
const initial={
  order_item_id:id,order_id:id.split("-")[0],offer_id:offerId,seller_id:sellerId,buyer_id:buyerId,
  order_item_status:"preparing",seller_sub_status:"to_deliver",payment_status:"paid",delivery_speed:"manual",
  purchased_qty:4,delivered_qty:1,refunded_qty:1,require_delivery_proof_to_credit_income:false,
  require_delivery_proof:true,total_uploaded_proofs:0,offer_title:"Fixture offer",service_id:"items",brand_id:"game",
  order_inventories:[{upload_reference:"unit-test",content:"private fixture account"}],
  purchase_info:{private:"hidden"},created_at:1700000000000,
};
const API="https://sls.g2g.com";
async function setup(t,options={}) {
  const page=await browser.newPage();
  t.after(()=>page.close());
  const row={...initial,...options.row}, puts=[], gets=[];
  const journalDir=await fs.mkdtemp(path.join(os.tmpdir(),"g2g-confirm-"));
  t.after(()=>fs.rm(journalDir,{recursive:true,force:true}));
  await page.route("https://www.g2g.com/**",route=>{
    const list=route.request().url().includes("/sale?");
    const code=list?String(function() {
      const status=new URL(location.href).searchParams.get("status"), label=status[0].toUpperCase()+status.slice(1);
      document.body.innerHTML='<div role="tab" aria-selected="true">'+label+'</div>';
      let cursor="", proof=false;
      async function load() {
        const params=new URLSearchParams({seller_id:"12345",status:status,include_pending_proof_only:proof?"1":"0"});
        if(status==="all") params.delete("status");
        if(cursor) params.set("next_key",cursor);
        const result=await (await fetch("https://sls.g2g.com/order/list_my_order?"+params)).json();
        cursor=result.payload?.next || "";
        document.getElementById("res").textContent=result.code===4041?"No results found":(result.payload?.results.length || "Empty");
        document.querySelector(".g-pagination button").disabled=!cursor;
      }
      if(status==="completed") {
        const checkbox=document.createElement("input"); checkbox.type="checkbox"; checkbox.setAttribute("aria-label","Orders pending for proof upload");
        checkbox.onchange=()=>{proof=checkbox.checked;cursor="";load();}; document.body.append(checkbox);
      }
      document.body.insertAdjacentHTML("beforeend",'<div id="res"></div><div class="g-pagination"><button><i>navigate_next</i></button></div>');
      document.querySelector(".g-pagination button").onclick=load;
      load();
    }):String(function() {
      const id=location.pathname.split("/").pop(), base="https://sls.g2g.com/order/item/"+id, tail="?seller_id=12345";
      async function put(suffix,data) {return fetch(base+"/"+suffix+tail,{method:"PUT",body:data===undefined?undefined:JSON.stringify(data)});}
      async function mount() {
        const row=(await (await fetch(base+tail)).json()).payload;
        document.body.innerHTML="<div>Order item</div>";
        function button(attr,label,onclick){const b=document.createElement("button");b.setAttribute("data-attr",attr);b.textContent=label;b.onclick=onclick;document.body.append(b);}
        if(row.order_item_status==="preparing"){
          button("order-item-delivery-details-btn","View details",async()=>{
            if(row.seller_sub_status==="to_deliver")await put("start_deliver");
            button("order-item-start-deliver-btn","Start deliver",()=>put("mark_as_delivering"));
          });
        } else {
          document.body.insertAdjacentHTML("beforeend",'<label data-attr="order-item-add-delivered-qty-input"><input type="number"></label>');
          button("order-item-add-delivered-qty-submit-btn","Confirm delivered",()=>put("delivered_qty",{qty:document.querySelector("input").value}));
        }
      }
      mount();
    });
    return route.fulfill({contentType:"text/html",body:'<body><script>('+code+')()</script></body>'});
  });
  async function send(route, status, payload, code=2000) {
    return route.fulfill({status,headers:{"Content-Type":"application/json","Access-Control-Allow-Origin":"*","Access-Control-Allow-Methods":"GET,PUT,OPTIONS","Access-Control-Allow-Headers":"*"},body:JSON.stringify({code,payload})});
  }
  await page.route(API+"/**",async route=>{
    const request=route.request(), url=new URL(request.url());
    if(request.method()==="OPTIONS") return send(route,200,{});
    if(url.pathname==="/order/list_my_order"){
      gets.push(Object.fromEntries(url.searchParams));
      const cursor=url.searchParams.get("next_key");
      if(options.empty) return send(route,404,{},4041);
      return send(route,200,{next:cursor?null:(options.next || "NEXT"),results:[{...row,order_item_id:cursor?"1700000000001TST0-1":id}]});
    }
    if(request.method()==="GET") return send(route,200,row);
    const action=url.pathname.split("/").pop(), qty=request.postData()?Number(JSON.parse(request.postData()).qty):null;
    puts.push({action,qty});
    if(!options.refuse && !options.lag) {
      if(action==="start_deliver") row.seller_sub_status="start_deliver";
      if(action==="mark_as_delivering"){row.seller_sub_status="delivering";row.order_item_status="delivering";}
      if(action==="delivered_qty") row.delivered_qty+=qty;
    }
    return send(route,options.refuse?400:200,{},options.refuse?4002:2000);
  });
  return {page,row,puts,gets,options:{journalDir}};
}

test("order detail projection preserves native proof evidence and strips private buyer and account contents",async t=>{
  const {page}=await setup(t);
  const row=await readFulfillmentOrder(page,id,sellerId);
  assert.equal(row.require_delivery_proof,true);
  assert.equal(row.require_delivery_proof_to_credit_income,false);
  assert.equal(row.total_uploaded_proofs,0);
  assert.equal(row.purchase_info,undefined);
  assert.deepEqual(row.order_inventories,[{upload_reference:"unit-test"}]);
  await assert.rejects(readFulfillmentOrder(page,id,"999"),{code:"UNVERIFIED_SELLER"});
});

test("native Completed proof filter, seller-bound continuation, stale continuation, and Delivering fallback",async t=>{
  const {page,gets}=await setup(t);
  const params={sellerId,status:"completed",pendingProofOnly:true};
  const a=await readFulfillmentPage(page,params);
  assert.equal(a.rows[0].order_item_id,id);
  assert.equal(a.nextKey.g2gBrowser,1);
  assert.equal(gets.at(-1).include_pending_proof_only,"1");
  const b=await readFulfillmentPage(page,{...params,nextKey:a.nextKey});
  assert.equal(b.nextKey,null);
  assert.equal(b.rows[0].order_item_id,"1700000000001TST0-1");
  assert.equal(gets.at(-1).next_key,"NEXT");
  await assert.rejects(readFulfillmentPage(page,{...params,nextKey:{...a.nextKey,cursor:"a".repeat(64)}}),{code:"BROWSER_CURSOR_EXPIRED"});
  await readFulfillmentPage(page,{...params,status:"delivering"});
  assert.equal(gets.at(-1).include_pending_proof_only,"0");
});

test("genuine seller empty queue requires provider empty code plus visible empty selection",async t=>{
  const {page}=await setup(t,{empty:true});
  assert.deepEqual(await readFulfillmentPage(page,{sellerId,status:"preparing"}),{rows:[],nextKey:null});
});

test("native preparation and confirmation use fresh state; cumulative target sends only the increment",async t=>{
  const {page,puts,options}=await setup(t);
  const stage=await advanceDelivery(page,{...args,stage:"start"},options);
  assert.equal(stage.seller_sub_status,"delivering");
  await advanceDelivery(page,{...args,stage:"start"},options);
  const request={...args,stage:"confirm",targetQty:3};
  assert.equal((await advanceDelivery(page,request,options)).delivered_qty,3);
  assert.equal((await advanceDelivery(page,request,options)).delivered_qty,3);
  assert.deepEqual(puts,[{action:"start_deliver",qty:null},{action:"mark_as_delivering",qty:null},{action:"delivered_qty",qty:2}]);
  assert.deepEqual(await fs.readdir(options.journalDir),[]);
});

test("a lost/inconclusive acknowledgement is durable and cannot duplicate an incremental delivery",async t=>{
  const {page,puts,row,options}=await setup(t,{row:{order_item_status:"delivering",seller_sub_status:"delivering"},lag:true});
  const request={...args,stage:"confirm",targetQty:3};
  await assert.rejects(advanceDelivery(page,request,options),{code:"DELIVERY_RESULT_UNKNOWN"});
  await assert.rejects(advanceDelivery(page,request,options),{code:"DELIVERY_RESULT_UNKNOWN"});
  assert.equal(puts.length,1);
  row.delivered_qty=3;
  assert.equal((await advanceDelivery(page,request,options)).delivered_qty,3);
  assert.deepEqual(await fs.readdir(options.journalDir),[]);
  assert.equal(puts.length,1);
});

test("closed, disputed, unpaid and mismatched orders reject before any website submission",async t=>{
  const {page,puts,row,options}=await setup(t,{row:{payment_status:"pending"}});
  const request={...args,stage:"start"};
  await assert.rejects(advanceDelivery(page,request,options),{code:"ORDER_NOT_ACTIONABLE"});
  row.payment_status="paid";row.report_case="complaint";row.report_case_status="open";
  await assert.rejects(advanceDelivery(page,request,options),{code:"ORDER_NOT_ACTIONABLE"});
  row.report_case=false;
  await assert.rejects(advanceDelivery(page,{...request,buyerId:"777"},options),{code:"ORDER_CHANGED"});
  row.order_item_status="cancelled";
  await assert.rejects(advanceDelivery(page,request,options),{code:"ORDER_NOT_ACTIONABLE"});
  assert.equal(puts.length,0);
});

test("All uses the site's unfiltered status and returns a continuation",async t=>{
  const {page,gets}=await setup(t);
  const result=await readFulfillmentPage(page,{sellerId,status:"all"});
  assert.equal(gets[0].status,undefined);
  assert.equal(result.nextKey.status,"all");
});

test("a landed earlier intent releases a later larger target, a rejected increment can retry",async t=>{
  const flags={row:{order_item_status:"delivering",seller_sub_status:"delivering"},lag:true};
  const {page,puts,row,options}=await setup(t,flags);
  await assert.rejects(advanceDelivery(page,{...args,stage:"confirm",targetQty:2},options),{code:"DELIVERY_RESULT_UNKNOWN"});
  row.delivered_qty=2;
  flags.lag=false;
  flags.refuse=true;
  const target={...args,stage:"confirm",targetQty:3};
  await assert.rejects(advanceDelivery(page,target,options),{code:"DELIVERY_STATE_REJECTED"});
  flags.refuse=false;
  assert.equal((await advanceDelivery(page,target,options)).delivered_qty,3);
  assert.deepEqual(puts.map(p=>p.qty),[1,1,1]);
});
