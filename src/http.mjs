#!/usr/bin/env node
// Remote MCP (Streamable HTTP, stateless) для ChatGPT / Claude.ai / Cursor.
// Один процесс обслуживает многих пользователей: токен и каталог живут только в контексте запроса.
//
// ENV: PORT (8787), BACKEND_URL (http://backend:8080), PUBLIC_BASE_URL (https://bots.retensy.com),
//      MCP_ALLOWED_ORIGINS (через запятую, дополняет список по умолчанию), MCP_MAX_BODY (байт, 1048576),
//      MCP_RATE_PER_MIN (на токен, 300), MCP_CALL_TIMEOUT_MS (200000).

import http from "node:http";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";

// ДО импорта ядра: remote-режим, без env/файлов/телеметрии/самообновления.
globalThis.__RETENSY_MCP_REMOTE__ = true;
const BACKEND_URL = (process.env.BACKEND_URL || "http://backend:8080").replace(/\/+$/, "");
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || "https://bots.retensy.com").replace(/\/+$/, "");
process.env.RETENSY_BASE_URL = BACKEND_URL;
process.env.RETENSY_PUBLIC_BASE_URL = PUBLIC_BASE_URL;
process.env.RETENSY_MCP_TELEMETRY = "off";
process.env.RETENSY_MCP_AUTOUPDATE = "0";
delete process.env.RETENSY_MCP_TOKEN;
delete process.env.RETENSY_COOKIE;
delete process.env.RETENSY_SESSION_COOKIE;

const core = await import("./index.mjs");
const { createCatalog, mergeTools, CATALOG_TTL_MS } = await import("./catalog.mjs");
const policy = await import("./policy.mjs");

export const SUPPORTED_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const TOKEN_RX = /^zmcp_[0-9a-f]{16,128}$/i;
const MAX_BODY = Number(process.env.MCP_MAX_BODY) || 1024 * 1024;
const RATE = Number(process.env.MCP_RATE_PER_MIN) || 300;
const CALL_TIMEOUT = Number(process.env.MCP_CALL_TIMEOUT_MS) || 200000;
const ORIGINS = new Set([
  "https://claude.ai", "https://claude.com", "https://chatgpt.com", "https://chat.openai.com", PUBLIC_BASE_URL,
  ...String(process.env.MCP_ALLOWED_ORIGINS || "").split(",").map((x) => x.trim()).filter(Boolean),
]);
const LOCAL_ORIGIN_RX = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

const INSTRUCTIONS = "Retensy: конструктор ботов (Telegram, MAX, Instagram), рассылок, сайтов и магазинов. " +
  "Сначала list_bots, чтобы узнать id. Опасные действия сервер просит подтвердить: опиши пользователю, что изменится, и повтори с confirmToken.";

const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");

// ---- Состояние по токену (только в памяти, ключ = хэш токена; записи только для токенов, подтверждённых бэкендом) ----
const catalogs = new Map(); // hash -> { catalog, last, who:{at,scopes} }; порядок Map = LRU
const rates = new Map();    // hash -> { n, reset }
const badTokens = new Map(); // hash -> until (негативный кэш 401)
const ipRates = new Map();  // ip -> { n, reset }
const ipFails = new Map();  // ip -> { n, reset }
const MAX_ENTRIES = 500;
const MAX_SMALL = 5000;
const IDLE_MS = 15 * 60 * 1000;
const BAD_TTL = 60 * 1000;
const WHOAMI_TTL = 10 * 1000; // отзыв токена срабатывает не позже чем через 10 с
const IP_RATE = Number(process.env.MCP_IP_RATE_PER_MIN) || 600;
const IP_FAIL_RATE = Number(process.env.MCP_IP_FAIL_PER_MIN) || 20;
export const MAX_BATCH = 20;

function capMap(map, max) { while (map.size >= max) map.delete(map.keys().next().value); }

function entryFor(token) {
  const key = sha(token);
  let e = catalogs.get(key);
  if (e) { catalogs.delete(key); } else {
    capMap(catalogs, MAX_ENTRIES);
    const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
    e = { catalog: createCatalog({ base: core.BASE, headers: () => headers, configDir: "", persist: false, trustedBase: true }), last: 0, who: null };
  }
  e.last = Date.now();
  catalogs.set(key, e); // в конец = самый свежий
  return e;
}
const catalogFor = (token) => entryFor(token).catalog;

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of catalogs) if (now - v.last > IDLE_MS) catalogs.delete(k);
  for (const m of [rates, ipRates, ipFails]) for (const [k, v] of m) if (now > v.reset) m.delete(k);
  for (const [k, until] of badTokens) if (now > until) badTokens.delete(k);
}, 60000).unref();

function bump(map, key, cost, max) {
  const now = Date.now();
  let r = map.get(key);
  if (!r || now > r.reset) { capMap(map, MAX_SMALL); r = { n: 0, reset: now + 60000 }; map.set(key, r); }
  r.n += cost;
  return r.n > max;
}
/** Лимит по токену; cost = число вызовов в пакете. Вызывать только после подтверждения токена. */
function rateLimited(token, cost = 1) { return bump(rates, sha(token), cost, RATE); }

/** IP клиента: X-Real-IP ставит nginx (прокси доверенный); без прокси - адрес сокета. */
function clientIp(req) {
  const real = String(req.headers["x-real-ip"] || "").trim();
  return real && real.length <= 64 ? real : req.socket.remoteAddress || "?";
}

class AuthError extends Error {}
const is401 = (e) => e?.status === 401 || /\(HTTP 401\)/.test(String(e?.message || ""));

async function ensureCatalog(cat) {
  if (cat.fetchedAt() === 0 || cat.stale()) await cat.refresh();
  if (cat.status() === 401) throw new AuthError("token rejected");
}

/**
 * Подтверждение токена бэкендом: GET /api/agent-tools/whoami (кэш 10 с). 401 попадает в негативный кэш и не создаёт записей;
 * запись по токену появляется только после ответа 200 (или 404 у старого бэкенда без whoami).
 */
async function authenticate(token) {
  const key = sha(token);
  const until = badTokens.get(key);
  if (until && Date.now() < until) throw new AuthError("token rejected");
  const known = catalogs.get(key);
  if (known?.who && Date.now() - known.who.at < WHOAMI_TTL) { entryFor(token); return; }
  let res;
  try {
    res = await fetch(`${core.BASE}/api/agent-tools/whoami`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) });
  } catch { throw new BackendError(); }
  if (res.status === 401) { capMap(badTokens, MAX_SMALL); badTokens.set(key, Date.now() + BAD_TTL); throw new AuthError("token rejected"); }
  let scopes = null;
  if (res.ok) {
    try { const data = await res.json(); if (Array.isArray(data?.scopes)) scopes = data.scopes.filter((x) => typeof x === "string"); } catch { /* без прав */ }
  } else if (res.status !== 404) throw new BackendError();
  badTokens.delete(key);
  entryFor(token).who = { at: Date.now(), scopes };
}
class BackendError extends Error {}

/** Права токена: из whoami (authenticate), запасной путь - scopes из каталога. */
async function scopesFor(token, cat) {
  const e = catalogs.get(sha(token));
  return e?.who?.scopes || cat.scopes();
}

async function visibleTools(token, profile) {
  const cat = catalogFor(token);
  await ensureCatalog(cat);
  const merged = mergeTools(core.TOOLS, cat.tools())
    .filter((t) => !policy.REMOTE_BLOCKED.has(t.name) && policy.inProfile(profile, t.name))
    .map(core.withShopArg)
    .map(policy.annotate);
  const visible = policy.filterByScopes(merged, await scopesFor(token, cat));
  return profile === "all" ? [...META_TOOLS.map(policy.annotate), ...visible] : visible;
}

// ---- Мета-инструменты профиля /mcp/all: поиск и описание среди сотен инструментов ----
const META_TOOLS = [
  {
    name: "search_tools", title: "Search tools",
    description: "Поиск инструментов по слову или фразе (имя и описание). Вернёт имя, короткое описание и тип (чтение/запись). Полную схему аргументов смотри через describe_tool.",
    inputSchema: { type: "object", properties: { query: { type: "string", description: "Слово или фраза, например: рассылка, shop_item, refund" }, limit: { type: "number", description: "Максимум результатов (по умолчанию 20, до 50)" } }, required: ["query"] },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "describe_tool", title: "Describe tool",
    description: "Полное описание инструмента по точному имени: описание, схема аргументов, аннотации.",
    inputSchema: { type: "object", properties: { name: { type: "string", description: "Точное имя инструмента" } }, required: ["name"] },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];
const META_NAMES = new Set(META_TOOLS.map((t) => t.name));
const textResult = (obj) => ({ content: [{ type: "text", text: JSON.stringify(obj, null, 2) }] });

function searchTools(tools, query, limit) {
  const words = String(query || "").toLowerCase().split(/[\s,;]+/).filter(Boolean);
  if (!words.length) return { isError: true, content: [{ type: "text", text: "query обязателен" }] };
  const max = Math.min(Math.max(Number(limit) || 20, 1), 50);
  const scored = [];
  for (const t of tools) {
    if (META_NAMES.has(t.name)) continue;
    const name = t.name.toLowerCase(); const hay = `${name} ${String(t.description || "").toLowerCase()}`;
    if (!words.every((w) => hay.includes(w))) continue;
    scored.push({ t, score: words.reduce((n, w) => n + (name === w ? 4 : name.includes(w) ? 2 : 1), 0) });
  }
  scored.sort((a, b) => b.score - a.score || a.t.name.localeCompare(b.t.name));
  return textResult({
    total: scored.length,
    tools: scored.slice(0, max).map(({ t }) => ({ name: t.name, description: String(t.description || "").slice(0, 160), readOnly: t.annotations?.readOnlyHint === true })),
  });
}

function describeTool(tools, name) {
  const t = tools.find((x) => x.name === name);
  if (!t) return { isError: true, content: [{ type: "text", text: `Неизвестный инструмент: ${name}. Найди имя через search_tools.` }] };
  return textResult({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations });
}

function rpcError(id, code, message) { return { jsonrpc: "2.0", id: id ?? null, error: { code, message } }; }

async function callTool(token, profile, params) {
  const name = params?.name;
  if (typeof name !== "string" || !name) return { error: [-32602, "name обязателен"] };
  if (profile === "all" && META_NAMES.has(name)) {
    const a = params.arguments && typeof params.arguments === "object" ? params.arguments : {};
    const tools = await visibleTools(token, profile);
    return { result: name === "search_tools" ? searchTools(tools, a.query, a.limit) : describeTool(tools, String(a.name || "")) };
  }
  if (policy.REMOTE_BLOCKED.has(name) || !policy.inProfile(profile, name)) return { error: [-32602, `Неизвестный инструмент: ${name}`] };
  const cat = catalogFor(token);
  const isLocal = core.LOCAL_TOOL_NAMES.has(name);
  if (!isLocal) await ensureCatalog(cat);
  if (!isLocal && !cat.has(name)) return { error: [-32602, `Неизвестный инструмент: ${name}`] };
  // retensyAccount (несколько аккаунтов из локального файла) в remote не существует: один токен на запрос.
  const { [core.ACCOUNT_ARG]: _account, ...rawArgs } = params.arguments && typeof params.arguments === "object" ? params.arguments : {};
  let shopArg;
  try { shopArg = core.takeShopArg(name, rawArgs); } catch (e) { return { result: core.errResult(e) }; }
  const p = { name, arguments: !isLocal && shopArg.shop ? { ...shopArg.args, shopId: shopArg.shop } : shopArg.args };
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(core.errResult(new Error("Таймаут вызова: операция выполняется слишком долго."))), CALL_TIMEOUT); });
  const exec = () => (isLocal ? core.handleCall(p) : core.callCatalog(p));
  const run = core.reqCtx.run({ token }, async () => {
    try { return isLocal && shopArg.shop ? await core.callAuth.run({ shop: shopArg.shop }, exec) : await exec(); }
    catch (e) {
      if (is401(e)) throw new AuthError("token rejected");
      return core.errResult(e);
    }
  });
  try { return { result: await Promise.race([run, timeout]) }; } finally { clearTimeout(timer); }
}

async function handleMessage(msg, token, profile) {
  const { id, method, params } = msg;
  switch (method) {
    case "initialize": {
      const asked = params?.protocolVersion;
      const protocolVersion = SUPPORTED_VERSIONS.includes(asked) ? asked : SUPPORTED_VERSIONS[0];
      return { jsonrpc: "2.0", id, result: { protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: { name: "retensy-mcp", version: core.VERSION }, instructions: INSTRUCTIONS } };
    }
    case "ping": return { jsonrpc: "2.0", id, result: {} };
    case "tools/list": return { jsonrpc: "2.0", id, result: { tools: await visibleTools(token, profile) } };
    case "tools/call": {
      const r = await callTool(token, profile, params);
      return r.error ? rpcError(id, r.error[0], r.error[1]) : { jsonrpc: "2.0", id, result: r.result };
    }
    default: return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error("too large"), { code: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export function createServer() {
  return http.createServer(async (req, res) => {
    const started = Date.now();
    let rpcTag = "";
    const send = (status, body, extra = {}) => {
      const payload = body == null ? "" : typeof body === "string" ? body : JSON.stringify(body);
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...extra });
      res.end(payload);
    };
    res.on("finish", () => {
      // Без токенов и аргументов: только путь, метод, статус, имя инструмента.
      console.log(JSON.stringify({ t: new Date().toISOString(), m: req.method, p: (req.url || "").split("?")[0], s: res.statusCode, ms: Date.now() - started, rpc: rpcTag || undefined }));
    });
    try {
      const pathname = new URL(req.url || "/", "http://x").pathname.replace(/\/+$/, "") || "/";
      if (pathname === "/healthz") return send(req.method === "GET" || req.method === "HEAD" ? 200 : 405, { ok: true, version: core.VERSION });
      const profile = policy.profileForPath(pathname);
      if (!profile) return send(404, { error: "not_found" });

      const origin = req.headers.origin;
      const cors = {};
      if (origin) {
        if (!ORIGINS.has(origin) && !LOCAL_ORIGIN_RX.test(origin)) return send(403, { error: "origin_not_allowed" });
        cors["Access-Control-Allow-Origin"] = origin;
        cors.Vary = "Origin";
      }
      if (req.method === "OPTIONS") {
        return send(204, null, { ...cors, "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "authorization, content-type, accept, mcp-protocol-version, mcp-session-id", "Access-Control-Max-Age": "600" });
      }
      if (req.method !== "POST") return send(405, { error: "method_not_allowed" }, { ...cors, Allow: "POST, OPTIONS" });

      const unauthorized = () => send(401, { error: "unauthorized", message: "Нужен заголовок Authorization: Bearer zmcp_..." }, {
        ...cors, "WWW-Authenticate": `Bearer resource_metadata="${PUBLIC_BASE_URL}/.well-known/oauth-protected-resource${pathname}"`,
      });
      // Сначала лимит по IP (до проверки токена и обращений к бэкенду), отдельно строже - по неудачным входам.
      const ip = clientIp(req);
      if (bump(ipRates, ip, 1, IP_RATE)) return send(429, { error: "rate_limited" }, { ...cors, "Retry-After": "30" });
      const failed = ipFails.get(ip);
      if (failed && Date.now() < failed.reset && failed.n >= IP_FAIL_RATE) return send(429, { error: "rate_limited" }, { ...cors, "Retry-After": "60" });
      const failAuth = () => (bump(ipFails, ip, 1, IP_FAIL_RATE) ? send(429, { error: "rate_limited" }, { ...cors, "Retry-After": "60" }) : unauthorized());
      const m = /^Bearer (\S+)$/i.exec(String(req.headers.authorization || ""));
      if (!m || !TOKEN_RX.test(m[1])) return failAuth();
      const token = m[1];
      try { await authenticate(token); }
      catch (e) {
        if (e instanceof AuthError) return failAuth();
        return send(502, rpcError(null, -32603, "Backend unavailable"), cors);
      }
      if (rateLimited(token)) return send(429, { error: "rate_limited" }, { ...cors, "Retry-After": "30" });

      const ver = req.headers["mcp-protocol-version"];
      if (ver && !SUPPORTED_VERSIONS.includes(String(ver))) return send(400, rpcError(null, -32600, `Unsupported MCP-Protocol-Version: ${ver}`), cors);
      if (!/^application\/json\b/i.test(String(req.headers["content-type"] || ""))) return send(415, rpcError(null, -32600, "Content-Type должен быть application/json"), cors);

      let raw;
      try { raw = await readBody(req); } catch (e) { return send(e.code === 413 ? 413 : 400, rpcError(null, -32600, "Тело запроса слишком большое или оборвано"), cors); }
      let parsed;
      try { parsed = JSON.parse(raw); } catch { return send(400, rpcError(null, -32700, "Parse error"), cors); }

      const batch = Array.isArray(parsed);
      const msgs = batch ? parsed : [parsed];
      if (msgs.length > MAX_BATCH) return send(400, rpcError(null, -32600, `Слишком большой пакет (максимум ${MAX_BATCH})`), cors);
      if (msgs.length > 1 && rateLimited(token, msgs.length - 1)) return send(429, { error: "rate_limited" }, { ...cors, "Retry-After": "30" });
      if (!msgs.length || msgs.some((x) => !x || typeof x !== "object" || x.jsonrpc !== "2.0")) return send(400, rpcError(null, -32600, "Invalid Request"), cors);
      rpcTag = msgs.map((x) => x.method === "tools/call" ? `call:${String(x.params?.name || "?").slice(0, 64)}` : String(x.method || "response")).join(",").slice(0, 200);

      const out = [];
      for (const msg of msgs) {
        const isRequest = typeof msg.method === "string" && msg.id !== undefined && msg.id !== null;
        if (!isRequest) continue; // notification или response клиента: ответа нет
        try { out.push(await handleMessage(msg, token, profile)); }
        catch (e) {
          if (e instanceof AuthError) return unauthorized();
          out.push(rpcError(msg.id, -32603, "Internal error"));
        }
      }
      if (!out.length) return send(202, null, cors);
      const body = batch ? out : out[0];
      const accept = String(req.headers.accept || "");
      if (/text\/event-stream/.test(accept) && !/application\/json|\*\/\*/.test(accept)) {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", ...cors });
        return res.end(`event: message\ndata: ${JSON.stringify(body)}\n\n`);
      }
      return send(200, body, cors);
    } catch {
      if (!res.headersSent) send(500, rpcError(null, -32603, "Internal error"));
      else res.end();
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT) || 8787;
  createServer().listen(port, process.env.HOST || "0.0.0.0", () => {
    console.log(JSON.stringify({ msg: "retensy-mcp http", version: core.VERSION, port, backend: BACKEND_URL }));
  });
}

/** Только для тестов: размеры внутренних таблиц (записи создаются лишь для подтверждённых бэкендом токенов). */
export const _debug = () => ({ catalogs: catalogs.size, rates: rates.size, badTokens: badTokens.size });
