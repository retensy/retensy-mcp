#!/usr/bin/env node
// Выгрузка исследования «Привлечь»: grow_research_export и grow_research_export_status есть в tools/list,
// вызов уходит в /api/agent-tools/invoke с collectionId или folderId, ответ с link доходит до клиента.
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const home = fs.mkdtempSync(join(os.tmpdir(), "rmcp-grow-export-"));
const invoked = [];
const NAMES = [];
const srv = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    res.writeHead(200, { "Content-Type": "application/json" });
    if (req.url === "/api/agent-tools/catalog") {
      res.end(JSON.stringify({ tools: NAMES.map((name) => ({ name, description: name, inputSchema: { type: "object", properties: {} } })) }));
    } else if (req.url === "/api/agent-tools/invoke") {
      invoked.push(JSON.parse(body || "{}"));
      res.end(JSON.stringify({ ok: true, status: "DONE", link: "https://retensy.com/api/grow/exports/e1/download" }));
    } else res.end("{}");
  });
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const child = spawn(process.execPath, [join(root, "src", "index.mjs")], {
  env: { ...process.env, HOME: home, USERPROFILE: home, RETENSY_BASE_URL: `http://127.0.0.1:${srv.address().port}`, RETENSY_MCP_TOKEN: "zmcp_default", RETENSY_MCP_TELEMETRY: "off", RETENSY_MCP_AUTOUPDATE: "0" },
  stdio: ["pipe", "pipe", "ignore"],
});
const waiting = new Map();
createInterface({ input: child.stdout }).on("line", (l) => { const m = JSON.parse(l); if (m.id != null) waiting.get(m.id)?.(m.result); });
let nextId = 1;
const rpc = (method, params) => new Promise((r) => { const id = nextId++; waiting.set(id, r); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
const call = async (name, args = {}) => { const r = await rpc("tools/call", { name, arguments: args }); return { err: !!r.isError, text: r.content.map((c) => c.text).join("") }; };
let failed = 0;
const check = (name, ok) => { console.log(`  ${ok ? "ok" : "FAIL"}  ${name}`); if (!ok) failed++; };

try {
  await rpc("initialize", {});
  const tools = (await rpc("tools/list", {})).tools;
  const exp = tools.find((t) => t.name === "grow_research_export");
  check("grow_research_export в tools/list", !!exp);
  check("есть collectionId и folderId", !!exp?.inputSchema.properties.collectionId && !!exp?.inputSchema.properties.folderId);
  check("grow_research_export_status в tools/list", !!tools.find((t) => t.name === "grow_research_export_status"));
  const r = await call("grow_research_export", { collectionId: "c1" });
  check("вызов идёт в invoke с collectionId", invoked.at(-1)?.name === "grow_research_export" && invoked.at(-1)?.args?.collectionId === "c1");
  check("ссылка на ZIP доходит до клиента", !r.err && r.text.includes("/api/grow/exports/e1/download"));
  await call("grow_research_export", { folderId: "f1" });
  check("подборка: folderId уходит аргументом", invoked.at(-1)?.args?.folderId === "f1");
  await call("grow_research_export_status", { exportId: "e1" });
  check("статус: exportId уходит аргументом", invoked.at(-1)?.name === "grow_research_export_status" && invoked.at(-1)?.args?.exportId === "e1");
} finally {
  child.kill();
  srv.close();
  fs.rmSync(home, { recursive: true, force: true });
}
console.log(failed ? "grow-export FAILED" : "grow-export OK");
process.exit(failed ? 1 : 0);
