const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { spawn } = require("node:child_process");
const { withG2gSessionLock } = require("../utils/g2gSessionLock");
async function temporary(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "g2g-auth-lock-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}
test("a live auth lock is not stolen and is released after failure", async () =>
  temporary(async (dir) => {
    const file = path.join(dir, "auth.lock");
    await assert.rejects(
      withG2gSessionLock(
        async () => {
          await assert.rejects(
            withG2gSessionLock(
              () => {
                throw Error("must not run");
              },
              { file, waitMs: 10, retryMs: 2 },
            ),
            /busy in another process/,
          );
          throw Error("exchange failed");
        },
        { file },
      ),
      /exchange failed/,
    );
    await withG2gSessionLock(
      async (lease) => {
        await lease.assertOwned();
      },
      { file },
    );
    // The inode stays: replacing it would split the OS lock.
    assert.ok((await fs.stat(file)).isFile());
  }));
test("a leftover lock inode is reusable without stale-owner reaping", async () =>
  temporary(async (dir) => {
    const file = path.join(dir, "auth.lock");
    await fs.writeFile(file, "2147483647 dead-owner");
    let ran = false;
    await withG2gSessionLock(
      async (lease) => {
        await lease.assertOwned();
        ran = true;
      },
      { file, retryMs: 1 },
    );
    assert.equal(ran, true);
  }));
test("independent worker and CLI processes exchange a rotating session once and reuse the saved replacement", async () =>
  temporary(async (dir) => {
    const file = path.join(dir, "settings.json");
    await fs.writeFile(
      file,
      JSON.stringify({
        marketplaces: {
          g2g: {
            userId: "seller",
            accessToken: "expired",
            refreshToken: "seller.old",
            activeDeviceToken: "device",
            cookie: "refresh_token=seller.old; active_device_token=device",
          },
        },
        ownerNote: "preserved",
      }),
    );
    const token =
      "hdr." +
      Buffer.from(
        JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 900 }),
      ).toString("base64") +
      ".sig";
    let calls = 0;
    const server = http.createServer(async (req, res) => {
      calls++;
      let body = "";
      for await (const part of req) body += part;
      assert.match(JSON.parse(body).cookie, /refresh_token=seller.old/);
      setTimeout(() => {
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            data: { code: 2000, payload: { accessToken: token } },
            headers: {
              "set-cookie": [
                "refresh_token=seller.rotated; Path=/",
                "G2GSSRSESID=rotated; Path=/",
              ],
            },
          }),
        );
      }, 50);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const modulePath = require.resolve("../utils/marketplaces");
    const script = `
    const Module=require('node:module'),http=require('node:http');
    const fake=async()=>{throw Error('unexpected seller request');};
    fake.post=async(_url,_body,config)=>new Promise((resolve,reject)=>{
      const request=http.request({hostname:'127.0.0.1',port:process.env.AUTH_TEST_PORT,method:'POST'},response=>{let data='';response.on('data',part=>data+=part);response.on('end',()=>resolve(JSON.parse(data)));});
      request.on('error',reject);request.end(JSON.stringify({cookie:config.headers.Cookie}));
    });
    const original=Module._load;Module._load=function(name){if(name==='axios')return fake;return original.apply(this,arguments);};
    const mp=require(${JSON.stringify(modulePath)});
    process.on('message',async()=>{try{const token=await mp.g2gRefreshAccess();process.send({done:true,token});}catch(error){process.send({error:error.message});}finally{process.disconnect();}});
    process.send({ready:true});
  `;
    const workers = [];
    try {
      for (let i = 0; i < 2; i++) {
        const worker = spawn(process.execPath, ["-e", script], {
          env: {
            ...process.env,
            SETTINGS_FILE: file,
            CRED_SECRET: "test-only-auth-encryption",
            AUTH_TEST_PORT: String(server.address().port),
          },
          stdio: ["ignore", "pipe", "pipe", "ipc"],
        });
        let stderr = "";
        worker.stderr.on("data", (x) => (stderr += x));
        const ready = new Promise((resolve, reject) => {
          worker.on("message", (m) => {
            if (m.ready) resolve();
          });
          worker.on("error", reject);
          worker.on("exit", (code) => {
            if (code) reject(Error(stderr));
          });
        });
        const done = new Promise((resolve, reject) => {
          worker.on("message", (m) => {
            if (m.done) resolve(m);
            if (m.error) reject(Error(m.error));
          });
          worker.on("error", reject);
        });
        workers.push({ worker, ready, done });
      }
      await Promise.all(workers.map((x) => x.ready));
      workers.forEach((x) => x.worker.send({ go: true }));
      const results = await Promise.all(workers.map((x) => x.done));
      assert.equal(calls, 1);
      assert.ok(results.every((x) => x.token === token));
      const saved = JSON.parse(await fs.readFile(file, "utf8"));
      assert.equal(saved.ownerNote, "preserved");
      assert.ok(saved.marketplaces.g2g.cookie.startsWith("enc:v1:"));
    } finally {
      for (const { worker } of workers) worker.kill();
      await new Promise((resolve) => server.close(resolve));
    }
  }));

test("kernel releases the shared descriptor lock when its Node owner is killed", async () =>
  temporary(async (dir) => {
    const file = path.join(dir, "auth.lock");
    const helper = require.resolve("../utils/g2gSessionLock");
    const worker = spawn(
      process.execPath,
      [
        "-e",
        `
    require(${JSON.stringify(helper)}).withG2gSessionLock(async()=>{
      process.send({held:true});await new Promise(()=>{});
    },{file:${JSON.stringify(file)}}).catch(error=>{process.send({error:error.message});process.exitCode=1;});
  `,
      ],
      { stdio: ["ignore", "ignore", "pipe", "ipc"] },
    );
    try {
      await new Promise((resolve, reject) => {
        worker.once("error", reject);
        worker.on("message", (m) =>
          m.held ? resolve() : reject(Error(m.error)),
        );
      });
      const stopped = new Promise((resolve) => worker.once("exit", resolve));
      worker.kill("SIGKILL");
      await stopped;
      await withG2gSessionLock(
        async (lease) => {
          await lease.assertOwned();
        },
        { file, waitMs: 2000 },
      );
    } finally {
      worker.kill();
    }
  }));
