#!/usr/bin/env node
/**
 * upload_file / site_upload_asset при обрыве связи: понятная ошибка вместо голого «fetch failed».
 * Сервер намеренно рвёт соединение. Выход 0 - ок, 1 - провал.
 */
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const srv = net.createServer((sock) => { sock.on("error", () => {}); sock.destroy(); });
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const home = fs.mkdtempSync(join(os.tmpdir(), "retensy-mcp-upl-"));
const file = join(home, "pic.jpg");
fs.writeFileSync(file, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
const child = spawn(process.execPath, [join(root, "src", "index.mjs")], {
  env: { RETENSY_MCP_CATALOG: "off", ...process.env, HOME: home, USERPROFILE: home,
    RETENSY_BASE_URL: `http://127.0.0.1:${srv.address().port}`,
    RETENSY_MCP_TOKEN: "zmcp_test_upl", RETENSY_MCP_TELEMETRY: "off", RETENSY_MCP_AUTOUPDATE: "0" },
  stdio: ["pipe", "pipe", "ignore"],
});
const waiting = new Map();
createInterface({ input: child.stdout }).on("line", (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  waiting.get(m?.id)?.(m);
});
const call = (id, name, args) => {
  const reply = new Promise((resolve) => waiting.set(id, resolve));
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }) + "\n");
  return Promise.race([reply, new Promise((r) => setTimeout(() => r(null), 15000))]);
};
const r1 = await call(1, "upload_file", { path: file });
const r2 = await call(2, "site_upload_asset", { siteId: "s1", path: file });
child.kill(); srv.close();
try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* windows lock */ }
const text = (r) => r?.result?.content?.map((c) => c.text).join(" ") ?? "";
const checks = [
  ["upload_file: ошибка сети понятна", r1?.result?.isError === true && text(r1).includes("Нет связи с сервисом при загрузке файла") && text(r1).includes("pic.jpg")],
  ["site_upload_asset: ошибка сети понятна", r2?.result?.isError === true && text(r2).includes("Нет связи с сервисом при загрузке файла")],
];
let bad = 0;
for (const [name, ok] of checks) { console.log(`  ${ok ? "ok" : "FAIL"}  ${name}`); if (!ok) bad++; }
if (bad) { console.log(text(r1), "\n", text(r2)); process.exit(1); }
console.log("upload-network OK");
