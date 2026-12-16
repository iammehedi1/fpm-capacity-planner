// Serve site/ under /fpm-capacity-planner/ like GitHub Pages. 127.0.0.1:11400 by default.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";

const BASE = "/fpm-capacity-planner/";
const PORT = Number(process.env.PORT ?? 11400);
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".txt": "text/plain" };

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  if (!url.pathname.startsWith(BASE)) { res.writeHead(302, { location: BASE }).end(); return; }
  let rel;
  try {
    rel = normalize(decodeURIComponent(url.pathname.slice(BASE.length)));
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (rel.startsWith("..")) { res.writeHead(400).end(); return; }
  if (!rel || rel === "." || rel.endsWith("/")) rel = join(rel, "index.html");
  try {
    const body = await readFile(join("site", rel));
    res.writeHead(200, { "content-type": TYPES[extname(rel)] ?? "application/octet-stream" }).end(body);
  } catch {
    res.writeHead(404).end("not found");
  }
}).listen(PORT, "127.0.0.1", () => console.log(`http://127.0.0.1:${PORT}${BASE}`));
