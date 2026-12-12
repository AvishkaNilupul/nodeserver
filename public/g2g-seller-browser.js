"use strict";

function mountG2gSellerBrowser(panel, api) {
  const prefix = "/marketplaces/g2g/browser";
  panel.replaceChildren(document.getElementById("g2gSellerBrowserTemplate").content.cloneNode(true));
  const find = selector => panel.querySelector(selector);
  const state = find("[data-browser-status]");
  const summary = find("[data-browser-summary]");
  const rows = find("[data-browser-rows]");
  const check = find("[data-browser-check]");
  const form = find("[data-browser-orders]");
  const submit = form.querySelector("button");
  const queue = form.elements.queue;
  const lookup = find("[data-browser-lookup]");
  const lookupResult = find("[data-browser-lookup-result]");
  const lookupSubmit = lookup.querySelector("button");
  const offerForm = find("[data-browser-offer]");
  const offerResult = find("[data-browser-offer-result]");
  const offerSubmit = offerForm.querySelector("button");
  let desktopState = "unavailable";
  let busy = false;
  const connected = () => desktopState === "ready";
  const canLookup = () => connected() || desktopState === "sign_in_required";

  const states = {
    ready: "Connected to the G2G seller account.",
    sign_in_required: "Seller browser signed out. Enter the order item ID below to look up delivery proof using the saved G2G login.",
    verification_required: "Complete G2G verification on the private seller desktop.",
    wrong_seller: "Sign in with the configured seller on the private seller desktop.",
    unverified_seller: "The browser could not confirm the configured seller account.",
    unavailable: "The seller browser could not confirm the G2G page.",
  };

  function showReadFailure(output, error) {
    output.textContent = error.message;
    // A session can expire after the last check or while Seller Orders is loading.
    if (error.message === "The seller browser is busy. Try again shortly." ||
        error.message === "G2G could not find this seller order.") return;
    desktopState = "unavailable";
    state.textContent = "Check the connection again before reading orders.";
  }

  function clearOrders() {
    rows.replaceChildren();
    rows.hidden = true;
    summary.textContent = "";
  }

  function controls(pending) {
    busy = pending;
    check.disabled = pending;
    queue.disabled = pending || !connected();
    submit.disabled = pending || !connected();
    lookupSubmit.disabled = pending || !canLookup();
    lookup.elements.orderItemId.disabled = pending;
    offerSubmit.disabled = pending || !connected();
    offerForm.elements.offerId.disabled = pending;
    for (const button of panel.querySelectorAll("button[data-order-item]"))
      button.disabled = pending || !connected();
  }

  async function readStatus() {
    if (busy) return;
    controls(true);
    clearOrders();
    state.textContent = "Checking the seller browser…";
    offerResult.textContent = "";
    lookupResult.replaceChildren();
    try {
      const { data } = await api(prefix + "/status");
      desktopState = data.state;
      state.textContent = states[data.state] || states.unavailable;
    } catch (error) {
      desktopState = "unavailable";
      state.textContent = error.message;
    } finally {
      controls(false);
    }
  }

  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (busy || !connected()) return;
    controls(true);
    clearOrders();
    summary.textContent = "Reading the queue on G2G…";
    try {
      const { data } = await api(prefix + "/orders", { method: "POST", body: { queue: queue.value } });
      const count = data.orders.length;
      const label = queue.selectedOptions[0].textContent;
      const declared = data.counts[data.queue];
      let result = label + " · " + count + (count === 1 ? " order shown" : " orders shown");
      if (Number.isInteger(declared) && declared !== count) result += " · " + declared + " in queue";
      if (!data.complete) result += " · Partial queue";
      summary.textContent = result;
      for (const order of data.orders) {
        const line = document.createElement("li");
        const fields = [order.orderItemId, order.title, order.status];
        if (order.purchasedQty != null) fields.push("Qty " + order.purchasedQty);
        if (order.amount != null) fields.push([order.amount, order.currency].filter(x => x != null).join(" "));
        line.textContent = fields.filter(x => x != null && x !== "").join(" · ");
        const details = document.createElement("button");
        details.type = "button";
        details.className = "btn";
        details.textContent = "Read details";
        details.dataset.orderItem = order.orderItemId;
        details.dataset.action = "detail";
        line.append(" ", details);
        rows.append(line);
      }
      rows.hidden = count === 0;
    } catch (error) {
      showReadFailure(summary, error);
    } finally {
      controls(false);
    }
  });
  async function queueEvidence(orderItemId,file,output) {
    const url = prefix + "/evidence/" + encodeURIComponent(orderItemId);
    if (file.size <= 8 * 1024 * 1024) {
      const body = new FormData();
      body.set("media",file);
      return api(url,{method:"POST",body});
    }
    if (file.size > 100_000_000) throw new Error("Videos support up to 100 MB per file.");
    if (file.type.startsWith("image/") && file.size > 25 * 1024 * 1024) throw new Error("Images support up to 25 MB per file.");
    output.textContent = "Checking the original file…";
    const digest = await crypto.subtle.digest("SHA-256",await file.arrayBuffer());
    const sha256 = Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,"0")).join("");
    const {data:{uploadId,chunkSize}} = await api(url+"/uploads",{method:"POST",body:{sha256,size:file.size}});
    const session = url+"/uploads/"+encodeURIComponent(uploadId);
    for(let offset=0,index=0;offset<file.size;offset+=chunkSize,index++) {
      output.textContent = "Uploading " + Math.floor(offset*100/file.size) + "%…";
      await api(session+"/"+index,{method:"PUT",headers:{"Content-Type":"application/octet-stream"},body:file.slice(offset,offset+chunkSize)});
    }
    output.textContent = "Verifying the uploaded file…";
    return api(session+"/finish",{method:"POST",body:{}});
  }
  async function readDetail(orderItemId, detail) {
    detail.textContent = "Reading the order on G2G…";
    try {
      const { data } = await api(prefix + "/order", { method: "POST", body: { orderItemId } });
      if (data.orderItemId !== orderItemId) throw new Error("The returned order did not match the requested item.");
      if (data.source === "main_session") {
        desktopState = "sign_in_required";
        state.textContent = states.sign_in_required;
      }
      const fields = [
        ["Order", data.orderItemId], ["Title", data.title], ["Order status", data.status], ["Seller status", data.sellerStatus], ["Offer", data.offerId],
        ["Service", data.serviceId], ["Purchased", data.purchasedQty], ["Delivered", data.deliveredQty],
        ["Refunded", data.refundedQty], ["Unit price", data.unitPrice == null ? null : [data.unitPrice, data.currency].filter(x => x != null).join(" ")],
      ];
      detail.textContent = fields.filter(([, value]) => value != null).map(([label, value]) => label + " " + value).join(" · ");
      const actions = document.createElement("div");
      actions.className = "mp-actions";
      if (connected()) {
        for (const [action, label] of [["open-order", "Open in seller browser"], ["open-chat", "Open buyer chat"]]) {
          const open = document.createElement("button");
          open.type = "button";
          open.className = "btn";
          open.textContent = label;
          open.dataset.action = action;
          open.dataset.orderItem = data.orderItemId;
          actions.append(open);
        }
        const message = document.createElement("output");
        message.setAttribute("role", "status");
        actions.append(message);
      }
      if (["delivering","completed"].includes(data.status)) {
        const attach = document.createElement("form");
        const label = document.createElement("label");
        label.textContent = "Original delivery screenshot or video";
        const file = document.createElement("input");
        file.type = "file";
        file.required = true;
        file.accept = ".jpg,.jpeg,.png,.gif,.mp4,.mov,.3gp,.wmv,.avi,.flv";
        label.append(file);
        const send = document.createElement("button");
        send.type = "submit"; send.className = "btn"; send.textContent = "Queue delivery proof";
        const feedback = document.createElement("output");
        feedback.setAttribute("role","status");
        attach.append(label,send,feedback);
        attach.addEventListener("submit",async event => {
          event.preventDefault();
          const original = file.files[0];
          if (!original || send.disabled) return;
          send.disabled = true;
          try {
            const result = await queueEvidence(data.orderItemId,original,feedback);
            feedback.textContent = ({queued: data.deliveredQty < data.purchasedQty - data.refundedQty
              ? "Proof queued. Upload waits for G2G to show full delivery."
              : "Proof queued for the next delivery check. Use View queued evidence to confirm upload.",
              uploaded:"This evidence was already uploaded.",
              review:"A prior upload needs review in this order’s Proof gallery."})[result.data.state] || "Check the order’s Proof gallery.";
            file.value = "";
          } catch(error) {feedback.textContent = error.message;}
          finally {send.disabled = false;}
        });
        const review = document.createElement("button");
        review.type = "button"; review.className = "btn"; review.textContent = "View queued evidence";
        review.addEventListener("click",async () => {
          review.disabled = true;
          try {
            const {data:records} = await api(prefix + "/evidence/" + encodeURIComponent(data.orderItemId));
            feedback.replaceChildren();
            if (!records.length) feedback.textContent = "No delivery evidence on file.";
            for (const record of records) {
              const receipt = record.kind === "seller_receipt";
              const kind = receipt ? "Seller-generated receipt" : "Original media";
              const line = document.createElement("div");
              line.textContent = kind + " · " + record.contentType + " · " + Math.ceil(record.size / 1024) + " KB · " + record.sha256.slice(0,12) + " · " + new Date(record.createdAt).toLocaleString() + " · " + record.state;
              if (record.state === "review") {
                const original = document.createElement("a");
                original.textContent = receipt ? "Download seller receipt for comparison" : "Download original for comparison";
                original.href = prefix + "/evidence/" + encodeURIComponent(data.orderItemId) + "/" + encodeURIComponent(record.sha256) + "/original";
                line.append(" ",original);
                for (const [value,text] of [["in_gallery","I verified this file in the gallery"],["absent","I verified it is missing. Retry upload"]]) {
                  const button = document.createElement("button");
                  button.type = "button"; button.className = "btn"; button.textContent = text;
                  button.addEventListener("click",async () => {
                    button.disabled = true;
                    try {
                      const reply = await api(prefix + "/evidence/" + encodeURIComponent(data.orderItemId) + "/review",
                        {method:"POST",body:{sha256:record.sha256,disposition:value}});
                      line.textContent = kind + " · " + reply.data.state;
                    } catch(error) {line.textContent = error.message;}
                  });
                  line.append(" ",button);
                }
              }
              feedback.append(line);
            }
          } catch(error) {feedback.textContent = error.message;}
          finally {review.disabled = false;}
        });
        attach.append(review);
        actions.append(attach);
      }
      detail.append(actions);
    } catch (error) {
      showReadFailure(detail, error);
    }
  }

  async function openDesktop(action, orderItemId, result) {
    result.textContent = "Opening on the private seller desktop…";
    try {
      const { data } = await api(prefix + "/" + action, { method: "POST", body: { orderItemId } });
      if (action === "open-order") result.textContent = "Order open on the private seller desktop.";
      else if (data.state === "operator_chat") result.textContent = "Buyer chat open on the private seller desktop.";
      else result.textContent = "Order open on the private seller desktop. Use its Chat button.";
    } catch (error) {
      result.textContent = error.message;
    }
  }

  // The queue rows and the independent item lookup use the same native desktop actions.
  panel.addEventListener("click", async event => {
    const button = event.target.closest("button[data-order-item]");
    if (!button || busy || !connected()) return;
    controls(true);
    button.disabled = true;
    try {
      if (button.dataset.action === "detail") {
        button.parentElement.querySelector("[data-order-detail]")?.remove();
        const detail = document.createElement("div");
        detail.dataset.orderDetail = "";
        detail.className = "mp-hint";
        detail.setAttribute("role", "status");
        button.after(detail);
        await readDetail(button.dataset.orderItem, detail);
      } else {
        const result = button.parentElement.querySelector("output");
        await openDesktop(button.dataset.action, button.dataset.orderItem, result);
      }
    } finally {
      button.disabled = false;
      controls(false);
    }
  });

  lookup.addEventListener("submit", async event => {
    event.preventDefault();
    if (busy || !canLookup()) return;
    const id = lookup.elements.orderItemId.value.trim();
    if (!/^[0-9]{10,16}[A-Za-z0-9]{2,16}-[1-9][0-9]{0,5}$/.test(id)) {
      lookupResult.textContent = "Enter the full order item ID, including the item suffix.";
      return;
    }
    controls(true);
    try {
      await readDetail(id, lookupResult);
    } finally {
      controls(false);
    }
  });
  lookup.elements.orderItemId.addEventListener("input", () => lookupResult.replaceChildren());
  offerForm.addEventListener("submit", async event => {
    event.preventDefault();
    if (busy || !connected()) return;
    const offerId = offerForm.elements.offerId.value.trim();
    controls(true);
    offerResult.textContent = "Reading the offer on G2G…";
    try {
      const { data } = await api(prefix + "/offer", { method: "POST", body: { offerId } });
      const fields = [data.externalId, data.title, data.status];
      if (data.stock != null) fields.push("Stock " + data.stock);
      if (data.reservedQty != null) fields.push("Reserved " + data.reservedQty);
      if (data.unitPrice != null) fields.push("Unit price " + [data.unitPrice, data.currency].filter(x => x != null).join(" "));
      if (data.serviceId) fields.push("Service " + data.serviceId);
      offerResult.textContent = fields.filter(Boolean).join(" · ");
    } catch (error) {
      offerResult.textContent = error.message;
    } finally {
      controls(false);
    }
  });
  offerForm.elements.offerId.addEventListener("input", () => { offerResult.textContent = ""; });
  queue.addEventListener("change", clearOrders);
  check.addEventListener("click", readStatus);
  readStatus();
}
