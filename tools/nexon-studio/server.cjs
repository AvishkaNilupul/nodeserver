"use strict";
const http = require("node:http"),
  fs = require("node:fs"),
  path = require("node:path"),
  os = require("node:os");
const { spawn } = require("node:child_process");
const ROOT = path.resolve(__dirname, "../.."),
  ORIGIN = "http://127.0.0.1:4133";
const REMOTE = String.raw`
const path=require('path');process.chdir(args.app);const rq=require('module').createRequire(args.app+'/package.json');rq('dotenv').config({quiet:true});
(async()=>{const mongoose=rq('mongoose');await mongoose.connect(rq('./config/config').MONGO_URI);try{const service=rq('./utils/nexonStudio');const [op,id]=args.action;let out;
if(op==='sales')out=await rq('./utils/nexonSales').action(args.body);else
if(op==='state')out=await service.state();else if(op==='create')out={job:await service.create(args.body)};else if(op==='bootstrap')out=await service.bootstrap(id);else if(op==='event')out={job:await service.event(id,args.body)};else if(op==='code')out={verification:await service.code(id)};else if(op==='cancel')out={job:await service.cancel(id)};else if(op==='credentials')out=await service.credentials(id);else throw Error('unsupported_operation');
console.log(JSON.stringify({ok:true,...out}));}finally{await mongoose.disconnect();}})().catch(e=>{console.log(JSON.stringify({ok:false,error:/^[a-z_]+$/.test(e.message)?e.message:'studio_connection_failed'}));process.exitCode=1;});`;
function action(method, url) {
  if (method === "GET" && url === "/api/nexon/state") return ["state"];
  if (method === "POST" && url === "/api/nexon/sales") return ["sales"];
  if (method === "POST" && url === "/api/nexon/signup") return ["create"];
  let match = url.match(
    /^\/api\/nexon\/signup\/([a-f\d]{24})\/(bootstrap|event|code|cancel)$/,
  );
  if (method === "POST" && match) return [match[2], match[1]];
  match = url.match(/^\/api\/nexon\/accounts\/([a-f\d]{24})\/credentials$/);
  if (method === "POST" && match) return ["credentials", match[1]];
  return null;
}
async function remote(action, body = {}) {
  const c = JSON.parse(
    fs.readFileSync(
      path.join(os.homedir(), ".local/share/soop-studio/config.json"),
      "utf8",
    ),
  );
  const input =
    "const args=" +
    JSON.stringify({ app: c.app, action, body }) +
    ";\n" +
    REMOTE;
  return new Promise((resolve, reject) => {
    const child = spawn(
      "ssh",
      [
        "-i",
        c.sshKey,
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=15",
        c.host,
        "node -",
      ],
      { stdio: ["pipe", "pipe", "ignore"] },
    );
    let output = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), 90000);
    child.stdout.on("data", (d) => {
      output += d;
      if (output.length > 2e6) child.kill();
    });
    child.on("error", () => {
      clearTimeout(timer);
      reject(Error("studio_connection_failed"));
    });
    child.on("close", () => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(output.trim().split("\n").at(-1)));
      } catch {
        reject(Error("studio_connection_failed"));
      }
    });
    child.stdin.end(input);
  });
}
const ASSETS = {
  "/nexon/maple-na.jpg": ["public/nexon/maple-na.jpg", "image/jpeg"],
  "/nexon/theme.js": ["public/nexon/theme.js", "application/javascript"],
  "/": ["views/nexon.html", "text/html"],
  "/nexon.html": ["views/nexon.html", "text/html"],
  "/nexon/nexon.js": ["public/nexon/nexon.js", "application/javascript"],
  "/nexon/nexon.css": ["public/nexon/nexon.css", "text/css"],
  "/soop/soop.css": ["public/soop/soop.css", "text/css"],
};
function server() {
  return http.createServer(async (req, res) => {
    const json = (code, data) => {
      res.writeHead(code, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify(data));
    };
    if (req.headers.host !== "127.0.0.1:4133")
      return json(403, { ok: false, error: "invalid_host" });
    const url = new URL(req.url, ORIGIN).pathname;
    if (
      req.method === "POST" &&
      (req.headers.origin !== ORIGIN ||
        !String(req.headers["content-type"] || "").startsWith(
          "application/json",
        ))
    )
      return json(403, { ok: false, error: "invalid_origin" });
    if (req.method === "GET" && url === "/admin-nav.js") {
      res.writeHead(200, { "Content-Type": "application/javascript" });
      return res.end(
        'document.querySelector("aside.nav")?.remove();document.querySelector("main").style.marginLeft="0";',
      );
    }
    if (req.method === "GET" && url === "/admin-nav.css") {
      res.writeHead(200, { "Content-Type": "text/css" });
      return res.end("");
    }
    const asset = ASSETS[url];
    if (req.method === "GET" && asset) {
      res.writeHead(200, {
        "Content-Type": asset[1],
        "Cache-Control": "no-store",
      });
      return fs.createReadStream(path.join(ROOT, asset[0])).pipe(res);
    }
    const op = action(req.method, url);
    if (!op) return json(404, { ok: false, error: "not_found" });
    try {
      let raw = "";
      for await (const part of req) {
        raw += part;
        if (raw.length > 16000)
          return json(413, { ok: false, error: "request_too_large" });
      }
      const result = await remote(op, raw ? JSON.parse(raw) : {});
      json(result.ok ? 200 : 400, result);
    } catch {
      json(503, { ok: false, error: "studio_connection_failed" });
    }
  });
}
if (require.main === module)
  server().listen(4133, "127.0.0.1", () =>
    console.log("Nexon Studio listening on " + ORIGIN),
  );
module.exports = { server, action };
