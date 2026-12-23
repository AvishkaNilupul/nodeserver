"use strict";

function mountG2gSellerApi(panel, api) {
  const prefix = "/marketplaces/g2g/open-api";
  const template = document.getElementById("g2gSellerApiTemplate");
  panel.replaceChildren(template.content.cloneNode(true));
  const find = (selector) => panel.querySelector(selector);
  const controls = find("fieldset");
  const connection = find("[data-api-status]");
  const message = find("[data-api-message]");
  const orders = find("[data-api-orders]");
  const keys = find('[data-api-form="keys"]').elements;
  const webhook = find('[data-api-form="webhook"]').elements;
  const lookup = find('[data-api-form="order"]').elements;
  let busy = false;

  // The shared fetch helper can receive replies from a proxy or middleware.
  // Display only known diagnostics; a failed key submission must never echo.
  const operatorMessages = new Set([
    "G2G rejected the seller API credentials. Check the key, secret and seller ID.",
    "The API key must belong to the G2G seller configured on this server.",
    "Enter the numeric seller ID, API key and its matching secret.",
    "Enter the secret token configured on the G2G webhook.",
    "Configure an HTTPS PUBLIC_BASE_URL first.",
    "Verify the seller API credentials before setting up order events.",
    "Configure the G2G seller API credentials first.",
    "The saved G2G API credentials changed during verification. Test the current key again.",
    "G2G could not find this record for the configured seller.",
    "G2G returned an unexpected order response.",
    "Unauthorized",
    "Superadmin access required",
  ]);
  function operatorError(error, fallback) {
    return operatorMessages.has(error?.message) ? error.message : fallback;
  }

  async function request(path, options) {
    const response = await api(prefix + path, options);
    return response.data;
  }

  function showStatus(status) {
    keys.userId.value = status.userId || "";
    keys.userId.readOnly = Boolean(status.userId);
    if (status.keysVerified) {
      connection.textContent = "Saved key pair verified with G2G.";
    } else if (status.keysPresent) {
      connection.textContent = "Key pair saved. Use Test saved key to check access.";
    } else {
      connection.textContent = "Enter the key pair from G2G API Integration.";
    }
    find("[data-api-test]").disabled = !status.keysPresent;
    find("[data-api-lookup]").disabled = !status.keysPresent;
    webhook.callback.value = status.webhookUrl || "";
    find("[data-api-recent]").disabled = !status.userId;
    find("[data-api-webhook-save]").disabled = !status.webhookUrl || !status.keysVerified;
    const hookStatus = find("[data-api-webhook-status]");
    if (!status.webhookUrl) {
      hookStatus.textContent = "The server needs a public callback URL before webhook setup.";
    } else if (!status.keysVerified) {
      hookStatus.textContent = "Verify the seller API key pair before setting up webhooks.";
    } else if (status.webhookConfigured) {
      hookStatus.textContent = "A webhook secret is saved on this server.";
    } else {
      hookStatus.textContent = "A shared secret is required to verify incoming events.";
    }
  }

  function displayOrders(rows, recent) {
    orders.replaceChildren();
    const heading = document.createElement("p");
    heading.className = "mp-hint";
    heading.textContent = recent ? "Recently verified by this server" : "Verified with G2G";
    orders.append(heading);
    if (!rows.length) {
      heading.textContent = "This server has no verified order summaries yet.";
      return;
    }
    const list = document.createElement("ul");
    const value = (number) => number == null ? "—" : number;
    for (const row of rows) {
      const item = document.createElement("li");
      const parts = [row.order_id, row.order_status,
        "Purchased " + value(row.purchased_qty), "Delivered " + value(row.delivered_qty),
        "Refunded " + value(row.refunded_qty)];
      const date = row.updated_at && new Date(row.updated_at);
      if (date && Number.isFinite(date.getTime())) parts.push("Updated " + date.toLocaleString());
      item.textContent = parts.join(" · ");
      list.append(item);
    }
    orders.append(list);
  }

  async function run(pending, action, secretError) {
    if (busy) return;
    busy = true;
    controls.disabled = true;
    message.textContent = pending;
    try {
      message.textContent = (await action()) || "";
    } catch (error) {
      message.textContent = operatorError(error, secretError || "The request failed. Try again later.");
    } finally {
      busy = false;
      controls.disabled = false;
    }
  }

  find('[data-api-form="keys"]').addEventListener("submit", (event) => {
    event.preventDefault();
    run("Verifying the key pair…", async () => {
      const status = await request("/keys", { method: "PUT", body: {
        userId: keys.userId.value.trim(), apiKey: keys.apiKey.value.trim(),
        apiSecret: keys.apiSecret.value.trim(),
      } });
      keys.apiKey.value = "";
      keys.apiSecret.value = "";
      showStatus(status);
      return "Key pair verified and saved.";
    }, "The key pair could not be verified and saved. Check the seller ID and both keys, then retry.");
  });

  find("[data-api-test]").addEventListener("click", () => {
    run("Testing the saved key…", async () => {
      try {
        await request("/test", { method: "POST" });
      } finally {
        try {
          showStatus(await request("/status"));
        } catch {
          connection.textContent = "Reopen Marketplace keys to reload the saved connection status.";
          find("[data-api-webhook-save]").disabled = true;
        }
      }
      return "The tested key can read the G2G store.";
    });
  });

  find('[data-api-form="order"]').addEventListener("submit", (event) => {
    event.preventDefault();
    orders.replaceChildren();
    run("Looking up the item on G2G…", async () => {
      const itemId = lookup.itemId.value.trim();
      if (!/^[A-Za-z0-9_][A-Za-z0-9_-]*-\d+$/.test(itemId)) return "Enter the full order item ID, including the item suffix.";
      const id = encodeURIComponent(itemId);
      const row = await request("/orders/" + id + "/refresh", { method: "POST" });
      displayOrders([row], false);
    });
  });

  find("[data-api-recent]").addEventListener("click", () => {
    orders.replaceChildren();
    run("Reading verified orders from this server…", async () => {
      displayOrders(await request("/orders"), true);
    });
  });

  find('[data-api-form="webhook"]').addEventListener("submit", (event) => {
    event.preventDefault();
    run("Saving the webhook secret…", async () => {
      const webhookSecret = webhook.webhookSecret.value.trim();
      if (!webhookSecret) return "Enter the dedicated webhook secret.";
      const status = await request("/webhook", { method: "PUT", body: { webhookSecret } });
      webhook.webhookSecret.value = "";
      showStatus(status);
      return "Webhook secret saved.";
    }, "Unable to save the webhook secret. Check the webhook settings and retry.");
  });

  request("/status").then((status) => {
    showStatus(status);
    controls.disabled = false;
  }).catch((error) => {
    connection.textContent = operatorError(error, "Could not load the seller API settings.");
  });
}
