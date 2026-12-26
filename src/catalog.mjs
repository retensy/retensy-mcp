// Единый каталог действий сервиса (GET /api/agent-tools/catalog) — тот же список, что у «Чата с ИИ» в кабинете.
// Инструменты каталога регистрируются динамически и вызываются через POST /api/agent-tools/invoke: новые действия
// появляются в MCP без релиза npm. Захардкоженные инструменты остаются для обратной совместимости; при совпадении
// имени остаётся локальная версия: каталог только ДОБАВЛЯЕТ новые имена (SEC-24), вызовы локальных
// инструментов идут через локальный handleCall.
//
// Кэш: в памяти + файл ~/.retensy-bot-graph/catalog-<хэш базы>.json (чтобы tools/list сразу после старта уже
// знал каталог), обновление по TTL. Изменился набор — сервер шлёт notifications/tools/list_changed.
// Выключить: RETENSY_MCP_CATALOG=off.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const CATALOG_TTL_MS = 10 * 60 * 1000;
const FETCH_TIMEOUT_MS = 6000;
/** Служебные инструменты MCP: каталог их никогда не перекрывает. */
const RESERVED = new Set(["setup", "set_token", "account_add", "account_list", "account_remove"]);
export const MAX_DESCRIPTION_BYTES = 4 * 1024; // кириллица - 2 байта на букву: при 2 КБ выпадал billing_upgrade_quote
export const MAX_SCHEMA_BYTES = 8 * 1024;
export const MAX_CATALOG_TOOLS = 2000;
const NAME_RX = /^[a-z][a-z0-9_]{2,63}$/;

/** Валидная запись каталога: имя, описание, схема-объект. Остальное отбрасывается, а не ломает tools/list. */
export function validCatalogTool(t) {
  return !!t && typeof t === "object" && typeof t.name === "string" && NAME_RX.test(t.name) && !RESERVED.has(t.name)
    && typeof t.description === "string" && t.description.trim().length > 0
    && Buffer.byteLength(t.description, "utf8") <= MAX_DESCRIPTION_BYTES
    && t.inputSchema && typeof t.inputSchema === "object" && t.inputSchema.type === "object"
    && Buffer.byteLength(JSON.stringify(t.inputSchema), "utf8") <= MAX_SCHEMA_BYTES;
}

const warned = new Set();
function warnOnce(key, msg) {
  if (warned.has(key)) return;
  warned.add(key);
  console.error(`[retensy-mcp] ${msg}`);
}

/** Валидные записи каталога, не больше MAX_CATALOG_TOOLS. */
function sanitize(list) {
  const valid = (Array.isArray(list) ? list : []).filter(validCatalogTool);
  if (valid.length > MAX_CATALOG_TOOLS) warnOnce("max-tools", `каталог: ${valid.length} инструментов, берутся первые ${MAX_CATALOG_TOOLS}`);
  return valid.slice(0, MAX_CATALOG_TOOLS);
}

/**
 * Список tools/list: захардкоженные инструменты, кроме перекрытых каталогом, + инструменты каталога.
 * Порядок стабильный: сначала захардкоженные (как было), затем новые из каталога.
 */
export function mergeTools(staticTools, catalogTools) {
  const known = new Set(staticTools.map((t) => t.name));
  const out = [...staticTools];
  for (const c of sanitize(catalogTools)) {
    if (known.has(c.name)) {
      warnOnce(`skip:${c.name}`, `каталог: инструмент ${c.name} уже есть локально, версия сервера пропущена`);
      continue;
    }
    known.add(c.name);
    const t = { name: c.name, description: c.description, inputSchema: c.inputSchema };
    if (c.requiresConfirmation === true || c.irreversible === true) t.annotations = { destructiveHint: true };
    out.push(t);
  }
  return out;
}

function isSafeBase(base) {
  try {
    const u = new URL(base);
    if (u.protocol === "https:") return true;
    return u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  } catch { return false; }
}

export function createCatalog({ base, headers, configDir, enabled = true, persist = true, trustedBase = false, now = () => Date.now(), fetchImpl = fetch }) {
  // trustedBase: адрес бэкенда задан оператором (remote-режим, внутренняя сеть docker), а не пользователем.
  if (enabled && !trustedBase && !isSafeBase(base)) {
    warnOnce("insecure-base", "каталог выключен: для не-localhost RETENSY_BASE_URL нужен https");
    enabled = false;
  }
  // Ключ кэша: база + хэш токена/куки, чтобы набор одного токена не виден другому.
  const fileFor = () => {
    const h = headers() || {};
    const secret = `${h.Authorization || h.authorization || ""}|${h.Cookie || h.cookie || ""}`;
    const tokenHash = crypto.createHash("sha256").update(secret).digest("hex").slice(0, 16);
    return path.join(configDir, `catalog-${hash(base)}-${tokenHash}.json`);
  };
  let tools = enabled && persist ? readCache(fileFor()) : [];
  let lastStatus = 0; // HTTP-статус последней загрузки каталога (401 = токен отвергнут)
  let scopes = null; // права токена, если сервер их отдаёт в каталоге (data.scopes)
  let fetchedAt = 0;
  let inflight = null;
  let signature = sig(tools);

  async function refresh() {
    if (!enabled) return false;
    if (inflight) return inflight;
    inflight = (async () => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
      try {
        const res = await fetchImpl(`${base}/api/agent-tools/catalog`, { headers: headers(), signal: ctrl.signal });
        lastStatus = res.status;
        if (!res.ok) return false;
        const data = await res.json();
        const next = Array.isArray(data?.tools) ? sanitize(data.tools) : null;
        if (!next) return false;
        fetchedAt = now();
        tools = next;
        scopes = Array.isArray(data?.scopes) ? data.scopes.filter((x) => typeof x === "string") : scopes;
        if (persist) try {
          fs.mkdirSync(configDir, { recursive: true });
          const file = fileFor();
          fs.writeFileSync(file, JSON.stringify({ fetchedAt, tools }), { mode: 0o600 });
          try { fs.chmodSync(file, 0o600); } catch { /* Windows */ }
        } catch { /* кэш на диске — удобство, не обязанность */ }
        const s = sig(tools);
        const changed = s !== signature;
        signature = s;
        return changed;
      } catch {
        lastStatus = 0;
        return false;
      } finally {
        clearTimeout(timer);
        inflight = null;
      }
    })();
    return inflight;
  }

  return {
    tools: () => (enabled ? tools : []),
    has: (name) => enabled && tools.some((t) => t.name === name),
    scopes: () => scopes,
    status: () => lastStatus,
    fetchedAt: () => fetchedAt,
    stale: () => enabled && now() - fetchedAt > CATALOG_TTL_MS,
    refresh,
  };
}

function readCache(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(data?.tools) ? sanitize(data.tools) : [];
  } catch {
    return [];
  }
}

function sig(tools) {
  return JSON.stringify((tools || []).map((t) => [t.name, t.description, t.inputSchema]));
}

function hash(s) {
  let h = 0x811c9dc5;
  for (const ch of String(s)) { h ^= ch.charCodeAt(0); h = (h * 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, "0");
}

/** Что изменится: summary.text от сервера (diff узлов/блоков, получатели), иначе общий message. Обрезается до ~300 символов. */
export const SUMMARY_MAX = 300;
function changeSummary(data) {
  const sum = data?.step?.confirm?.summary;
  if (!sum || typeof sum !== "object") return "";
  const parts = [];
  if (typeof sum.text === "string" && sum.text) parts.push(sum.text.replace(/\s+/g, " ").trim());
  if (typeof sum.recipients === "number" && !/получател/i.test(parts.join(" "))) parts.push(`Получателей: ${sum.recipients}.`);
  if (sum.irreversible === true && !/необратим/i.test(parts.join(" "))) parts.push("Необратимо.");
  const out = parts.join(" ");
  return out.length > SUMMARY_MAX ? out.slice(0, SUMMARY_MAX - 1) + "…" : out;
}

/**
 * Ответ invoke -> результат MCP. 409 needsConfirmation - не ошибка сервиса, а просьба спросить человека.
 * Формат: строка «что будет сделано» (с цифрами) + строка инструкции с токеном. Без повторов message/summary.
 */
export function confirmationText(data) {
  if (data && typeof data === "object" && data.needsConfirmation === true) {
    const what = changeSummary(data);
    const token = typeof data.confirmToken === "string" ? data.confirmToken : "";
    const ttl = Number.isFinite(data.ttlMinutes) ? data.ttlMinutes : 5;
    const reissue = data.reissueReason ? reissueLine(data.reissueReason) : "";
    const msg = typeof data.message === "string" ? data.message : "";
    const head = `⚠️ Нужно подтверждение пользователя.${reissue ? ` ${reissue}` : ""} ${what || msg}`.replace(/\s+/g, " ").trim();
    if (token) return `${head}\nСпроси пользователя; после явного «да» повтори тот же вызов с confirmToken="${token}" (${ttl} мин, один раз).`;
    return head;
  }
  return null;
}

function reissueLine(reason) {
  switch (reason) {
    case "expired_same": return "Прежний токен истёк, выдан новый; описание не менялось.";
    case "expired_changed": return "Прежний токен истёк, описание изменилось: покажи новое.";
    case "used": return "Токен уже использован, повторно ничего не запускалось: сверь результат.";
    case "changed": return "Аргументы или данные изменились, выдан новый токен.";
    case "unverifiable": return "Данные для сводки не прочитались, выдан новый токен.";
    default: return "Токен не распознан, выдан новый.";
  }
}
