// A freshly paid Eldorado order has no chat until it is first opened. That is a
// wait, not a failure: no page for the first five minutes, then one page that
// says what to do, and no stock claimed for an order that cannot be sent to.
// No database and no network: everything the delivery loop calls is stubbed.
//
// Run: node --test tests/eldoradoChatWait.test.js
const test = require("node:test");
const assert = require("node:assert");

process.env.CRED_SECRET = "test-only"; // the set path decrypts a stub password

// Destructured by the fulfiller at load, so these are replaced before it loads.
const settings = require("../utils/settings");
settings.getAutoFarm = () => ({ eldoradoAutoDeliver: true, eldoradoDeliverDryRun: false });
settings.getAccountListingSettings = () => ({ enabled: true, autoDeliver: true });
let candidates = [];
const shop = require("../routes/shopRoutes");
shop.availableAccountsForSet = async () => candidates;
require("../utils/listedLogins").loginsOnActiveListings = async () => new Set();
const reserved = [];
require("../utils/dropReservation").reserveSetOnAccount = async (id) => {
  reserved.push(id);
  return true;
};

const mp = require("../utils/marketplaces");
const telegram = require("../utils/telegram");
const farm = require("../utils/eldoradoFarmService");
const MarketplaceListing = require("../models/MarketplaceListing");
const DropSet = require("../models/DropSet");
const DropLog = require("../models/DropLog");
const BotAccount = require("../models/BotAccount");
const AccountOffer = require("../models/AccountOffer");
const supplied = require("../utils/suppliedStock");
const f = require("../utils/eldoradoFulfiller");

const lean = (v) => ({ lean: async () => v });
const pages = [];
const posts = [];
let orders = [];
let listing;
let claims = 0;
let delivered = [];

telegram.sendTelegram = async (t) => void pages.push(t);
farm.deliverFarmOrder = async () => null;
require("../utils/operatorFarm").previewFreshAccounts = async () => ({ eligibleTotal: 9999 });
require("../utils/intakeWatch").ok = async () => {};
require("../utils/codeShop/receipts").afterDelivery = () => {};
mp.keyStatus = () => ({ eldorado: { configured: true } });
mp.eldoradoEnsureFreshSession = async () => {};
mp.eldoradoPaidOrders = async () => orders;
mp.eldoradoMarkDelivered = async (id) => void delivered.push(id);
mp.eldoradoSetQuantity = async () => {};
const sendForReal = mp.eldoradoSendOrderMessage;
mp.eldoradoSendOrderMessage = async (order, text) => {
  // The real function refuses a chat-less order before it touches the network.
  if (!order.talkJsConversationId) return sendForReal(order, text);
  posts.push(text);
};
MarketplaceListing.findOne = async () => listing;
AccountOffer.findById = () => lean({ _id: "o1", title: "Codes", autoDeliver: true });
supplied.claimForListing = async () => {
  claims += 1;
  return [{ ledgerId: "l1", login: "unit1" }]; // resumed by order id: same unit every time
};
supplied.deliveryText = async () => "THE CODES";
supplied.markDelivered = async () => {};
supplied.stockFor = async () => 5;
DropSet.findById = () => lean({ _id: "s1", name: "Set", items: [{ name: "Drop" }] });
DropLog.find = () => lean([]);
BotAccount.findById = (id) =>
  lean({ login: "login-" + id, credPassword: require("../utils/secretBox").encrypt("test-only") });

const row = (extra) => ({ _id: "r1", units: [], markModified() {}, save: async () => {}, ...extra });
const order = (id, paidAgoMs, extra = {}) => ({
  id,
  offerId: "offer",
  sellerId: "seller",
  buyerUsername: "buyer-name",
  purchaseQuantity: 1,
  talkJsConversationId: null,
  deliveryStartedDate: new Date(Date.now() - paidAgoMs).toISOString(),
  orderOfferDetails: { offerTitle: "Codes Bundle" },
  ...extra,
});

test.beforeEach(() => {
  pages.length = posts.length = reserved.length = 0;
  delivered = [];
  claims = 0;
  candidates = [];
  f.alertedOrders.clear();
  if (f.chatWaitSince) f.chatWaitSince.clear();
  listing = row({ accountOffer: "o1" });
});

test("a new order without a chat waits without a page, then delivers once", async () => {
  const o = order("w1", 5000);
  orders = [o];
  const r1 = await f.deliverPaidOrders();
  assert.deepEqual(r1.results, [{ orderId: "w1", waiting: "chat-not-open" }]);
  assert.equal(pages.length, 0);
  assert.equal(delivered.length, 0);

  o.talkJsConversationId = "00000000-0000-4000-8000-000000000001";
  const r2 = await f.deliverPaidOrders();
  assert.equal(r2.results[0].delivered, 1);
  assert.deepEqual(posts, ["THE CODES"]);
  assert.deepEqual(delivered, ["w1"]);
  assert.equal(pages.length, 0);
});

test("a chat still missing after five minutes pages once and says what to do", async () => {
  orders = [order("w2", f.CHAT_WAIT_PAGE_MS + 1000)];
  await f.deliverPaidOrders();
  await f.deliverPaidOrders();
  assert.equal(pages.length, 1);
  assert.match(pages[0], /Buyer: buyer-name/);
  assert.match(pages[0], /still not open 5 minutes after payment/);
  assert.match(pages[0], /Open this order's page on Eldorado/);
});

test("the wait is counted from the first tick when the row has no date", async () => {
  orders = [order("w3", 0, { deliveryStartedDate: null })];
  await f.deliverPaidOrders();
  assert.equal(pages.length, 0);
  f.chatWaitSince.set("w3", Date.now() - f.CHAT_WAIT_PAGE_MS - 1000);
  await f.deliverPaidOrders();
  assert.equal(pages.length, 1);
});

test("the chat page does not hide a later, different problem", async () => {
  const o = order("w4", f.CHAT_WAIT_PAGE_MS + 1000);
  orders = [o];
  await f.deliverPaidOrders();
  o.talkJsConversationId = "chat";
  const claim = supplied.claimForListing;
  supplied.claimForListing = async () => [];
  try {
    await f.deliverPaidOrders();
  } finally {
    supplied.claimForListing = claim;
  }
  assert.equal(pages.length, 2);
  assert.match(pages[1], /out of stock/);
});

test("any other error still pages at once, chat or no chat", async () => {
  const claim = supplied.claimForListing;
  supplied.claimForListing = async () => {
    throw new Error("database is down");
  };
  try {
    orders = [order("w5", 1000), order("w6", 1000, { talkJsConversationId: "chat" })];
    await f.deliverPaidOrders();
  } finally {
    supplied.claimForListing = claim;
  }
  assert.equal(pages.length, 2);
  for (const p of pages) assert.match(p, /Unexpected delivery error/);
});

test("a set listing reserves no account until the chat exists", async () => {
  listing = row({ autoClaimSet: true, set: "s1" });
  candidates = [
    { accountId: "a1", login: "login-a1" },
    { accountId: "a2", login: "login-a2" },
  ];
  const o = order("w7", 1000);
  orders = [o];
  await f.deliverPaidOrders();
  await f.deliverPaidOrders();
  assert.deepEqual(reserved, []);
  assert.equal(pages.length, 0);

  o.talkJsConversationId = "chat";
  await f.deliverPaidOrders();
  assert.deepEqual(reserved, ["a1"]);
  assert.deepEqual(delivered, ["w7"]);
});
