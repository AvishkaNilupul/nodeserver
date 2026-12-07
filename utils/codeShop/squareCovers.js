"use strict";

const path = require("node:path");
const fsPromises = require("node:fs/promises");
const { parseArgs } = require("node:util");

class SwapError extends Error {}
function check(condition, message) {
  if (!condition) throw new SwapError(message);
}

// Only our own fixed diagnostics are printable. Connector errors can contain
// response bodies, headers and signed URLs.
function safeMessage(error) {
  return error instanceof SwapError ? error.message : "Operation failed";
}

function parseOptions(argv) {
  const options = {
    apply: { type: "boolean" },
    all: { type: "boolean" },
    only: { type: "string" },
    limit: { type: "string" },
    out: { type: "string" },
    rollback: { type: "string" },
    "gap-ms": { type: "string" },
  };
  let args;
  try {
    args = parseArgs({ args: argv, options, tokens: true });
  } catch {
    throw new SwapError("Unknown flag, missing value or unexpected argument");
  }
  check(args.tokens.length === new Set(args.tokens.map((t) => t.name)).size, "Duplicate flag");
  const v = args.values;
  const selectors = [v.only, v.limit, v.all].filter((x) => x !== undefined).length;
  check(selectors <= 1, "Choose only one of --only, --limit or --all");
  check(!v.apply || v.rollback || selectors === 1, "--apply requires --only, --limit or --all");
  check(!v.rollback || selectors === 0, "--rollback takes its selection from the manifest");
  for (const key of ["out", "rollback"]) {
    check(v[key] === undefined || v[key].trim(), "Empty path");
  }
  const integer = (value, min, max, message) => {
    const n = Number(value);
    check(/^\d+$/.test(value) && Number.isSafeInteger(n) && n >= min && n <= max, message);
    return n;
  };
  const gapMs = integer(v["gap-ms"] ?? "5000", 2000, 2147483647, "--gap-ms must be 2000 to 2147483647");
  const limit =
    v.limit === undefined
      ? undefined
      : integer(v.limit, 1, Number.MAX_SAFE_INTEGER, "--limit must be a positive integer");
  const only = v.only?.split(",").map((s) => s.trim());
  if (only) {
    check(only.every(validId) && new Set(only).size === only.length, "--only requires distinct offer IDs");
  }
  return { apply: !!v.apply, rollback: v.rollback, only, limit, out: v.out, gapMs };
}

function validId(id) {
  return typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id);
}

function emptyCounters() {
  return { refreshBlocked: 0, cookiesStripped: 0, savesBlocked: 0 };
}

function installSessionGuards({ axios, settings, log = console.log }) {
  const counters = emptyCounters();
  function blockRefresh(url) {
    if (String(url).includes("/authentication/refreshTokens")) {
      counters.refreshBlocked++;
      throw new SwapError("Session refresh blocked");
    }
  }
  axios.interceptors.request.use((config) => {
    blockRefresh(config.url);
    blockRefresh(config.baseURL);
    if (config.baseURL) {
      blockRefresh(config.baseURL.replace(/\/+$/, "") + "/" + String(config.url).replace(/^\/+/, ""));
    }
    // Axios follows redirects below its request interceptors.
    const previous = config.beforeRedirect;
    config.beforeRedirect = function (options, ...rest) {
      previous?.call(this, options, ...rest);
      blockRefresh(options.path);
    };
    return config;
  });
  function strip(response) {
    const config = response?.config;
    if (!config?.url || !response.headers) return response;
    const url = response.request?.res?.responseUrl || config.url;
    const host = new URL(url, config.baseURL || "http://localhost").hostname.toLowerCase();
    if (host === "eldorado.gg" || host.endsWith(".eldorado.gg")) {
      for (const key of Object.keys(response.headers)) {
        if (key.toLowerCase() === "set-cookie") {
          delete response.headers[key];
          counters.cookiesStripped++;
        }
      }
    }
    return response;
  }
  axios.interceptors.response.use(strip, (error) => {
    strip(error.response);
    throw error;
  });
  settings.saveSettings = () => {
    counters.savesBlocked++;
    log("Session guard blocked saveSettings");
  };
  return counters;
}

// Model defaults and connector loading belong to the CLI. Query only the fields
// the cover and audit need. A null product.offer must never match unowned rows.
async function listOffers({ CodeProduct, MarketplaceListing }) {
  const products = await CodeProduct.find({ status: "active" })
    .sort({ createdAt: 1, _id: 1 })
    .select("offer name texts.coverTitle texts.coverServiceText texts.coverBullets slots.slotKey slots.image")
    .lean();
  const offers = new Map();
  for (const product of products) {
    if (!product.offer) continue;
    const rows = await MarketplaceListing.find({
      accountOffer: product.offer,
      marketplace: "eldorado",
      status: "active",
    })
      .sort({ _id: 1 })
      .select("externalId title")
      .lean();
    for (const row of rows) {
      const id = row.externalId;
      check(validId(id) && !offers.has(id), "Invalid or ambiguous listing ID in the active catalog");
      offers.set(id, {
        product,
        rowId: row._id,
        info: {
          productId: String(product._id),
          productName: product.name,
          offerId: id,
          title: row.title,
        },
      });
    }
  }
  return offers;
}

function imageNames(image) {
  const { smallImage, largeImage, originalSizeImage } = image || {};
  return { smallImage, largeImage, originalSizeImage };
}
function validImage(image) {
  return Object.values(imageNames(image)).every((value) => typeof value === "string" && value.trim());
}
function snapshot(offer) {
  return {
    mainOfferImage: imageNames(offer?.mainOfferImage),
    offerTitle: offer?.offerTitle,
    price: offer?.pricePerUnit?.amount,
    quantity: offer?.quantity,
    offerState: offer?.offerState,
  };
}
function displayQuantity(n) {
  return Number.isSafeInteger(n) ? n : "?";
}
function verify(before, after, target) {
  check(after.mainOfferImage.largeImage === target.largeImage, "Image verification failed");
  check(after.offerState === "Active", "Offer is no longer Active");
  check(after.offerTitle === before.offerTitle, "Offer title changed");
  check(after.price === before.price, "Offer price changed");
  check(Number.isSafeInteger(after.quantity) && after.quantity >= 0, "Invalid quantity after update");
  check(after.quantity <= before.quantity, "Offer quantity increased");
}

// argv is parsed on every entry, including injected runs. The CLI also parses
// before connecting so invalid commands cannot even open a database connection.
function createSquareCoverSwap(deps) {
  const {
    models,
    getMarketplace,
    counters,
    buildCover,
    log = console.log,
    fs = fsPromises,
    sharp = (...args) => require("sharp")(...args),
    now = () => new Date(),
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = deps;

  function sessionOK() {
    check(counters && counters.refreshBlocked === 0, "Session guards missing or refresh blocked");
  }

  async function writeJSON(file, data) {
    const tmp = file + ".tmp";
    try {
      await fs.writeFile(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600, flush: true });
      await fs.rename(tmp, file);
    } catch (err) {
      await fs.rm(tmp, { force: true });
      throw err;
    }
  }

  async function select(opts, catalog) {
    if (opts.rollback) {
      const manifest = JSON.parse(await fs.readFile(opts.rollback, "utf8"));
      check(
        manifest?.mode === "apply" && Array.isArray(manifest.entries),
        "Expected a square-cover apply manifest",
      );
      const seen = new Set();
      return manifest.entries
        // A failed entry whose update was sent may have changed the live image
        // (the write can land and only its readback fail): restore it too.
        .filter((e) => e.status === "swapped" || (e.status === "failed" && e.updateSent === true))
        .map((entry) => {
          const item = catalog.get(entry.offerId);
          check(
            item && item.info.productId === entry.productId,
            "Rollback offer is outside the active code-shop Eldorado catalog",
          );
          check(
            !seen.has(entry.offerId) && validImage(entry.before?.mainOfferImage),
            "Duplicate or incomplete rollback entry",
          );
          seen.add(entry.offerId);
          return { ...item, restore: imageNames(entry.before.mainOfferImage) };
        });
    }
    const all = [...catalog.values()];
    if (opts.only) {
      check(
        opts.only.every((id) => catalog.has(id)),
        "Unknown --only ID in the active code-shop Eldorado catalog",
      );
      return all.filter((item) => opts.only.includes(item.info.offerId));
    }
    return all.slice(0, opts.limit);
  }

  async function render(item, out, withPreview, upload) {
    const temp = await buildCover(item.product, { square: true });
    try {
      const file = path.join(out, item.info.offerId + ".png");
      // The generator may have used JPEG to fit the marketplace upload budget.
      await sharp(temp).png().toFile(file);
      if (withPreview) {
        await sharp(file)
          .resize(255, 255)
          .png()
          .toFile(path.join(out, item.info.offerId + "-255.png"));
      }
      if (upload) await upload(temp);
    } finally {
      await fs.unlink(temp);
    }
  }

  async function checkMembership(item) {
    const product = await models.CodeProduct.exists({
      _id: item.product._id,
      offer: item.product.offer,
      status: "active",
    });
    const row =
      product &&
      (await models.MarketplaceListing.exists({
        _id: item.rowId,
        accountOffer: item.product.offer,
        externalId: item.info.offerId,
        marketplace: "eldorado",
        status: "active",
      }));
    check(row, "Offer left the active code-shop Eldorado catalog");
  }

  async function change(item, entry, out, save) {
    await checkMembership(item);
    sessionOK();
    const mp = getMarketplace();
    const id = entry.offerId;
    const live = await mp.eldoradoOffer(id);
    sessionOK();
    if (live) entry.before = snapshot(live);
    if (live?.offerState !== "Active") {
      const reason = live ? "Offer is not Active" : "Offer not found";
      check(!item.restore, reason);
      Object.assign(entry, { status: "skipped", reason });
      return;
    }
    const before = entry.before;
    entry.status = "read";
    await save();
    check(
      validImage(before.mainOfferImage) &&
        typeof before.offerTitle === "string" &&
        Number.isFinite(before.price) &&
        Number.isSafeInteger(before.quantity) &&
        before.quantity >= 0,
      "Incomplete active offer snapshot",
    );
    if (!item.restore) {
      await render(item, out, false, async (file) => {
        sessionOK();
        entry.uploaded = imageNames(await mp.eldoradoUploadImage(file));
        sessionOK();
        check(validImage(entry.uploaded), "Incomplete uploaded image");
        entry.status = "uploaded";
        await save();
      });
    }
    // A sale, retirement or relist may have happened during rendering/upload.
    await checkMembership(item);
    const mainOfferImage = item.restore || entry.uploaded;
    sessionOK();
    entry.updateSent = true;
    try {
      entry.after = snapshot(await mp.eldoradoUpdateOffer(id, { mainOfferImage }));
    } catch {
      sessionOK();
      throw new SwapError("Update or readback failed; live image is unverified");
    }
    sessionOK();
    verify(before, entry.after, mainOfferImage);
    entry.status = "swapped";
  }

  async function run(argv = []) {
    const opts = parseOptions(argv);
    if (opts.apply || opts.rollback) sessionOK();
    const items = await select(opts, await listOffers(models));
    const stamp = now()
      .toISOString()
      .replace(/[-:]/g, "")
      .replace(/\.\d{3}/, "");
    const out = path.resolve(opts.out || "_square-covers-" + stamp);
    const name = opts.rollback ? "rollback-result.json" : opts.apply ? "manifest.json" : "plan.json";
    const report = {
      mode: opts.rollback ? (opts.apply ? "rollback" : "rollback-preview") : opts.apply ? "apply" : "preview",
      entries: [],
    };
    const save = () => writeJSON(path.join(out, name), report);
    const summary = { swapped: 0, skipped: 0, failed: 0, out };
    // Claim even an existing empty --out atomically. Once the initial report
    // exists it prevents every future run (including another mode) from reuse.
    await fs.mkdir(out, { recursive: true, mode: 0o700 });
    const lock = path.join(out, ".square-covers-lock");
    try {
      await fs.mkdir(lock);
    } catch (err) {
      if (err.code === "EEXIST") throw new SwapError("Output directory is in use");
      throw err;
    }
    try {
      check((await fs.readdir(out)).length === 1, "Output directory must be empty");
      await save();
    } finally {
      await fs.rmdir(lock);
    }
    for (const [index, item] of items.entries()) {
      const entry = { ...item.info };
      report.entries.push(entry);
      try {
        if (index && opts.apply) await sleep(opts.gapMs);
        if (opts.apply) {
          await change(item, entry, out, save);
        } else {
          if (!opts.rollback) await render(item, out, true);
          entry.status = "planned";
        }
        await save();
      } catch (err) {
        entry.status = "failed";
        entry.reason = safeMessage(err);
        try {
          await save();
        } catch {
          // The preceding atomic checkpoint still exists. Preserve the true
          // progress and directory in the CLI summary even when the disk fails.
          entry.reason = "Journal write failed; inspect the last checkpoint";
        }
      }
      if (entry.status !== "planned") summary[entry.status]++;
      const productName = String(entry.productName)
        .replace(/[\s\p{Cc}]+/gu, " ")
        .slice(0, 90);
      log(
        `${entry.offerId} ${productName} ${entry.status}${entry.reason ? " (" + entry.reason + ")" : ""} qty ${displayQuantity(entry.before?.quantity)}→${displayQuantity(entry.after?.quantity)}`,
      );
      if (entry.status === "failed") break;
    }
    return summary;
  }
  return { run };
}

module.exports = { createSquareCoverSwap, installSessionGuards, parseOptions, emptyCounters, safeMessage };
