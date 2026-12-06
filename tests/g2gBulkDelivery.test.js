const test = require("node:test");
const assert = require("node:assert/strict");
const chat = require("../utils/g2gChat");
const {
  deliveryMessages,
  sendDeliveryMessages,
} = require("../utils/g2gFulfiller");
const order = { orderItemId: "bulk-order-1", buyerId: "test-buyer" };
const blocks = Array.from(
  { length: 7 },
  (_, i) =>
    `Login: account${i + 1}\nPassword: secret${i + 1}\n${"guide ".repeat(160)}`,
);
function listing(n) {
  return {
    units: Array.from({ length: n }, (_, i) => ({
      login: "account" + i,
      orderId: order.orderItemId,
      messagedAt: null,
    })),
    saves: [],
    markModified() {},
    async save() {
      this.saves.push(this.units.map((u) => !!u.messagedAt));
    },
  };
}
test("seven-account delivery keeps all credentials intact below the chat limit", () => {
  const parts = deliveryMessages(order, blocks);
  assert.equal(parts.length, 7);
  for (let i = 0; i < 7; i++) {
    assert.ok(parts[i].text.length <= 5000);
    assert.ok(parts[i].text.includes(blocks[i]));
    assert.ok(parts[i].text.includes(`ACCOUNT ${i + 1} of 7`));
    assert.ok(parts[i].text.includes(order.orderItemId));
  }
});
test("small deliveries use the same per-account format as manual recovery", () => {
  assert.equal(deliveryMessages(order, blocks.slice(0, 2)).length, 2);
});
test("partially sent small orders preserve numbering and skip the sent credential", async () => {
  const l = listing(2),
    original = chat.sendToBuyer,
    sent = [];
  l.units[0].messagedAt = new Date();
  try {
    chat.sendToBuyer = async (_buyer, text) => sent.push(text);
    await sendDeliveryMessages(l, order, blocks.slice(0, 2));
    assert.equal(sent.length, 1);
    assert.ok(sent[0].includes("ACCOUNT 2 of 2"));
    assert.ok(!sent[0].includes("Login: account1"));
  } finally {
    chat.sendToBuyer = original;
  }
});
test("a failure after two verified accounts persists progress and retry sends only the remaining five", async () => {
  const l = listing(7),
    original = chat.sendToBuyer,
    sent = [];
  try {
    chat.sendToBuyer = async (_buyer, text) => {
      if (sent.length === 2) throw new Error("network failure");
      sent.push(text);
    };
    await assert.rejects(
      sendDeliveryMessages(l, order, blocks),
      /network failure/,
    );
    assert.deepEqual(
      l.units.map((u) => !!u.messagedAt),
      [true, true, false, false, false, false, false],
    );
    assert.equal(l.saves.length, 3); // plan persisted before two handovers
    chat.sendToBuyer = async (_buyer, text) => sent.push(text);
    await sendDeliveryMessages(l, order, blocks);
    assert.equal(sent.length, 7);
    assert.equal(new Set(sent).size, 7);
    assert.ok(l.units.every((u) => u.messagedAt));
    await sendDeliveryMessages(l, order, blocks);
    assert.equal(sent.length, 7);
  } finally {
    chat.sendToBuyer = original;
  }
});
test("rejects an oversized individual block before any send or delivery stamp", async () => {
  const l = listing(2),
    original = chat.sendToBuyer;
  let sends = 0;
  try {
    chat.sendToBuyer = async () => {
      sends++;
    };
    await assert.rejects(
      sendDeliveryMessages(l, order, ["valid", "x".repeat(5001)]),
      /individual account/,
    );
    assert.equal(sends, 0);
    assert.equal(l.saves.length, 0);
  } finally {
    chat.sendToBuyer = original;
  }
});
test("chat refuses oversized bodies before opening any connection, including dry runs", async () => {
  await assert.rejects(
    chat.sendToBuyer("test", "x".repeat(5001), { dryRun: true }),
    /5,000-character/,
  );
});
