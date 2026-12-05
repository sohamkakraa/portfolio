// Renders demo mixes in headless Chromium. Usage: node render-samples.mjs <bundleDir> <outDir> <job.json>
// The job file is { "analyse": ["a.mp3", ...], "mixes": [{ "name": "x", "tracks": [...], "stay": 40, "force": [] }] }
import { chromium } from "playwright";
import http from "http";
import fs from "fs";
import path from "path";
const [dir, outDir, jobFile] = process.argv.slice(2);
const job = JSON.parse(fs.readFileSync(jobFile, "utf8"));
const types = { ".js": "text/javascript", ".mjs": "text/javascript", ".html": "text/html", ".mp3": "audio/mpeg", ".wav": "audio/wav" };
const srv = http
  .createServer((q, r) => {
    // The stretch worklet is the patched copy the site serves, so tests run the same code.
    const f = q.url.startsWith("/dj/") ? path.join("public", q.url) : path.join(dir, decodeURIComponent(q.url === "/" ? "/index.html" : q.url));
    fs.readFile(f, (e, d) => {
      if (e) {
        r.writeHead(404);
        r.end();
      } else {
        r.writeHead(200, { "content-type": types[path.extname(f)] ?? "application/octet-stream" });
        r.end(d);
      }
    });
  })
  .listen(4598);
const b = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined });
const p = await b.newPage();
p.on("pageerror", (e) => console.log("[error]", e.message));
let fd = {};
await p.exposeFunction("savePcm", (which, b64) => fs.writeSync(fd[which], Buffer.from(b64, "base64")));
await p.goto("http://localhost:4598/");
if (job.analyse) console.table(await p.evaluate((n) => window.analyseAll(n), job.analyse));
for (const m of job.mixes ?? []) {
  const raw = path.join(outDir, `${m.name}.pcm`);
  fd = { mix: fs.openSync(raw, "w"), stems: fs.openSync(path.join(outDir, `${m.name}.stems`), "w") };
  const res = await p.evaluate((m) => window.renderMix(m.tracks, m.stay, m.force ?? []), m);
  fs.closeSync(fd.mix);
  fs.closeSync(fd.stems);
  fs.writeFileSync(path.join(outDir, `${m.name}.json`), JSON.stringify({ sampleRate: 44100, stemRate: 11025, decks: m.tracks.length, seconds: res.seconds, transitions: res.timeline }, null, 1));
  console.log(`\n${m.name}: ${res.seconds.toFixed(0)}s, peak ${res.peak}`);
  for (const n of res.notes) console.log("  " + n);
}
await b.close();
srv.close();
