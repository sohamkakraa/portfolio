// Serves a bundled harness and runs it in headless Chromium. Usage: node run-harness.mjs <dir>
import { chromium } from "playwright";
import http from "http";
import fs from "fs";
import path from "path";
const dir = process.argv[2];
const srv = http
  .createServer((q, r) => {
    // The stretch worklet is the patched copy the site serves, so tests run the same code.
    const f = q.url.startsWith("/dj/") ? path.join("public", q.url) : path.join(dir, q.url === "/" ? "index.html" : q.url);
    fs.readFile(f, (e, d) => {
      if (e) {
        r.writeHead(404);
        r.end();
      } else {
        r.writeHead(200, { "content-type": /\.m?js$/.test(f) ? "text/javascript" : "text/html" });
        r.end(d);
      }
    });
  })
  .listen(4599);
const b = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined });
const p = await b.newPage();
p.on("console", (m) => console.log("[page]", m.text()));
p.on("response", (r) => r.status() >= 400 && console.log("[http]", r.status(), r.url()));
p.on("pageerror", (e) => console.log("[error]", e.message));
await p.goto("http://localhost:4599/");
const res = await p.evaluate(() => window.runDjTests());
console.log(JSON.stringify(res.sync));
for (const t of res.transitions) console.log(JSON.stringify(t));
await b.close();
srv.close();
