const crypto = require("node:crypto");
const path = require("node:path");
const mongoose = require("mongoose");
const { decrypt } = require("./secretBox");
const inventory = require("./leagueProduct");
const mailbox = require("./leagueMailbox");

const ORDER_STATES = [
  "Paid",
  "Delivered",
  "Received",
  "Completed",
  "Disputed",
  "Canceled",
];
const UNKNOWN =
  "The marketplace outcome is uncertain. Accounts remain reserved until reconciliation finds definite stock or order evidence.";
function fail(message, status = 400) {
  return Object.assign(new Error(message), { safe: true, status });
}
function secret(value) {
  try {
    return decrypt(value);
  } catch {
    return "";
  }
}
function operationView(op) {
  return {
    id: op._id,
    requestKey: op.requestKey,
    listingId: String(op.listingId),
    accountIds: op.accountIds.map(String),
    state: op.state,
    error: op.error,
    createdAt: op.createdAt,
    updatedAt: op.updatedAt,
  };
}
function listingView(listing) {
  return {
    _id: String(listing._id),
    product: listing.product,
    externalId: listing.externalId,
    url: listing.url,
    title: listing.title,
    priceUsd: listing.priceUsd,
    status: listing.status,
    remoteQuantity: listing.remoteQuantity,
    lastCheckedAt: listing.lastCheckedAt,
    lastError: listing.lastError,
  };
}
function price(value) {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0.05 ||
    value > 1000 ||
    Math.abs(Math.round(value * 100) - value * 100) > 1e-7
  )
    throw fail(
      "Use a USD price from $0.05 to $1,000 with at most two decimals",
    );
  return value;
}
function accountIds(input) {
  if (
    !Array.isArray(input) ||
    !input.length ||
    input.length > 20 ||
    input.some(
      (id) => typeof id !== "string" || !mongoose.isValidObjectId(id),
    ) ||
    new Set(input).size !== input.length
  )
    throw fail("Choose one to twenty distinct accounts");
  return input;
}
function identityMatches(entry, account, email) {
  return (
    entry.accountLogin?.toLowerCase() === account.loginKey &&
    entry.accountPassword === secret(account.password) &&
    entry.emailLogin?.toLowerCase() === email
  );
}

// Reject another product's existing identity/inbox, including pending and sold
// records. Central exclusive Riot allocation is also checked on every publish.
async function checkOwnership(account, email, db = mongoose.connection.db) {
  for (const name of [
    "leagueaccounts",
    "valorantaccounts",
    "steamaccounts",
    "epicaccounts",
  ]) {
    const cursor = db
      .collection(name)
      .find(
        {},
        { projection: { email: 1, loginKey: 1, accountName: 1, puuid: 1 } },
      )
      .limit(5001);
    const rows = await cursor.toArray();
    if (rows.length > 5000)
      throw fail("Inventory ownership audit requires attention");
    for (const row of rows) {
      if (name === "leagueaccounts" && String(row._id) === String(account._id))
        continue;
      const sameLogin =
        String(row.loginKey || row.accountName || "").toLowerCase() ===
        account.loginKey;
      const sameEmail = secret(row.email).toLowerCase() === email;
      if (
        sameLogin ||
        sameEmail ||
        (account.puuid && row.puuid === account.puuid)
      )
        throw fail(
          "This login or inbox is already owned by another inventory record",
        );
    }
  }
  if (
    await db
      .collection("buyermailsessions")
      .findOne({
        inboxAddress: email,
        revokedAt: null,
        expiresAt: { $gt: new Date() },
      })
  )
    throw fail("This inbox has an existing buyer delivery reservation");
  if (
    await db
      .collection("leaguesignupjobs")
      .findOne({
        localId: account.localId,
        state: { $in: ["running", "waiting-for-user"] },
      })
  )
    throw fail("The creator still owns this account identity");
}

function createService(options = {}) {
  const Account = options.Account || require("../models/LeagueAccount");
  const Listing = options.Listing || require("../models/LeagueListing");
  const Operation =
    options.Operation || require("../models/LeagueSalesOperation");
  const Sale = options.Sale || require("../models/LeagueSale");
  const eld = options.eld || require("./eldoradoAccountOffers");
  const outlook = options.outlook || require("./outlookGraphReader");
  const originalPassword = options.originalPassword || mailbox.originalPassword;
  const ownershipCheck = options.ownershipCheck || checkOwnership;
  const now = options.now || (() => new Date());
  let indexes;
  function ready() {
    return (indexes ||= Promise.all([
      Account.init(),
      Listing.init(),
      Operation.init(),
      Sale.init(),
    ]));
  }
  let tail = Promise.resolve();
  function serial(fn) {
    const result = tail.then(fn, fn);
    tail = result.catch(() => {});
    return result;
  }
  async function rows(ids) {
    const found = await Account.find({ _id: { $in: ids } })
      .select("+password +email")
      .lean();
    if (found.length !== ids.length)
      throw fail("Some selected accounts no longer exist");
    return found.sort((a, b) => String(a._id).localeCompare(String(b._id)));
  }
  async function deliveryMatches(item, account) {
    const email = secret(account.email).toLowerCase();
    return (
      identityMatches(item, account, email) &&
      item.emailProviderUrl === "https://outlook.live.com/mail/" &&
      item.emailPassword === (await originalPassword(email))
    );
  }
  async function vet(ids) {
    const accounts = await rows(accountIds(ids));
    const vetted = [];
    let product;
    for (const account of accounts) {
      const why = inventory.publishingBlockers(account);
      if (why.length) throw fail(why.join("; "));
      const current = inventory.productOf(account);
      if (product && current.productKey !== product.productKey)
        throw fail(
          "Selected accounts must have the same actual region and exact verified inventory",
        );
      product = current;
      const email = secret(account.email).toLowerCase();
      if (!secret(account.password) || !email)
        throw fail("Saved account credentials are unavailable");
      let check;
      try {
        check = await outlook.checkInbox(email);
      } catch {
        throw fail("The central mail pool is unavailable", 503);
      }
      if (
        check.status !== "live" ||
        !Array.isArray(check.uses) ||
        check.uses.length !== 1 ||
        check.uses[0] !== "riot"
      )
        throw fail("A dedicated Riot-only central inbox is required");
      await ownershipCheck(account, email);
      let mailPassword;
      try {
        mailPassword = await originalPassword(email);
      } catch {
        throw fail("Original Outlook credentials are unavailable", 503);
      }
      if (!mailPassword)
        throw fail("Original Outlook credentials are unavailable", 503);
      vetted.push({ account, email, mailPassword });
    }
    return { vetted, ...product };
  }
  async function permission() {
    let result;
    try {
      result = await eld.epicPermission("17");
    } catch {
      throw fail("Eldorado category access could not be verified", 502);
    }
    if (!result.canSell || result.error)
      throw fail("Eldorado League account access is not enabled", 403);
  }
  async function noUntrackedOffer(product, title) {
    const known = new Set(
      (
        await Listing.find({ externalId: { $ne: "" } })
          .select("externalId")
          .lean()
      ).map((l) => l.externalId),
    );
    for (let pageIndex = 1; pageIndex <= 5; pageIndex++) {
      const rows = await eld.myAccountOffers({
        gameId: "17",
        pageIndex,
        pageSize: 20,
      });
      for (const offer of rows) {
        if (known.has(String(offer.id))) continue;
        const environment =
          offer.tradeEnvironmentId ??
          offer.augmentedGame?.tradeEnvironmentId ??
          offer.tradeEnvironmentValues?.[0]?.id;
        if (
          environment == null ||
          offer.offerTitle === title ||
          String(environment) === inventory.ENVIRONMENTS[product.gameServer]
        )
          throw fail(
            "An untracked League offer already exists for this server or has an unknown server. Reconcile it before creating another",
            409,
          );
      }
      if (rows.length < 20) return;
    }
    throw fail(
      "The existing League shelf audit reached its limit; inspect it before creating an offer",
      409,
    );
  }
  async function preview(input) {
    const result = await vet(input.accountIds);
    await permission();
    const existing = await Listing.findOne({
      productKey: result.productKey,
    }).lean();
    return {
      product: result.product,
      ...inventory.copyFor(result.product),
      priceUsd: existing?.priceUsd ?? price(input.priceUsd),
      listing: existing ? listingView(existing) : null,
      accountIds: result.vetted.map((v) => String(v.account._id)),
      delivery:
        "Original dedicated Outlook login/password in the Eldorado account vault. Microsoft may require recovery setup or a security check.",
    };
  }
  async function reject(op, listing, message) {
    await Account.updateMany(
      {
        _id: { $in: op.accountIds },
        stage: "listing",
        saleOperationId: op._id,
      },
      { $set: { stage: "stock", saleOperationId: "", listingId: "" } },
    );
    await Operation.updateOne(
      { _id: op._id, state: { $nin: ["confirmed", "unknown", "sending"] } },
      { $set: { state: "rejected", error: message } },
    );
    await Listing.updateOne(
      { _id: listing._id, activeOperationId: op._id },
      { $set: { activeOperationId: "", lastError: message } },
    );
  }
  async function uncertain(op, listing) {
    await Operation.updateOne(
      { _id: op._id, state: { $ne: "confirmed" } },
      { $set: { state: "unknown", error: UNKNOWN } },
    );
    await Listing.updateOne(
      { _id: listing._id, activeOperationId: op._id },
      { $set: { status: "attention", lastError: UNKNOWN } },
    );
  }
  async function readStock(listing) {
    const offer = await eld.getAccountOffer(listing.externalId);
    const entries = await eld.getAccountEntries(listing.externalId);
    if (
      offer?.quantity == null ||
      !Number.isInteger(Number(offer.quantity)) ||
      Number(offer.quantity) < 0 ||
      Number(offer.quantity) !== entries.length ||
      entries.some(
        (entry) =>
          !entry.id ||
          !entry.accountLogin ||
          !entry.accountPassword ||
          entry.legacy,
      ) ||
      new Set(entries.map((entry) => entry.accountLogin.toLowerCase())).size !==
        entries.length
    )
      throw fail(
        "Eldorado stock is incomplete or inconsistent; it was not rewritten",
        502,
      );
    return { offer, entries };
  }
  function entry(v) {
    return {
      id: null,
      accountLogin: v.account.accountName,
      accountPassword: secret(v.account.password),
      emailProviderUrl: "https://outlook.live.com/mail/",
      emailLogin: v.email,
      emailPassword: v.mailPassword,
      additionalInfo: `Riot ID: ${v.account.riotId || "shown in client"}. ${v.account.gameServer}, level 1. Tutorial incomplete; not ranked ready. Original Outlook credentials included. Microsoft may require recovery setup or a security check. Change both passwords and recovery details after delivery.`,
    };
  }
  async function orderEvidence(listing, accounts, orders) {
    const byLogin = new Map(
      accounts.map((account) => [account.loginKey, account]),
    );
    const evidence = new Map();
    for (const order of orders) {
      if (String(order.offerId) !== listing.externalId || !order.id) continue;
      let entries;
      try {
        entries = await eld.orderAccountDetails(String(order.id));
      } catch {
        continue;
      }
      const quantity = Number(order.purchaseQuantity);
      if (
        !Number.isInteger(quantity) ||
        quantity < 1 ||
        entries.length !== quantity
      )
        continue;
      const matched = [];
      for (const item of entries) {
        const account = byLogin.get(item.accountLogin?.toLowerCase());
        if (
          account &&
          identityMatches(item, account, secret(account.email).toLowerCase())
        )
          matched.push(account);
      }
      if (
        matched.length !== quantity ||
        new Set(matched.map((a) => String(a._id))).size !== quantity
      )
        continue;
      let sale = await Sale.findOne({ orderId: String(order.id) }).lean();
      const date = new Date(order.createdDate);
      if (!Number.isFinite(date.getTime())) continue;
      if (
        sale &&
        (String(sale.listingId) !== String(listing._id) ||
          sale.accountIds.map(String).sort().join() !==
            matched
              .map((a) => String(a._id))
              .sort()
              .join())
      )
        throw fail("An order has conflicting inventory ownership", 409);
      if (!sale) {
        try {
          sale = await Sale.create({
            orderId: String(order.id),
            listingId: listing._id,
            accountIds: matched.map((a) => a._id),
            soldAt: date,
          });
        } catch (error) {
          if (error.code !== 11000) throw error;
          sale = await Sale.findOne({ orderId: String(order.id) }).lean();
        }
      }
      if (
        !sale ||
        String(sale.listingId) !== String(listing._id) ||
        sale.accountIds.map(String).sort().join() !==
          matched
            .map((a) => String(a._id))
            .sort()
            .join()
      )
        throw fail("An order has conflicting inventory ownership", 409);
      let mailIncomplete = false;
      for (const account of matched) {
        const item = entries.find(
          (e) => e.accountLogin?.toLowerCase() === account.loginKey,
        );
        const expected = await originalPassword(
          secret(account.email).toLowerCase(),
        );
        if (
          item.emailProviderUrl !== "https://outlook.live.com/mail/" ||
          item.emailPassword !== expected
        )
          mailIncomplete = true;
      }
      // Idempotent even if the process died after creating the sale record.
      for (const account of matched) {
        const changed = await Account.updateOne(
          {
            _id: account._id,
            listingId: String(listing._id),
            stage: { $in: ["listing", "listed"] },
          },
          { $set: { stage: "sold", soldAt: sale.soldAt } },
        );
        if (
          !changed.modifiedCount &&
          account.stage !== "sold" &&
          !(await Account.exists({
            _id: account._id,
            listingId: String(listing._id),
            stage: "sold",
          }))
        )
          throw fail(
            "Sold account ownership changed; inspect before continuing",
            409,
          );
        evidence.set(String(account._id), {
          kind: "sold",
          orderId: String(order.id),
          mailIncomplete,
        });
      }
      const state = String(order.state?.state || order.orderState || "");
      await Sale.updateOne(
        { _id: sale._id },
        {
          $set: {
            state,
            appliedAt: now(),
            needsAttention: mailIncomplete || /cancel|disput/i.test(state),
          },
        },
      );
    }
    return evidence;
  }
  async function findCreatedOffer(op, listing, accounts, orders) {
    const matches = [];
    for (let pageIndex = 1; pageIndex <= 5; pageIndex++) {
      const candidates = await eld.myAccountOffers({
        gameId: "17",
        pageIndex,
        pageSize: 20,
      });
      for (const candidate of candidates.filter(
        (o) => o.offerTitle === listing.title,
      )) {
        const test = { ...listing, externalId: String(candidate.id) };
        const { entries } = await readStock(test);
        const present = new Set(
          entries
            .filter((item) =>
              accounts.some((account) =>
                identityMatches(
                  item,
                  account,
                  secret(account.email).toLowerCase(),
                ),
              ),
            )
            .map((item) => item.accountLogin.toLowerCase()),
        );
        for (const order of orders.filter(
          (o) => String(o.offerId) === test.externalId,
        )) {
          const details = await eld
            .orderAccountDetails(String(order.id))
            .catch(() => []);
          for (const item of details)
            if (
              accounts.some((account) =>
                identityMatches(
                  item,
                  account,
                  secret(account.email).toLowerCase(),
                ),
              )
            )
              present.add(item.accountLogin.toLowerCase());
        }
        if (accounts.every((account) => present.has(account.loginKey)))
          matches.push(test.externalId);
      }
      if (candidates.length < 20) break;
    }
    if (new Set(matches).size !== 1) return false;
    listing.externalId = matches[0];
    listing.url = eld.offerUrl(matches[0], listing.section);
    await Listing.updateOne(
      { _id: listing._id, activeOperationId: op._id },
      { $set: { externalId: listing.externalId, url: listing.url } },
    );
    await Operation.updateOne(
      { _id: op._id },
      { $set: { externalId: listing.externalId } },
    );
    return true;
  }
  async function reconcileClaimed(op, orders, owner) {
    let listing = await Listing.findById(op.listingId).lean();
    if (!listing || listing.activeOperationId !== op._id) return;
    const accounts = await rows(op.accountIds.map(String));
    if (
      !listing.externalId &&
      !(await findCreatedOffer(op, listing, accounts, orders))
    ) {
      await uncertain(op, listing);
      return;
    }
    const { offer, entries } = await readStock(listing);
    const allAccounts = await Account.find({ listingId: String(listing._id) })
      .select("+password +email")
      .lean();
    const sold = await orderEvidence(listing, allAccounts, orders);
    let confirmed = 0;
    for (const account of accounts) {
      if (
        sold.has(String(account._id)) ||
        (await Account.exists({
          _id: account._id,
          listingId: String(listing._id),
          stage: "sold",
        }))
      ) {
        confirmed++;
        continue;
      }
      const item = entries.find((e) =>
        identityMatches(e, account, secret(account.email).toLowerCase()),
      );
      if (!item) continue;
      const expectedMail = await originalPassword(
        secret(account.email).toLowerCase(),
      );
      if (
        item.emailProviderUrl !== "https://outlook.live.com/mail/" ||
        item.emailPassword !== expectedMail
      ) {
        // This specific vault is known to contain incomplete delivery data.
        // Freeze it even for a new create; do not leave a bad unit on sale.
        if (/^active$/i.test(String(offer.offerState))) {
          const owned = await Operation.updateOne(
            { _id: op._id, reconcileOwner: owner },
            {
              $set: {
                reconcileUntil: new Date(now().getTime() + 120000),
                resumeAfter: true,
              },
            },
          );
          if (
            !owned.matchedCount ||
            !(await Listing.exists({
              _id: listing._id,
              activeOperationId: op._id,
            }))
          )
            return;
          await eld.pauseAccountOffer(listing.externalId);
          if (
            !/^paused$/i.test(
              String(
                (await eld.getAccountOffer(listing.externalId)).offerState,
              ),
            )
          )
            throw fail(
              "An incomplete vault could not be confirmed paused",
              502,
            );
          offer.offerState = "Paused";
        }
        continue;
      }
      const changed = await Account.updateOne(
        {
          _id: account._id,
          stage: { $in: ["listing", "listed"] },
          saleOperationId: op._id,
          listingId: String(listing._id),
        },
        {
          $set: {
            stage: "listed",
            listingUrl: listing.url,
            priceUsd:
              offer.pricePerUnit?.currency === "USD"
                ? Number(offer.pricePerUnit.amount)
                : listing.priceUsd,
          },
        },
      );
      if (changed.matchedCount) confirmed++;
    }
    const patch = { remoteQuantity: entries.length, lastCheckedAt: now() };
    if (confirmed !== accounts.length) {
      await Listing.updateOne({ _id: listing._id }, { $set: patch });
      await uncertain(op, listing);
      return;
    }
    if (op.resumeAfter && /^paused$/i.test(String(offer.offerState))) {
      const owned = await Operation.updateOne(
        { _id: op._id, reconcileOwner: owner },
        { $set: { reconcileUntil: new Date(now().getTime() + 120000) } },
      );
      if (
        !owned.matchedCount ||
        !(await Listing.exists({ _id: listing._id, activeOperationId: op._id }))
      )
        return;
      await eld.resumeAccountOffer(listing.externalId);
      const resumed = await eld.getAccountOffer(listing.externalId);
      if (!/^active$/i.test(String(resumed.offerState)))
        throw fail("Stock was confirmed but the offer is still paused", 502);
      offer.offerState = resumed.offerState;
    }
    const incomplete = [...sold.values()].some((e) => e.mailIncomplete);
    Object.assign(patch, {
      status: incomplete
        ? "attention"
        : entries.length
          ? /^active$/i.test(String(offer.offerState))
            ? "active"
            : "paused"
          : "sold_out",
      activeOperationId: "",
      lastError: incomplete
        ? "A sold account has incomplete mailbox delivery details; inspect its order"
        : "",
      priceUsd:
        offer.pricePerUnit?.currency === "USD"
          ? Number(offer.pricePerUnit.amount)
          : listing.priceUsd,
    });
    const finalized = await Operation.updateOne(
      { _id: op._id, reconcileOwner: owner },
      { $set: { state: "confirmed", error: "" } },
    );
    if (!finalized.matchedCount) return;
    await Listing.updateOne(
      { _id: listing._id, activeOperationId: op._id },
      { $set: patch },
    );
  }
  async function reconcileOperation(op, orders) {
    const owner = crypto.randomUUID();
    const claimed = await Operation.updateOne(
      {
        _id: op._id,
        $or: [
          { reconcileOwner: "" },
          { reconcileOwner: { $exists: false } },
          { reconcileUntil: { $lte: now() } },
        ],
      },
      {
        $set: {
          reconcileOwner: owner,
          reconcileUntil: new Date(now().getTime() + 120000),
        },
      },
    );
    if (!claimed.matchedCount) return;
    try {
      await reconcileClaimed(op, orders, owner);
    } finally {
      await Operation.updateOne(
        { _id: op._id, reconcileOwner: owner },
        { $set: { reconcileOwner: "", reconcileUntil: null } },
      );
    }
  }
  async function publish(input, actor = "") {
    return serial(async () => {
      await ready();
      if (
        typeof input.requestKey !== "string" ||
        !/^[a-z0-9_-]{6,100}$/i.test(input.requestKey)
      )
        throw fail("A stable publication request key is required");
      const prior = await Operation.findOne({
        requestKey: input.requestKey,
      }).lean();
      if (prior) {
        if (
          prior.accountIds.map(String).sort().join() !==
          accountIds(input.accountIds).sort().join()
        )
          throw fail("Request key belongs to different accounts", 409);
        return operationView(prior);
      }
      const checked = await vet(input.accountIds);
      await permission();
      let listing = await Listing.findOne({
        productKey: checked.productKey,
      }).lean();
      if (!listing || (!listing.externalId && !listing.activeOperationId))
        await noUntrackedOffer(
          checked.product,
          inventory.copyFor(checked.product).title,
        );
      if (!listing) {
        try {
          listing = (
            await Listing.create({
              product: checked.product,
              productKey: checked.productKey,
              section: checked.section,
              ...inventory.copyFor(checked.product),
              priceUsd: price(input.priceUsd),
            })
          ).toObject();
        } catch (error) {
          if (error.code !== 11000) throw error;
          listing = await Listing.findOne({
            productKey: checked.productKey,
          }).lean();
        }
      }
      const opId = crypto.randomUUID();
      let op;
      try {
        op = (
          await Operation.create({
            _id: opId,
            requestKey: input.requestKey,
            listingId: listing._id,
            accountIds: checked.vetted.map((v) => v.account._id),
            state: "preparing",
            createdBy: String(actor),
          })
        ).toObject();
      } catch (error) {
        if (error.code !== 11000) throw error;
        const existing = await Operation.findOne({
          requestKey: input.requestKey,
        }).lean();
        if (
          existing.accountIds.map(String).sort().join() !==
          input.accountIds.slice().sort().join()
        )
          throw fail("Request key belongs to different accounts", 409);
        return operationView(existing);
      }
      const leased = await Listing.updateOne(
        { _id: listing._id, activeOperationId: "" },
        { $set: { activeOperationId: opId } },
      );
      if (!leased.modifiedCount) {
        await Operation.updateOne(
          { _id: opId },
          {
            $set: {
              state: "rejected",
              error: "This product already has an unresolved publication",
            },
          },
        );
        throw fail("This product already has an unresolved publication", 409);
      }
      try {
        for (const value of checked.vetted) {
          const changed = await Account.updateOne(
            {
              _id: value.account._id,
              stage: "stock",
              updatedAt: value.account.updatedAt,
            },
            {
              $set: {
                stage: "listing",
                listingId: String(listing._id),
                saleOperationId: opId,
              },
            },
          );
          if (!changed.modifiedCount)
            throw fail(
              "Inventory changed while publishing; reload and retry",
              409,
            );
        }
        const prepared = await Operation.updateOne(
          { _id: opId, state: "preparing" },
          { $set: { state: "prepared" } },
        );
        if (!prepared.modifiedCount)
          throw fail("Publication changed before submission", 409);
        op.state = "prepared";
        let entries = [],
          offer = null;
        if (listing.externalId) {
          offer = await eld.getAccountOffer(listing.externalId);
          op.resumeAfter = /^active$/i.test(String(offer.offerState));
          if (op.resumeAfter) {
            op.pauseRequested = true;
            await Operation.updateOne(
              { _id: opId },
              { $set: { resumeAfter: true, pauseRequested: true } },
            );
            await eld.pauseAccountOffer(listing.externalId);
          }
          const fresh = await readStock(listing);
          offer = fresh.offer;
          entries = fresh.entries;
          if (!/^paused$/i.test(String(offer.offerState)))
            throw fail(
              "The existing offer is not paused; its stock was not rewritten",
              409,
            );
          const owned = await Account.find({
            listingId: String(listing._id),
            stage: "listed",
          })
            .select("+password +email")
            .lean();
          if (
            entries.some(
              (item) =>
                !owned.some(
                  (a) => a.loginKey === item.accountLogin.toLowerCase(),
                ),
            )
          )
            throw fail(
              "The offer contains stock outside this inventory; inspect it before appending",
              409,
            );
          for (const item of entries) {
            const account = owned.find(
              (a) => a.loginKey === item.accountLogin.toLowerCase(),
            );
            if (!(await deliveryMatches(item, account))) {
              op.resumeAfter = false;
              await Operation.updateOne(
                { _id: opId },
                { $set: { resumeAfter: false } },
              );
              await Listing.updateOne(
                { _id: listing._id, activeOperationId: opId },
                { $set: { status: "attention" } },
              );
              throw fail(
                "Existing delivery credentials need attention; the offer remains paused",
                409,
              );
            }
          }
          if (
            entries.some((item) =>
              checked.vetted.some(
                (v) => v.account.loginKey === item.accountLogin.toLowerCase(),
              ),
            )
          )
            throw fail("An account is already present in remote stock", 409);
        } else {
          const image = await eld.uploadImage(
            path.join(__dirname, "../public/images/league-starter.png"),
          );
          await Listing.updateOne(
            { _id: listing._id },
            { $set: { mainOfferImage: image } },
          );
          listing.mainOfferImage = image;
        }
        const dto = {
          title: offer?.offerTitle || listing.title,
          description: offer?.description ?? listing.description,
          priceUsd: offer
            ? price(
                Number(
                  offer.pricePerUnit?.currency === "USD"
                    ? offer.pricePerUnit.amount
                    : NaN,
                ),
              )
            : listing.priceUsd,
          hasOriginalEmail: true,
          mainOfferImage: offer?.mainOfferImage || listing.mainOfferImage,
          offerImages: offer?.offerImages || [],
          section: listing.section,
          entries: [...entries, ...checked.vetted.map(entry)],
          recoverByTitle: false,
        };
        const sending = await Operation.updateOne(
          { _id: opId, state: "prepared" },
          { $set: { state: "sending" } },
        );
        if (!sending.modifiedCount)
          throw fail("Publication changed before submission", 409);
        op.state = "sending";
        try {
          if (listing.externalId)
            await eld.updateAccountOffer(listing.externalId, dto);
          else {
            const created = await eld.createAccountOffer(dto);
            if (!created.id) throw fail(UNKNOWN, 502);
            listing.externalId = String(created.id);
            listing.url = eld.offerUrl(listing.externalId, listing.section);
            await Listing.updateOne(
              { _id: listing._id, activeOperationId: opId },
              { $set: { externalId: listing.externalId, url: listing.url } },
            );
            await Operation.updateOne(
              { _id: opId },
              { $set: { externalId: listing.externalId } },
            );
          }
        } catch (error) {
          if ([400, 401, 403, 404, 422, 429].includes(error.status)) {
            op.state = "prepared";
            await Operation.updateOne(
              { _id: opId },
              { $set: { state: "prepared" } },
            );
            throw fail(
              "Eldorado rejected this publication; its accounts were returned to stock",
              502,
            );
          }
          await uncertain(op, listing);
          return operationView(await Operation.findById(opId).lean());
        }
        await reconcileOperation(op, await eld.ordersInStates(ORDER_STATES));
      } catch (error) {
        if (op.state === "sending") await uncertain(op, listing);
        else {
          let restoreFailed = false;
          if (op.resumeAfter && listing.externalId) {
            try {
              if (
                (await Listing.exists({
                  _id: listing._id,
                  activeOperationId: opId,
                })) &&
                /^paused$/i.test(
                  String(
                    (await eld.getAccountOffer(listing.externalId)).offerState,
                  ),
                )
              )
                await eld.resumeAccountOffer(listing.externalId);
            } catch {
              restoreFailed = true;
            }
          }
          await reject(
            op,
            listing,
            restoreFailed
              ? "Publication failed before submission; the existing offer may still be paused"
              : error.safe
                ? error.message
                : "Publication could not be prepared",
          );
        }
        if (!error.safe)
          throw fail(
            "Publication could not be completed; inspect its saved operation",
            502,
          );
        throw error;
      }
      return operationView(await Operation.findById(opId).lean());
    });
  }
  async function sync() {
    return serial(async () => {
      await ready();
      // Pausing a known bad vault has no credential submission to repeat.
      // Recover an interrupted pause under its own durable, expiring guard.
      const interruptedPauses = await Listing.find({
        activeOperationId: /^audit-/,
        auditPauseUntil: { $lte: now() },
      })
        .limit(20)
        .lean();
      for (const listing of interruptedPauses) {
        const guard = "audit-" + crypto.randomUUID();
        const taken = await Listing.updateOne(
          {
            _id: listing._id,
            activeOperationId: listing.activeOperationId,
            auditPauseUntil: { $lte: now() },
          },
          {
            $set: {
              activeOperationId: guard,
              auditPauseUntil: new Date(now().getTime() + 120000),
            },
          },
        );
        if (!taken.modifiedCount) continue;
        try {
          await eld.pauseAccountOffer(listing.externalId);
          if (
            !/^paused$/i.test(
              String(
                (await eld.getAccountOffer(listing.externalId)).offerState,
              ),
            )
          )
            throw fail("Pause not confirmed", 502);
          await Listing.updateOne(
            { _id: listing._id, activeOperationId: guard },
            {
              $set: {
                activeOperationId: "",
                auditPauseUntil: null,
                status: "attention",
                lastError:
                  "A stored delivery credential changed; the offer is paused for inspection",
              },
            },
          );
        } catch {
          await Listing.updateOne(
            { _id: listing._id, activeOperationId: guard },
            {
              $set: {
                lastError:
                  "An interrupted invalid-vault pause needs reconciliation",
              },
            },
          );
        }
      }
      // An old pre-submission intent can be rejected only by winning its
      // state CAS. The sender must win prepared -> sending before any upload.
      const cutoff = new Date(now().getTime() - 15 * 60 * 1000);
      const abandoned = await Operation.find({
        state: { $in: ["preparing", "prepared"] },
        updatedAt: { $lt: cutoff },
      })
        .limit(50)
        .lean();
      for (const op of abandoned) {
        const won = await Operation.updateOne(
          { _id: op._id, state: op.state, updatedAt: op.updatedAt },
          {
            $set: {
              state: "rejected",
              error:
                "Preparation was interrupted before credentials were submitted",
            },
          },
        );
        if (won.modifiedCount)
          await reject(
            op,
            await Listing.findById(op.listingId).lean(),
            op.pauseRequested
              ? "Preparation was interrupted before submission; the existing offer may still be paused"
              : "Preparation was interrupted before credentials were submitted",
          );
      }
      const locked = await Listing.find({ activeOperationId: { $ne: "" } })
        .select("activeOperationId")
        .lean();
      const operations = await Operation.find({
        $or: [
          { state: { $in: ["sending", "unknown"] } },
          {
            _id: { $in: locked.map((l) => l.activeOperationId) },
            state: "confirmed",
          },
        ],
      })
        .sort({ createdAt: 1 })
        .limit(50)
        .lean();
      const listings = await Listing.find({ externalId: { $ne: "" } }).lean();
      if (!operations.length && !listings.length)
        return { checked: 0, attention: 0 };
      const orders = await eld.ordersInStates(ORDER_STATES);
      let attention = 0;
      for (const op of operations) {
        try {
          await reconcileOperation(op, orders);
        } catch {
          attention++;
          await uncertain(op, await Listing.findById(op.listingId).lean());
        }
      }
      for (const listing of listings) {
        if (listing.activeOperationId) continue;
        try {
          const { offer, entries } = await readStock(listing);
          const accounts = await Account.find({
            listingId: String(listing._id),
          })
            .select("+password +email")
            .lean();
          const evidence = await orderEvidence(listing, accounts, orders);
          let badDelivery = false;
          for (const item of entries) {
            const account = accounts.find(
              (a) =>
                a.loginKey === item.accountLogin.toLowerCase() &&
                a.stage === "listed",
            );
            if (account && !(await deliveryMatches(item, account)))
              badDelivery = true;
          }
          if (badDelivery && /^active$/i.test(String(offer.offerState))) {
            // Claim the same product's durable lock before a remote pause.
            // A concurrently starting publication cannot be resumed/paused by
            // an older read-only reconciliation snapshot.
            const guard = "audit-" + crypto.randomUUID();
            const lock = await Listing.updateOne(
              { _id: listing._id, activeOperationId: "" },
              {
                $set: {
                  activeOperationId: guard,
                  auditPauseUntil: new Date(now().getTime() + 120000),
                },
              },
            );
            if (!lock.modifiedCount) continue;
            try {
              await eld.pauseAccountOffer(listing.externalId);
              if (
                !/^paused$/i.test(
                  String(
                    (await eld.getAccountOffer(listing.externalId)).offerState,
                  ),
                )
              )
                throw fail("Could not confirm an invalid vault paused", 502);
              offer.offerState = "Paused";
            } finally {
              await Listing.updateOne(
                { _id: listing._id, activeOperationId: guard },
                { $set: { activeOperationId: "", auditPauseUntil: null } },
              );
            }
          }
          const missing = accounts.filter(
            (account) =>
              account.stage === "listed" &&
              !entries.some((e) =>
                identityMatches(
                  e,
                  account,
                  secret(account.email).toLowerCase(),
                ),
              ),
          );
          const unresolved = [];
          for (const account of missing)
            if (!(await Account.exists({ _id: account._id, stage: "sold" })))
              unresolved.push(account);
          const saleAttention = await Sale.exists({
            listingId: listing._id,
            needsAttention: true,
          });
          const error = badDelivery
            ? "A stored delivery credential changed; the offer remains paused for inspection"
            : unresolved.length
              ? "An account left remote stock without definite order evidence; it remains reserved"
              : [...evidence.values()].some((e) => e.mailIncomplete)
                ? "A sold account has incomplete mailbox delivery details; inspect its order"
                : saleAttention
                  ? "A recorded sale needs attention; inspect its order"
                  : "";
          if (error) attention++;
          await Listing.updateOne(
            { _id: listing._id, activeOperationId: "" },
            {
              $set: {
                remoteQuantity: entries.length,
                lastCheckedAt: now(),
                status: error
                  ? "attention"
                  : entries.length
                    ? /^active$/i.test(String(offer.offerState))
                      ? "active"
                      : "paused"
                    : "sold_out",
                lastError: error,
                priceUsd: Number(
                  offer.pricePerUnit?.currency === "USD"
                    ? offer.pricePerUnit.amount
                    : listing.priceUsd,
                ),
              },
            },
          );
        } catch {
          attention++;
          await Listing.updateOne(
            { _id: listing._id },
            {
              $set: {
                lastError:
                  "Marketplace reconciliation is unavailable; account reservations are unchanged",
              },
            },
          );
        }
      }
      return { checked: operations.length + listings.length, attention };
    });
  }
  async function overview() {
    const [listings, operations, sales] = await Promise.all([
      Listing.find({}).sort({ createdAt: -1 }).limit(100).lean(),
      Operation.find({}).sort({ createdAt: -1 }).limit(100).lean(),
      Sale.find({}).sort({ createdAt: -1 }).limit(100).lean(),
    ]);
    return {
      listings: listings.map(listingView),
      operations: operations.map(operationView),
      sales: sales.map((s) => ({
        orderId: s.orderId,
        listingId: String(s.listingId),
        accountIds: s.accountIds.map(String),
        state: s.state,
        soldAt: s.soldAt,
        needsAttention: s.needsAttention,
      })),
    };
  }
  return { preview, publish, sync, overview };
}
let service;
function current() {
  return (service ||= createService());
}
let timer;
module.exports = {
  createService,
  checkOwnership,
  operationView,
  listingView,
  preview: (...args) => current().preview(...args),
  publish: (...args) => current().publish(...args),
  sync: (...args) => current().sync(...args),
  overview: (...args) => current().overview(...args),
  start() {
    if (!timer) {
      timer = setInterval(
        () =>
          current()
            .sync()
            .catch(() => {}),
        60 * 1000,
      );
      timer.unref();
    }
  },
  stop() {
    clearInterval(timer);
    timer = null;
  },
};
