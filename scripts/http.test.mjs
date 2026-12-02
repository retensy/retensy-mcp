#!/usr/bin/env node
// Remote HTTP: изоляция токенов/каталогов при параллельных запросах, 401, профили, аннотации.
import http from "node:http";

let failed = 0;
const check = (name, cond) => { console.log(`  ${cond ? "ok" : "FAIL"}  ${name}`); if (!cond) failed++; };

const TOK_A = "zmcp_" + "a1".repeat(30);
const TOK_B = "zmcp_" + "b2".repeat(30);
const TOK_C = "zmcp_" + "c3".repeat(30); // whoami: только read
const TOK_D = "zmcp_" + "d4".repeat(30); // whoami недоступен, scopes в каталоге
const TOK_BAD = "zmcp_" + "dead".repeat(15);
const schema = { type: "object", properties: {}, required: [] };
const CATS = {
  [TOK_A]: [{ name: "only_for_a", description: "tool of A", inputSchema: schema }, { name: "shop_item_list", description: "shop list", inputSchema: schema }],
  [TOK_B]: [{ name: "only_for_b", description: "tool of B", inputSchema: schema }, { name: "order_refund", description: "refund", inputSchema: schema, requiresConfirmation: true }],
};
let whoamiHits = 0;
const backend = http.createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    const tok = (req.headers.authorization || "").replace(/^Bearer /, "");
    const json = (c, o) => { res.writeHead(c, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
    if (tok === TOK_BAD) return json(401, { error: "unauthorized" });
    if (req.url === "/api/agent-tools/whoami") { whoamiHits++; if (tok === TOK_C) return json(200, { scopes: ["read"], legacy: false }); if (tok === TOK_D) return json(404, {}); return json(200, { scopes: ["read", "write:bots", "write:sites", "crm", "broadcast", "billing", "destructive", "reels"], legacy: true }); }
    if (req.url === "/api/agent-tools/catalog") return json(200, { version: 1, tools: CATS[tok] || [], ...(tok === TOK_D ? { scopes: ["read"] } : {}) });
    if (req.url === "/api/bots") return setTimeout(() => json(200, [{ id: "bot-of-" + tok.slice(5, 9) }]), Math.random() * 30);
    json(404, {});
  });
});
await new Promise((r) => backend.listen(0, "127.0.0.1", r));
process.env.BACKEND_URL = `http://127.0.0.1:${backend.address().port}`;
process.env.PUBLIC_BASE_URL = "https://bots.example.test";
const { createServer } = await import("../src/http.mjs");
const origLog = console.log;
const srv = createServer();
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const URL_ = `http://127.0.0.1:${srv.address().port}`;

async function rpc(path, token, method, params, id = 1, extra = {}) {
  const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...extra };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(URL_ + path, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
  const text = await res.text();
  let body = null; try { body = text ? JSON.parse(text) : null; } catch { /* sse */ }
  return { status: res.status, headers: res.headers, body, text };
}

// ---- 401 ----
const noAuth = await rpc("/mcp", null, "tools/list");
check("без токена 401", noAuth.status === 401);
check("WWW-Authenticate с resource_metadata", noAuth.headers.get("www-authenticate") === 'Bearer resource_metadata="https://bots.example.test/.well-known/oauth-protected-resource/mcp"');
check("не zmcp_ токен 401", (await rpc("/mcp", "abc123", "tools/list")).status === 401);
check("отвергнутый бэкендом токен на tools/list даёт 401", (await rpc("/mcp", TOK_BAD, "tools/list")).status === 401);
{ const r = await rpc("/mcp", TOK_BAD, "tools/call", { name: "list_bots", arguments: {} }); check("отвергнутый бэкендом токен на tools/call даёт 401", r.status === 401); }

// ---- протокол ----
for (const v of ["2025-06-18", "2025-03-26", "2024-11-05"]) {
  const r = await rpc("/mcp", TOK_A, "initialize", { protocolVersion: v, capabilities: {}, clientInfo: { name: "t", version: "1" } });
  check(`initialize ${v}`, r.body?.result?.protocolVersion === v && r.body.result.serverInfo.name === "retensy-mcp");
}
check("неизвестная версия отдаёт последнюю", (await rpc("/mcp", TOK_A, "initialize", { protocolVersion: "1999-01-01" })).body.result.protocolVersion === "2025-06-18");
check("ping", (await rpc("/mcp", TOK_A, "ping")).body.result !== undefined);
check("неизвестный метод -32601", (await rpc("/mcp", TOK_A, "foo/bar")).body.error.code === -32601);
const notif = await fetch(URL_ + "/mcp", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOK_A}` }, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
check("notification даёт 202", notif.status === 202);
check("GET даёт 405", (await fetch(URL_ + "/mcp", { headers: { Authorization: `Bearer ${TOK_A}` } })).status === 405);
check("healthz", (await fetch(URL_ + "/healthz")).status === 200);
check("неизвестный путь 404", (await fetch(URL_ + "/nope")).status === 404);
check("чужой Origin 403", (await fetch(URL_ + "/mcp", { method: "POST", headers: { Origin: "https://evil.example", "Content-Type": "application/json", Authorization: `Bearer ${TOK_A}` }, body: "{}" })).status === 403);
const okOrigin = await fetch(URL_ + "/mcp", { method: "OPTIONS", headers: { Origin: "https://claude.ai" } });
check("CORS только для разрешённого Origin", okOrigin.headers.get("access-control-allow-origin") === "https://claude.ai");
check("нет CORS wildcard", (await fetch(URL_ + "/mcp", { method: "OPTIONS" })).headers.get("access-control-allow-origin") === null);
const big = await fetch(URL_ + "/mcp", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOK_A}` }, body: "x".repeat(2 * 1024 * 1024) }).then((r) => r.status).catch(() => 413);
check("большое тело отклонено", big === 413);
check("не-JSON Content-Type 415", (await fetch(URL_ + "/mcp", { method: "POST", headers: { "Content-Type": "text/plain", Authorization: `Bearer ${TOK_A}` }, body: "{}" })).status === 415);
const sse = await rpc("/mcp", TOK_A, "ping", undefined, 1, { Accept: "text/event-stream" });
check("SSE-ответ, если клиент принимает только event-stream", sse.headers.get("content-type") === "text/event-stream" && /^event: message\ndata: /.test(sse.text));

// ---- изоляция при параллельных запросах ----
const jobs = [];
for (let i = 0; i < 60; i++) {
  const tok = i % 2 ? TOK_A : TOK_B;
  jobs.push((async () => {
    const [call, list] = await Promise.all([
      rpc("/mcp/all", tok, "tools/call", { name: "list_bots", arguments: {} }, i),
      rpc("/mcp/all", tok, "tools/list", undefined, i + 1000),
    ]);
    const bots = call.body?.result?.content?.[0]?.text || "";
    const names = new Set((list.body?.result?.tools || []).map((t) => t.name));
    const mine = tok === TOK_A ? "only_for_a" : "only_for_b";
    const other = tok === TOK_A ? "only_for_b" : "only_for_a";
    return bots.includes("bot-of-" + tok.slice(5, 9)) && !bots.includes("bot-of-" + (tok === TOK_A ? TOK_B : TOK_A).slice(5, 9)) && names.has(mine) && !names.has(other);
  })());
}
const results = await Promise.all(jobs);
check(`60 параллельных запросов двух токенов без утечки (${results.filter(Boolean).length}/60)`, results.every(Boolean));

// ---- профили ----
const count = async (p) => (await rpc(p, TOK_A, "tools/list")).body.result.tools;
const [core, sites, shop, agents, all] = await Promise.all(["/mcp", "/mcp/sites", "/mcp/shop", "/mcp/agents", "/mcp/all"].map(count));
origLog(`  profile sizes: core=${core.length} sites=${sites.length} shop=${shop.length} agents=${agents.length} all=${all.length}`);
check("core 20..40 инструментов", core.length >= 20 && core.length <= 40);
check("all больше любого профиля", [core, sites, shop, agents].every((p) => all.length > p.length));
check("sites/shop/agents непустые", sites.length > 5 && shop.length >= 1 && agents.length > 5);
check("в shop виден серверный shop_item_list токена A", shop.some((t) => t.name === "shop_item_list") && !core.some((t) => t.name === "shop_item_list"));
check("setup и set_token скрыты", !all.some((t) => t.name === "setup" || t.name === "set_token"));
const hidden = await rpc("/mcp", TOK_A, "tools/call", { name: "set_token", arguments: { token: "zmcp_x" } });
check("вызов set_token отклонён", !!hidden.body.error);
const outOfProfile = await rpc("/mcp", TOK_A, "tools/call", { name: "site_list", arguments: {} });
check("инструмент вне профиля не вызывается", !!outOfProfile.body.error);

// ---- права токена: whoami ----
const toolsC = (await rpc("/mcp/all", TOK_C, "tools/list")).body.result.tools;
check("whoami read-only: только читающие инструменты", toolsC.length > 20 && toolsC.every((t) => t.annotations.readOnlyHint) && !toolsC.some((t) => t.name === "create_graph"));
const toolsD = (await rpc("/mcp/all", TOK_D, "tools/list")).body.result.tools;
check("fallback на scopes из каталога при недоступном whoami", toolsD.length > 20 && toolsD.every((t) => t.annotations.readOnlyHint));
const mixed = await Promise.all(Array.from({ length: 30 }, (_, i) => rpc("/mcp/all", i % 2 ? TOK_C : TOK_A, "tools/list", undefined, i)));
check("параллельно read-only и полный токен не смешиваются", mixed.every((r, i) => (i % 2 ? r.body.result.tools.length === toolsC.length : r.body.result.tools.length > toolsC.length)));
const hitsBefore = whoamiHits;
await rpc("/mcp/all", TOK_C, "tools/list"); await rpc("/mcp/all", TOK_C, "tools/list");
check("whoami кэшируется на токен", whoamiHits === hitsBefore);
check("account_* и retensyAccount недоступны", !all.some((t) => t.name.startsWith("account_")) && !!(await rpc("/mcp", TOK_A, "tools/call", { name: "account_list", arguments: {} })).body.error);

// ---- аннотации ----
const allB = (await rpc("/mcp/all", TOK_B, "tools/list")).body.result.tools;
check("аннотации у всех инструментов", [...all, ...allB].every((t) => typeof t.annotations?.readOnlyHint === "boolean" && typeof t.annotations?.destructiveHint === "boolean" && t.annotations.title && t.title));
const by = (n) => all.find((t) => t.name === n)?.annotations;
check("list_bots readOnly", by("list_bots")?.readOnlyHint === true && by("list_bots")?.destructiveHint === false);
check("delete_graph destructive", by("delete_graph")?.destructiveHint === true && by("delete_graph")?.readOnlyHint === false);
check("broadcast_send destructive", by("broadcast_send")?.destructiveHint === true);
check("create_graph не readOnly и не destructive", by("create_graph")?.readOnlyHint === false && by("create_graph")?.destructiveHint === false);
check("requiresConfirmation сервера даёт destructive", allB.find((t) => t.name === "order_refund")?.annotations.destructiveHint === true);
const readOnlyCount = all.filter((t) => t.annotations.readOnlyHint).length;
origLog(`  readOnly tools in /mcp/all(A): ${readOnlyCount}/${all.length}`);
check("доля read-only разумна", readOnlyCount > 30);

// ---- локальные файлы закрыты ----
const fileCall = await rpc("/mcp/all", TOK_A, "tools/call", { name: "upload_file", arguments: { path: "C:/Windows/win.ini" } });
check("локальный путь недоступен", fileCall.body.result?.isError === true && /локальн/i.test(fileCall.body.result.content[0].text));
const ssrf = await rpc("/mcp/all", TOK_A, "tools/call", { name: "upload_file", arguments: { url: "https://127.0.0.1/x" } });
check("SSRF на loopback закрыт", ssrf.body.result?.isError === true);

srv.close(); backend.close();
console.log(failed ? `\nHTTP FAIL: ${failed}` : "\nhttp tests OK");
process.exit(failed ? 1 : 0);
