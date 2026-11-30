// Local preview: node dev-server.mjs  (then open http://localhost:3000)
// Use MOCK_LLM=1 to run without an API key, or set GEMINI_API_KEY for the real model.
import http from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { handle } from "./lib/core.mjs";

const root = join(process.cwd(), "public");
const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json", ".mp3": "audio/mpeg", ".mp4": "video/mp4" };

http
  .createServer(async (req, res) => {
    if (req.url === "/api/agent" && req.method === "POST") {
      let raw = "";
      for await (const c of req) raw += c;
      let body = {};
      try { body = JSON.parse(raw); } catch {}
      const { status, json } = await handle(body, req.socket.remoteAddress);
      res.writeHead(status, { "Content-Type": "application/json" });
      return res.end(JSON.stringify(json));
    }
    const path = normalize(decodeURIComponent(req.url.split("?")[0])).replace(/^(\.\.[/\\])+/, "");
    const file = join(root, path === "/" ? "index.html" : path);
    try {
      const data = await readFile(file);
      res.writeHead(200, { "Content-Type": types[extname(file)] || "application/octet-stream" });
      res.end(data);
    } catch {
      res.writeHead(404);
      res.end("Not found");
    }
  })
  .listen(process.env.PORT || 3000, () => console.log(`Ringback running at http://localhost:${process.env.PORT || 3000}`));
