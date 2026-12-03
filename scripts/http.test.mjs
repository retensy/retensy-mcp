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
    const known = [TOK_A, TOK_B, TOK_C, TOK_D].includes(tok) || tok.startsWith("zmcp_e5") || tok.startsWith("zmcp_f5");
    if (tok === TOK_BAD || !known) { if (req.url === "/api/agent-tools/whoami") whoamiHits++; return json(401, { error: "unauthorized" }); }
    if (req.url === "/api/agent-tools/whoami") { whoamiHits++; if (tok === TOK_C) return json(200, { scopes: ["read"], legacy: false }); if (tok === TOK_D) return json(404, {}); return json(200, { scopes: ["read", "write:bots", "write:sites", "crm", "broadcast", "billing", "destructive", "reels"], legacy: true }); }
    if (req.url === "/api/agent-tools/catalog") return json(200, { version: 1, tools: CATS[tok] || [], ...(tok === TOK_D ? { scopes: ["read"] } : {}) });
    if (req.url === "/api/bots") return setTimeout(() => json(200, [{ id: "bot-of-" + tok.slice(5, 9) }]), Math.random() * 30);
    json(404, {});
  });
});
await new Promise((r) => backend.listen(0, "127.0.0.1", r));
process.env.BACKEND_URL = `http://127.0.0.1:${backend.address().port}`;
process.env.PUBLIC_BASE_URL = "https://bots.example.test";
process.env.MCP_RATE_PER_MIN = "200";
process.env.MCP_IP_RATE_PER_MIN = "400";
const { createServer, _debug, MAX_BATCH } = await import("../src/http.mjs");
const idx = await import("../src/index.mjs");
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
// ---- мета-инструменты /mcp/all ----
check("search_tools и describe_tool только в /mcp/all", all.some((t) => t.name === "search_tools") && all.some((t) => t.name === "describe_tool") && ![core, sites, shop, agents].some((p) => p.some((t) => t.name === "search_tools")));
const st = await rpc("/mcp/all", TOK_A, "tools/call", { name: "search_tools", arguments: { query: "shop list" } });
check("search_tools находит shop_item_list", JSON.parse(st.body.result.content[0].text).tools.some((t) => t.name === "shop_item_list"));
const dt = await rpc("/mcp/all", TOK_A, "tools/call", { name: "describe_tool", arguments: { name: "shop_item_list" } });
check("describe_tool отдаёт схему", !!JSON.parse(dt.body.result.content[0].text).inputSchema);
check("describe_tool неизвестного имени - ошибка", (await rpc("/mcp/all", TOK_A, "tools/call", { name: "describe_tool", arguments: { name: "nope_x" } })).body.result.isError === true);
check("search_tools вне /mcp/all недоступен", !!(await rpc("/mcp", TOK_A, "tools/call", { name: "search_tools", arguments: { query: "x" } })).body.error);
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

// ---- M3: адреса ----
const priv = ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "198.18.0.1", "192.0.0.1", "224.0.0.1", "0.0.0.0", "255.255.255.255",
  "::1", "::", "fe80::1", "fc00::1", "fd12::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:a00:1", "64:ff9b::7f00:1", "2002:7f00:1::", "2001:db8::1", "2001::1"];
const pub = ["8.8.8.8", "1.1.1.1", "93.184.216.34", "2606:4700:4700::1111", "2a00:1450:4001::1"];
check("закрыты все приватные/служебные адреса v4 и v6", priv.every((a) => idx.isPrivateAddress(a)));
check("публичные адреса открыты", pub.every((a) => !idx.isPrivateAddress(a)));
check("мусор вместо адреса считается закрытым", idx.isPrivateAddress("not-an-ip"));
const hostCall = (url) => rpc("/mcp/all", TOK_A, "tools/call", { name: "upload_file", arguments: { url } });
check("localhost по имени закрыт (проверка в lookup)", (await hostCall("https://localhost/x")).body.result?.isError === true);
check("mapped v6 литерал закрыт", (await hostCall("https://[::ffff:7f00:1]/x")).body.result?.isError === true);

// ---- M4: потолок размера и редиректы (через http-транспорт на loopback, только в тесте) ----
const dl = http.createServer((req, res) => {
  if (req.url === "/small") { res.writeHead(200, { "Content-Type": "text/plain" }); return res.end("hello"); }
  if (req.url === "/declared") { res.writeHead(200, { "Content-Length": String(idx.MAX_DOWNLOAD_BYTES + 1) }); return res.end("x"); }
  if (req.url === "/redirect") { res.writeHead(302, { Location: "http://127.0.0.1/" }); return res.end(); }
  if (req.url === "/stream") { // без content-length, чанками сверх лимита
    res.writeHead(200);
    const chunk = Buffer.alloc(1024 * 1024, 1);
    let sent = 0;
    const tick = () => { while (sent <= idx.MAX_DOWNLOAD_BYTES + 3 * 1024 * 1024) { sent += chunk.length; if (!res.write(chunk)) return res.once("drain", tick); } res.end(); };
    return tick();
  }
  res.writeHead(404); res.end();
});
await new Promise((r) => dl.listen(0, "127.0.0.1", r));
const dlUrl = (p) => new URL(`http://127.0.0.1:${dl.address().port}${p}`);
const opts = { transport: http, allowPrivate: true };
const small = await idx.downloadPinned(dlUrl("/small"), opts);
check("маленький файл скачивается", small.ok && Buffer.from(await small.arrayBuffer()).toString() === "hello");
check("заявленный размер больше лимита отклоняется", await idx.downloadPinned(dlUrl("/declared"), opts).then(() => false, () => true));
check("поток сверх лимита обрывается", await idx.downloadPinned(dlUrl("/stream"), opts).then((r) => r.arrayBuffer()).then(() => false, (e) => /больше/.test(e.message)));
check("редирект отклонён", await idx.downloadPinned(dlUrl("/redirect"), opts).then(() => false, () => true));
check("по умолчанию loopback закрыт даже без https-проверки", await idx.downloadPinned(dlUrl("/small"), { transport: http }).then(() => false, (e) => /недоступен/.test(e.message)));
dl.close();

// ---- M5: лимиты и записи только для подтверждённых токенов ----
const IP1 = { "X-Real-IP": "9.9.9.1" };
const before = _debug();
const hits0 = whoamiHits;
const codes = [];
for (let i = 0; i < 25; i++) codes.push((await rpc("/mcp", "zmcp_" + (i + 1).toString(16).padStart(60, "0"), "tools/list", undefined, 1, IP1)).status);
const after = _debug();
check("неизвестные токены: 401, затем 429 по IP после 20 неудач", codes.slice(0, 20).every((c) => c === 401) && codes.slice(20).every((c) => c === 429));
check("неизвестные токены не создают записей каталога и счётчиков", after.catalogs === before.catalogs && after.rates === before.rates);
check("бэкенд не получает запросов после блокировки (не больше 20 whoami)", whoamiHits - hits0 <= 20);
const IP2 = { "X-Real-IP": "9.9.9.2" };
const h1 = whoamiHits;
for (let i = 0; i < 6; i++) await rpc("/mcp", TOK_BAD, "ping", undefined, 1, IP2);
check("негативный кэш: повторный плохой токен не ходит в бэкенд", whoamiHits - h1 === 0 || whoamiHits - h1 === 1);
const TOK_E = "zmcp_" + "e5".repeat(30);
const IP3 = { "X-Real-IP": "9.9.9.3" };
const batch = (n) => fetch(URL_ + "/mcp", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOK_E}`, ...IP3 }, body: JSON.stringify(Array.from({ length: n }, (_, i) => ({ jsonrpc: "2.0", id: i + 1, method: "ping" }))) });
check(`пакет больше ${MAX_BATCH} отклонён`, (await batch(MAX_BATCH + 1)).status === 400);
check(`пакет из ${MAX_BATCH} проходит`, (await batch(MAX_BATCH)).status === 200);
let limited = 0;
for (let i = 0; i < 14; i++) if ((await batch(MAX_BATCH)).status === 429) limited++;
check("каждый запрос пакета считается в лимит токена", limited > 0);
const ipCodes = [];
for (let c = 0; c < 9; c++) ipCodes.push(...await Promise.all(Array.from({ length: 50 }, (_, i) => rpc("/mcp", "zmcp_f5" + (c * 50 + i).toString(16).padStart(58, "0"), "ping", undefined, 1, { "X-Real-IP": "9.9.9.4" }).then((r) => r.status))));
check("лимит по IP срабатывает (429) раньше любых токенов", ipCodes.filter((c) => c === 429).length >= 40);

srv.close(); backend.close();
console.log(failed ? `\nHTTP FAIL: ${failed}` : "\nhttp tests OK");
process.exit(failed ? 1 : 0);
