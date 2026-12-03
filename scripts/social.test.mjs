#!/usr/bin/env node
// social_*: публикация видео идёт через каталог сервиса (POST /api/agent-tools/invoke) с именем и аргументами инструмента.
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const home = fs.mkdtempSync(join(os.tmpdir(), "rmcp-social-"));
const seen = [];
const srv = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    if (req.url === "/api/agent-tools/invoke") seen.push(body);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const child = spawn(process.execPath, [join(root, "src", "index.mjs")], {
  env: { ...process.env, HOME: home, USERPROFILE: home, RETENSY_BASE_URL: `http://127.0.0.1:${srv.address().port}`, RETENSY_MCP_TOKEN: "zmcp_default", RETENSY_MCP_NO_UPDATE_CHECK: "1" },
  stdio: ["pipe", "pipe", "ignore"],
});
const waiting = new Map();
createInterface({ input: child.stdout }).on("line", (l) => { const m = JSON.parse(l); waiting.get(m.id)?.(m.result); });
let nextId = 1;
const rpc = (method, params) => new Promise((r) => { const id = nextId++; waiting.set(id, r); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
const call = async (name, args = {}) => { const r = await rpc("tools/call", { name, arguments: args }); return { err: !!r.isError, text: r.content.map((c) => c.text).join("") }; };
let failed = 0;
const check = (name, ok) => { console.log(`  ${ok ? "ok" : "FAIL"}  ${name}`); if (!ok) failed++; };

try {
  await rpc("initialize", {});
  const { tools } = await rpc("tools/list", {});
  const names = ["social_accounts", "social_post_create", "social_posts_list", "social_post_cancel"];
  check("4 social-инструмента в списке", names.every((n) => tools.some((x) => x.name === n)));
  const create = tools.find((x) => x.name === "social_post_create");
  check("создание помечено необратимым", create.annotations?.destructiveHint === true && /спроси пользователя/.test(create.description));
  check("mediaFileId и targets обязательны", create.inputSchema.required.includes("mediaFileId") && create.inputSchema.required.includes("targets"));
  await call("social_accounts");
  await call("social_post_create", { mediaFileId: "m1", targets: [{ platform: "TIKTOK", accountId: "a1", options: { tiktokPrivacy: "SELF_ONLY" } }], confirm: true });
  await call("social_post_cancel", { id: "p1", confirm: true });
  const sent = seen.map((b) => JSON.parse(b));
  check("accounts -> invoke social_accounts", sent[0]?.name === "social_accounts");
  check("create: аргументы без confirm", sent[1]?.name === "social_post_create" && sent[1].args.mediaFileId === "m1" && !("confirm" in sent[1].args) && sent[1].args.targets[0].platform === "TIKTOK");
  check("cancel -> invoke social_post_cancel{id}", sent[2]?.name === "social_post_cancel" && sent[2].args.id === "p1");
} finally {
  child.kill();
  srv.close();
  fs.rmSync(home, { recursive: true, force: true });
}
console.log(failed ? "social FAILED" : "social OK");
process.exit(failed ? 1 : 0);
