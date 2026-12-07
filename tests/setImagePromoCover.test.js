const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const sharp = require("sharp");
const { buildPromoCoverImage, promoSquareLayout } = require("../utils/setImage");

test("portrait promo covers match the original PNG bytes", async (t) => {
  const dir = await fs.mkdtemp(path.join(__dirname, "../public/portrait-test-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await sharp({ create: { width: 32, height: 24, channels: 4, background: "#3068be" } }).png().toFile(path.join(dir, "tile.png"));

  const long = "Champions of the Embers of the Uncrowned Kingdom Code Bundle";
  const bullets = ["Instant Automatic Delivery", "Redeem on Your Own Account", "Includes Every Reward", "One Bundle Per Account"];
  for (const [cols, rows, title, count, square, expected] of [
    [2, 2, "Code Bundle", 0, undefined, "038e6a02f66e1bbd994d4a10479fa34d944d5d1a42526c118d4d5d632142dbbb"],
    [6, 2, long, 2, false, "56e4cea09f7e0623054b47ebc7dc1ee54d58389d3104a44e34daf2ca1c045645"],
    [6, 3, long, 4, "true", "15aaef1a7a0a3307586244378790d97b5598b9afd44c3337660cd58babcc9c98"],
  ]) {
    const file = await buildPromoCoverImage({
      cols, rows, title, square, serviceText: "12 Redeem Codes", bullets: bullets.slice(0, count),
      itemImages: ["/" + path.basename(dir) + "/tile.png"], twitchTiles: false,
    });
    t.after(() => fs.unlink(file));
    assert.equal(crypto.createHash("sha256").update(await fs.readFile(file)).digest("hex"), expected, cols + "x" + rows);
  }
});

test("square layout centres disjoint text and grid bands for every supported grid", () => {
  for (let cols = 2; cols <= 6; cols++) {
    for (let rows = 2; rows <= 6; rows++) {
      for (const titleLineCount of [1, 2, 3]) {
        for (const hasService of [true, false]) {
          for (const bulletCount of [0, 1, 2, 3, 4]) {
            const l = promoSquareLayout({ cols, rows, titleLineCount, hasService, bulletCount });
            assert.deepEqual([l.W, l.H], [1024, 1024]);
            assert.ok(l.topPad > 0 && l.titleFs >= 60 && l.titleLineH >= l.titleFs);
            assert.equal(l.titleH, titleLineCount * l.titleLineH);
            assert.ok(l.topPad + l.titleH + (hasService ? l.serviceFs : 0) < l.gridTop);
            const gridW = cols * l.cardW + (cols - 1) * l.GAP;
            assert.ok(l.gridX > 0 && Math.abs(1024 - gridW - 2 * l.gridX) <= 1);
            assert.equal(l.gridH, rows * l.cardW + (rows - 1) * l.GAP);
            const shadowEnd = l.gridTop + l.gridH + 6;
            const bottom = l.bulletCount ? l.bulletsTop + l.bulletCount * l.bulletLineH : shadowEnd;
            assert.ok(l.bulletLineH >= l.bulletFs && (!l.bulletCount || l.bulletsTop > shadowEnd));
            assert.ok(Math.abs(1024 - bottom - l.topPad) <= 1);
            assert.ok(l.cardW > 0 && (l.cardW >= 110 || l.bulletCount === 0));
            assert.ok(l.bulletCount >= 0 && l.bulletCount <= bulletCount);
            if (l.bulletCount < bulletCount) {
              // Restoring even one more bullet would cross the minimum.
              const extraFooter = (l.bulletCount + 1) * l.bulletLineH + 20;
              const gridSpace = 1024 - 80 - (l.gridTop - l.topPad) - extraFooter - (rows - 1) * l.GAP;
              assert.ok(Math.floor(gridSpace / rows) < 110);
            }
          }
        }
      }
    }
  }
});

test("wide title, service and bullet text each render inside the square margins", async (t) => {
  const file = await buildPromoCoverImage({
    square: true, cols: 6, rows: 4, title: "W".repeat(22),
    serviceText: "W".repeat(45), bullets: ["W".repeat(90)],
  });
  t.after(() => fs.unlink(file));
  const l = promoSquareLayout({ cols: 6, rows: 4, titleLineCount: 1, hasService: true, bulletCount: 1 });
  const { data, info } = await sharp(file).raw().toBuffer({ resolveWithObject: true });
  for (const [top, bottom] of [[l.topPad, l.topPad + l.titleH], [l.topPad + l.titleH, l.gridTop], [l.bulletsTop, l.H]]) {
    let left = l.W, right = -1;
    for (let y = top; y < bottom; y++) {
      for (let x = 0; x < l.W; x++) {
        const pixel = (y * l.W + x) * info.channels;
        if (data[pixel] > 225 && data[pixel + 1] > 218 && data[pixel + 2] > 245) {
          left = Math.min(left, x);
          right = Math.max(right, x);
        }
      }
    }
    assert.ok(right > left, "text is visible in this band");
    assert.ok(left >= 20 && right < l.W - 20, "wide text has space on both sides");
  }
});
