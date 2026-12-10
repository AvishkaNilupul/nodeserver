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
  let connected = false;
  let busy = false;

  const states = {
    ready: "Connected to the G2G seller account.",
    sign_in_required: "Sign in to G2G on the private seller desktop.",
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
    connected = false;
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
    queue.disabled = pending;
    submit.disabled = pending || !connected;
    lookupSubmit.disabled = pending || !connected;
    lookup.elements.orderItemId.disabled = pending;
    offerSubmit.disabled = pending || !connected;
    offerForm.elements.offerId.disabled = pending;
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
      connected = data.state === "ready";
      state.textContent = states[data.state] || states.unavailable;
    } catch (error) {
      connected = false;
      state.textContent = error.message;
    } finally {
      controls(false);
    }
  }

  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (busy || !connected) return;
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
  async function readDetail(orderItemId, detail) {
    detail.textContent = "Reading the order on G2G…";
    try {
      const { data } = await api(prefix + "/order", { method: "POST", body: { orderItemId } });
      const fields = [
        ["Order", data.orderItemId], ["Title", data.title], ["Order status", data.status], ["Seller status", data.sellerStatus], ["Offer", data.offerId],
        ["Service", data.serviceId], ["Purchased", data.purchasedQty], ["Delivered", data.deliveredQty],
        ["Refunded", data.refundedQty], ["Unit price", data.unitPrice == null ? null : [data.unitPrice, data.currency].filter(x => x != null).join(" ")],
      ];
      detail.textContent = fields.filter(([, value]) => value != null).map(([label, value]) => label + " " + value).join(" · ");
      const actions = document.createElement("div");
      actions.className = "mp-actions";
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
    if (!button || busy || !connected) return;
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
    if (busy || !connected) return;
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
    if (busy || !connected) return;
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
