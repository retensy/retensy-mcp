#!/usr/bin/env node
// Оффлайн-валидатор графа retensy-bot-graph. Без зависимостей.
// Использование:  node validate.mjs <path/to/import.json> [--platform=TELEGRAM|MAX|INSTAGRAM]
// Повторяет ключевые правила GraphValidator + cardsToLegacy редактора.

import { readFileSync } from "node:fs";

// Разобрать аргументы порядконезависимо: первый не-флаг = путь; --platform=... в любом месте
let path = "";
let platform = "TELEGRAM";
for (const arg of process.argv.slice(2)) {
  const m = arg.match(/^--platform=([A-Za-z]+)$/);
  if (m) { platform = m[1].toUpperCase(); }
  else if (!arg.startsWith("--") && !path) { path = arg; }
}
if (!path) { console.error("Usage: node validate.mjs <import.json> [--platform=TELEGRAM|MAX|INSTAGRAM]"); process.exit(2); }
if (!["TELEGRAM", "MAX", "INSTAGRAM"].includes(platform)) {
  console.error(`❌ Неизвестная платформа: ${platform}. Допустимые: TELEGRAM, MAX, INSTAGRAM`);
  process.exit(2);
}

let g;
try { g = JSON.parse(readFileSync(path, "utf8")); }
catch (e) { console.error("❌ Не удалось прочитать/распарсить JSON:", e.message); process.exit(2); }

const nodes = Array.isArray(g.nodes) ? g.nodes : [];
const edges = Array.isArray(g.edges) ? g.edges : [];
const errors = [];
const warns = [];
// Потолок размера графа — зеркало TgGraphController.MAX_GRAPH_BYTES (аудит data#24): PUT больше 4 МБ → HTTP 422
// GRAPH_TOO_LARGE, и у черновика тоже. Байты UTF-8 того же JSON {nodes, edges, canvasMeta}.
const MAX_GRAPH_BYTES = 4 * 1024 * 1024;
const graphBytes = Buffer.byteLength(JSON.stringify({ nodes, edges, canvasMeta: g.canvasMeta ?? {} }), "utf8");
if (graphBytes > MAX_GRAPH_BYTES) {
  errors.push(`GRAPH_TOO_LARGE: граф ${graphBytes} байт > ${MAX_GRAPH_BYTES} (4 МБ) — сократи тексты или раздели на несколько сценариев.`);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VAR_RE = /^[a-z_][a-z0-9_]{0,63}$/;
const TAG_RE = /^[a-z0-9_-]{1,64}$/;

// Зеркало boolConfig/Boolean.parseBoolean бэкенда: булево — как есть; иначе строка "true"
// (без учёта регистра) → true, ЛЮБАЯ другая строка (включая "false") → false, null/undefined → def.
// Задача 12, фикс-раунд 1, MINOR: `v !== false` расходился с бэком на строке "false".
function boolConfig(v, def) {
  if (typeof v === "boolean") return v;
  if (v == null) return def;
  return String(v).toLowerCase() === "true";
}

// kind -> допустимые op (для подсказок; бэкенд блокирует только TAG/VARIABLE)
const COND_OPS = {
  TAG: ["HAS", "NOT_HAS"],
  VARIABLE: ["EQUALS", "NOT_EQUALS", "CONTAINS", "NOT_EMPTY", "EMPTY", "GT", "LT"],
  UTM: ["EQUALS", "CONTAINS", "NOT_EMPTY", "EMPTY"],
  NAME: ["EQUALS", "CONTAINS", "NOT_EMPTY", "EMPTY"],
  EMAIL: ["EQUALS", "CONTAINS", "NOT_EMPTY", "EMPTY"],
  PHONE: ["EQUALS", "CONTAINS", "NOT_EMPTY", "EMPTY"],
  USERNAME: ["EQUALS", "CONTAINS"],
  SUBSCRIBED: ["SUBSCRIBED", "NOT_SUBSCRIBED"],
  LINK_CLICKED: ["CLICKED", "NOT_CLICKED"],
  BUSINESS: ["IS", "IS_NOT"],
  CURRENT_DATE: ["BEFORE", "AFTER", "EQUALS"],
  CURRENT_TIME: ["BETWEEN"],
  DAY_OF_WEEK: ["IN"],
};

// ACTIONS: допустимые kind (зеркало GraphValidator.KNOWN_ACTION_KINDS)
const ACTION_KINDS = new Set([
  "add_tag", "remove_tag", "set_field", "stop_bot", "delete_step_message", "react", "chat_action", "send_dice",
  "biz_read", "biz_delete", "biz_profile", "send_checklist", "biz_stars", "biz_gifts", "biz_story",
  "subscribe", "unsubscribe", "autoflow_add", "autoflow_remove",
  "subscriber_webhook", "external_request", "notify",
  "subscriber_email", "agent_chat", "cancel_payment_subscription", "issue_invoice", "issue_stars_invoice",
  "getcourse_send", "getcourse_order", "amocrm_send", "amocrm_update", "bitrix24_call",
  "yametrika_event", "gsheets_send", "gsheets_get", "gsheets_update",
  "gsheets_write_cell", "gsheets_read_cell",
  "group_unban", "group_kick", "group_approve", "group_decline",
  "invite_link_create", "invite_link_revoke", "subscription_extend", "subscription_check",
  "yookassa_charge_saved",
  "booking_slots", "booking_book", "booking_cancel", "booking_reschedule", "booking_waitlist", "lead_link_contact", "sla_check",
  "call_scenario",
  "publish_post", "chain_enqueue", "start_broadcast", "issue_promo",
  "send_email",
  // Integration Core (провайдеры из integration_catalog) — бэкенд узнаёт их через реестр, здесь — известные:
  "meta_capi_event",
]);
// Зеркало FlowExecutor.EMAIL_PATTERN (валидация send_email на бэке, fix-раунд 1): без `,;<>()"` —
// иначе "a@b.c,admin@evil.com" проходил бы матч целиком (запятая попадала во вторую часть домена),
// хотя send_email — ровно один получатель, не список.
const EMAIL_RE = /^[^\s@,;<>()"]+@[^\s@,;<>()"]+\.[^\s@,;<>()"]+$/;
// Смещение времени DELAY UNTIL / SCHEDULE: -24h, -30m, +1d (зеркало FlowTime.OFFSET)
const OFFSET_RE = /^([+-])?\s*\d{1,6}\s*[smhdw]$/i;
function checkTimeExtras(c, prefix, who) {
  if (!blank(c.offset) && !OFFSET_RE.test(String(c.offset).trim())) errors.push(`${prefix}_BAD_OFFSET: ${who} — offset вида -24h, -30m, +1d (единицы s/m/h/d/w).`);
  if (!blank(c.timezone) && !validZone(String(c.timezone).trim())) errors.push(`${prefix}_BAD_TIMEZONE: ${who} — неизвестный часовой пояс «${c.timezone}».`);
}
function validZone(z) {
  try { new Intl.DateTimeFormat("en", { timeZone: z }); return true; } catch { return false; }
}

// Пояс окна DELAY: IANA-имя или смещение UTC+3 / +03:00 (зеркало DeliveryTime.parseZone)
function validWindowZone(z) {
  return /^(?:UTC|GMT)?\s*[+-]\s*\d{1,2}(?::?\d{2})?$/i.test(String(z).trim()) || validZone(String(z).trim());
}

// Telegram-safe HTML — разрешённые теги (эвристика; бэкенд использует jsoup-clean)
const HTML_OK_TAGS = new Set([
  "b", "strong", "i", "em", "u", "ins", "s", "strike", "del",
  "code", "pre", "a", "tg-spoiler", "br",
]);
const isHttp = (u) => /^https?:\/\//.test(String(u || ""));

// cardsToLegacy: текст = первая text-карточка с непустым text (или image.url -> photoUrl)
function cardsToLegacy(cards) {
  cards = Array.isArray(cards) ? cards : [];
  const firstImage = cards.find((c) => c && c.type === "image" && c.url);
  const firstText = cards.find((c) => c && c.type === "text" && c.text);
  const firstMedia = cards.find((c) => c && ["image", "video", "audio", "file"].includes(c.type) && c.text);
  let text, photoUrl;
  if (firstImage) { photoUrl = firstImage.url; text = firstImage.text || (firstText && firstText.text) || ""; }
  else if (firstText) { text = firstText.text; }
  else if (firstMedia) { text = firstMedia.text; }
  if (!text && !photoUrl) text = "";
  return { text: text || "", photoUrl: photoUrl || "" };
}
const blank = (s) => !s || !String(s).trim();

// --- id / структура ---
const ids = new Set();
for (const n of nodes) {
  if (!n || !n.id) { errors.push(`Узел без id: ${JSON.stringify(n).slice(0, 80)}`); continue; }
  if (ids.has(n.id)) errors.push(`Дубль id узла: ${n.id}`);
  ids.add(n.id);
  if (!UUID_RE.test(n.id)) errors.push(`id узла не UUID — бэкенд десериализует UUID, PUT даст HTTP 400: ${n.id} «${n.config?._title || n.type}»`);
}
const edgeIds = new Set();
for (const e of edges) {
  if (e.id && edgeIds.has(e.id)) errors.push(`Дубль id ребра: ${e.id}`);
  if (e.id) edgeIds.add(e.id);
  if (!e.id || !UUID_RE.test(e.id)) errors.push(`id ребра не UUID — бэкенд десериализует UUID, PUT даст HTTP 400: ${e.id}`);
  if (!ids.has(e.sourceNodeId)) errors.push(`Висячее ребро ${e.id}: нет sourceNodeId ${e.sourceNodeId}`);
  if (!ids.has(e.targetNodeId)) errors.push(`Висячее ребро ${e.id}: нет targetNodeId ${e.targetNodeId}`);
}

// --- per-node ---
const triggers = nodes.filter((n) => String(n.type).startsWith("TRIGGER") || n.type === "BROADCAST_FILTER");
if (triggers.length === 0) errors.push("Нет ни одного триггера (TRIGGER_*) — graph не опубликуется.");
const broadcast = nodes.filter((n) => n.type === "BROADCAST_FILTER");
if (broadcast.length && triggers.length > broadcast.length) errors.push("BROADCAST_FILTER должен быть единственным триггером.");

for (const n of nodes) {
  const c = n.config || {};
  const who = `«${c._title || n.id}» (${n.type})`;
  if (c.igReplyChannel != null && !["comment", "dm"].includes(String(c.igReplyChannel))) {
    warns.push(`${who}: igReplyChannel должен быть "comment" или "dm" (получено "${c.igReplyChannel}")`);
  }
  if (String(c.igReplyChannel) === "dm" && platform !== "INSTAGRAM") {
    warns.push(`${who}: igReplyChannel="dm" учитывается только у Instagram-ботов`);
  }
  switch (n.type) {
    case "SEND_MESSAGE": {
      const flat = !blank(c.text) || !blank(c.photoUrl);
      const lg = Array.isArray(c.cards) && c.cards.length ? cardsToLegacy(c.cards) : { text: c.text || "", photoUrl: c.photoUrl || "" };
      if (!flat) errors.push(`SEND_NO_TEXT: ${who} — пустой config.text/photoUrl.`);
      else if (blank(lg.text) && blank(lg.photoUrl)) errors.push(`SEND_NO_TEXT: ${who} — после cardsToLegacy текст пуст (нет text-карточки с содержимым).`);
      const t = String(c.text || "");
      const lim = !blank(c.photoUrl) ? 1024 : 4096;
      if (t.length > lim) errors.push(`SEND_TOO_LONG: ${who} = ${t.length} > ${lim}.`);
      // HTML-безопасность (эвристика по тегам)
      if (!blank(t) && String(c.parseMode || "").toUpperCase() === "HTML") {
        const bad = [...t.matchAll(/<\/?([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*>/g)]
          .map((m) => m[1].toLowerCase()).filter((tag) => !HTML_OK_TAGS.has(tag));
        if (bad.length) errors.push(`HTML_NOT_SAFE: ${who} — неразрешённые теги: ${[...new Set(bad)].join(", ")}. Разрешено: ${[...HTML_OK_TAGS].join(",")}.`);
      }
      // Bot API 10.4: временный ответ на кнопку в группе; виджет-опрос
      if (c.ephemeral === true && c.awaitReply === true) errors.push(`EPHEMERAL_NO_QUESTION: ${who} — ephemeral нельзя совмещать с awaitReply.`);
      if (c.widget && typeof c.widget === "object") {
        const opts = Array.isArray(c.widget.options) ? c.widget.options : [];
        if (opts.length < 2 || opts.length > 6) errors.push(`WIDGET_OPTIONS: ${who} — в widget.options нужно от 2 до 6 вариантов.`);
        if (opts.some((o) => !String(o || "").trim() || Buffer.byteLength(String(o), "utf8") > 60)) errors.push(`WIDGET_OPTION_LONG: ${who} — вариант виджета пуст или длиннее 60 байт (около 30 русских букв).`);
        if (c.awaitReply !== true) errors.push(`WIDGET_NO_SAVE_TO: ${who} — виджет требует awaitReply:true и saveTo.`);
      }
      // режим «Вопрос»
      if (c.awaitReply === true) {
        if (!c.saveTo || !VAR_RE.test(c.saveTo)) errors.push(`SEND_BAD_SAVE_TO: ${who} — awaitReply требует saveTo ∈ [a-z_][a-z0-9_]{0,63}.`);
        if (c.validator === "REGEX") {
          if (blank(c.regex)) errors.push(`SEND_BAD_REGEX: ${who} — REGEX-валидатор требует непустой regex.`);
          else { try { new RegExp(c.regex); } catch (e) { errors.push(`SEND_BAD_REGEX: ${who} — ${e.message}.`); } }
        }
      }
      // Кнопки-выборы: если от кнопки идёт ребро btn_N, value ДОЛЖЕН быть пустым —
      // бот сам генерит callback_data n:<id>:<idx>; непустой value → нажатие даёт NO_MATCH.
      {
        const btnIdx = new Set(
          edges.filter((e) => e.sourceNodeId === n.id && /^btn_\d+$/.test(String(e.sourceHandle || "")))
               .map((e) => Number(String(e.sourceHandle).slice(4)))
        );
        (Array.isArray(c.buttons) ? c.buttons : []).flat().forEach((b, i) => {
          if (!b) return;
          if (String(b.kind) === "CALLBACK") {
            const hasVal = !blank(b.value);
            if (hasVal && btnIdx.has(i)) errors.push(`BTN_VALUE_WITH_EDGE: ${who} — кнопка-выбор #${i} («${b.text || ""}») имеет ребро btn_${i} и непустой value «${b.value}»; оставь value пустым, иначе нажатие даст NO_MATCH.`);
            else if (hasVal) warns.push(`${who}: у CALLBACK-кнопки #${i} непустой value «${b.value}» без ребра btn_${i} — это legacy-кнопка под TRIGGER_CALLBACK; для кнопки-выбора нужен пустой value + ребро btn_${i}.`);
          }
          if (b.color) {
            const cc = String(b.color).trim();
            const okColor = ["", "primary", "success", "danger"].includes(cc.toLowerCase())
              || ["#2EA6FF", "#34C759", "#FF3B30"].includes(cc.toUpperCase());
            if (!okColor) warns.push(`${who}: стиль кнопки #${i} «${b.color}» Telegram не рендерит — только ""(дефолт)/primary(#2EA6FF)/success(#34C759)/danger(#FF3B30).`);
          }
        });
      }
      break;
    }
    case "SEND_PHOTO":
      if (blank(c.photoUrl)) errors.push(`PHOTO_NO_URL: ${who} — нужен photoUrl.`);
      if (!blank(c.caption) && String(c.caption).length > 1024) errors.push(`PHOTO_CAPTION_TOO_LONG: ${who} — подпись > 1024.`);
      break;
    case "TRIGGER_COMMAND":
      if (blank(c.command)) errors.push(`${who}: нужен command.`);
      if (c.scope != null && !["any", "bot", "business"].includes(c.scope)) errors.push(`${who}: scope ∈ {any,bot,business}.`);
      if (c.accounts != null && !Array.isArray(c.accounts)) errors.push(`${who}: accounts — массив id аккаунтов из tg_business_status.`);
      break;
    case "TRIGGER_CALLBACK":
      if (blank(c.value)) errors.push(`${who}: нужен value.`);
      if (c.matchMode && !["EQUALS", "STARTS_WITH"].includes(c.matchMode)) errors.push(`${who}: matchMode ∈ {EQUALS,STARTS_WITH}.`);
      break;
    case "TRIGGER_TEXT":
      if (c.matchMode && c.matchMode !== "ANY" && blank(c.value)) errors.push(`${who}: для matchMode≠ANY нужен value.`);
      break;
    case "TRIGGER_TG_EVENT": {
      // Рантайм размечает только эти апдейты (FlowExecutor.buildContext) — на остальных
      // триггер молчит, а выглядит настроенным.
      const LIVE = new Set(["message", "edited_message", "callback_query", "channel_post",
        "edited_channel_post", "chat_member", "chat_join_request", "my_chat_member",
        "message_reaction", "message_reaction_count", "chat_boost", "removed_chat_boost",
        "poll", "poll_answer", "inline_query", "chosen_inline_result", "shipping_query",
        "pre_checkout_query", "business_message", "edited_business_message", "deleted_business_messages",
        "business_owner_message", "checklist_tasks_done", "checklist_tasks_added"]);
      const DEAD = new Set(["business_connection", "chat_shared", "users_shared", "write_access_allowed",
        "purchased_paid_media"]);
      const ev = String(c.event || "");
      if (blank(ev)) errors.push(`TG_EVENT_NO_EVENT: ${who} — нужен event (напр. chat_member, message_reaction).`);
      else if (DEAD.has(ev)) errors.push(`TG_EVENT_UNSUPPORTED: ${who} — событие «${ev}» рантайм не разбирает, триггер не сработает.`);
      else if (!LIVE.has(ev)) warns.push(`${who}: событие «${ev}» не из списка поддержанных — проверь, что рантайм его размечает.`);
      // Фильтр по тексту есть только у событий с текстом сообщения.
      const TEXTY = new Set(["message", "edited_message", "channel_post", "edited_channel_post",
        "business_message", "edited_business_message"]);
      const f = c.filter && typeof c.filter === "object" ? c.filter : {};
      if (!blank(f.text) && !TEXTY.has(ev)) warns.push(`${who}: фильтр по тексту у события «${ev}» игнорируется — текста в апдейте нет.`);
      if (!blank(f.status) && ev !== "chat_member" && ev !== "my_chat_member") warns.push(`${who}: фильтр по статусу работает только у chat_member/my_chat_member.`);
      break;
    }
    case "TRIGGER_SITE_FORM":
      // Бэкенд (GraphValidator.validateSiteFormTrigger): siteId обязателен и должен быть UUID своего сайта.
      if (blank(c.siteId)) errors.push(`SITE_FORM_NO_SITE: ${who} — нужен siteId (id сайта из site_list).`);
      else if (!UUID_RE.test(String(c.siteId).trim())) errors.push(`SITE_FORM_NO_SITE: ${who} — siteId «${c.siteId}» не UUID сайта (site_list).`);
      if (c.formId != null && typeof c.formId !== "string") errors.push(`${who}: formId — строка (id формы из site_get) или пусто = любая форма.`);
      break;
    case "TRIGGER_ORDER_CREATED":
    case "TRIGGER_ORDER_PAID":
      if (c.channel != null && c.channel !== "" && !["site", "bot"].includes(c.channel)) errors.push(`${who}: channel ∈ {site,bot} или пусто.`);
      if (!blank(c.siteId) && !UUID_RE.test(String(c.siteId).trim())) errors.push(`${who}: siteId — UUID сайта (site_list) или пусто = любой.`);
      break;
    case "TRIGGER_BOOKING": {
      const EVENTS = ["booked", "confirmed", "cancelled", "reminder", "after_visit"];
      if (!Array.isArray(c.events) || c.events.length === 0) {
        errors.push(`BOOKING_TRIGGER_NO_EVENTS: ${who} — events: непустой список из ${EVENTS.join("|")}.`);
      } else {
        for (const e of c.events) if (!EVENTS.includes(e)) errors.push(`BOOKING_TRIGGER_BAD_EVENT: ${who} — неизвестное событие «${e}» (${EVENTS.join("|")}).`);
      }
      if (!blank(c.calendarId) && !UUID_RE.test(String(c.calendarId).trim()))
        errors.push(`BOOKING_TRIGGER_BAD_CALENDAR: ${who} — calendarId = UUID календаря (booking_calendar_list) или пусто = любой.`);
      const hrs = (k, max) => c[k] != null && !(Number.isInteger(c[k]) && c[k] >= 1 && c[k] <= max);
      if (hrs("hoursBefore", 720)) errors.push(`BOOKING_TRIGGER_BAD_HOURS: ${who} — hoursBefore — целое 1..720 (по умолчанию 24).`);
      if (hrs("hoursAfter", 168)) errors.push(`BOOKING_TRIGGER_BAD_HOURS: ${who} — hoursAfter — целое 1..168 (по умолчанию 2).`);
      break;
    }
    case "TRIGGER_COMMENT":
      errors.push(`TRIGGER_COMMENT_DEAD: ${who} — этот тип триггера не сработает никогда (рантайм не выставляет event=comment). Для Instagram используй TRIGGER_IG_COMMENT.`);
      break;
    case "ASK_QUESTION":
      if (blank(c.promptText)) errors.push(`${who}: нужен promptText.`);
      if (c.saveTo && !VAR_RE.test(c.saveTo)) errors.push(`${who}: saveTo «${c.saveTo}» не матчит [a-z_][a-z0-9_]{0,63}.`);
      break;
    case "TRIGGER_WEBHOOK": {
      // config.mappings [{path,saveTo}]: JsonPath из тела входящего запроса -> переменная подписчика.
      if (c.mappings != null && !Array.isArray(c.mappings)) { errors.push(`WEBHOOK_BAD_MAPPINGS: ${who} - mappings - массив [{path,saveTo}].`); break; }
      (c.mappings || []).forEach((m, j) => {
        if (blank(m?.path) || !String(m.path).trim().startsWith("$")) errors.push(`WEBHOOK_BAD_MAPPING_PATH: ${who} - mappings #${j + 1}: path - JsonPath, начинается с $ (например $.data.email).`);
        if (blank(m?.saveTo) || !VAR_RE.test(String(m.saveTo))) errors.push(`WEBHOOK_BAD_MAPPING_SAVE_TO: ${who} - mappings #${j + 1}: saveTo ∈ [a-z_][a-z0-9_]{0,63}.`);
      });
      break;
    }
    case "ACCESS_GATE": {
      // Зеркало GraphValidator.validateAccessGate: проверка доступа, выходы allowed / denied.
      if (c.match != null && !["ANY", "ALL"].includes(c.match)) errors.push(`ACCESS_GATE_BAD_MATCH: ${who} - match ∈ {ANY, ALL}.`);
      const rules = Array.isArray(c.rules) ? c.rules : [];
      if (rules.length === 0) errors.push(`ACCESS_GATE_NO_RULES: ${who} - нужно хотя бы одно правило в rules.`);
      const GATE_KINDS = ["ALLOWLIST", "TG_ID", "USERNAME", "PHONE", "TAG", "SEGMENT", "PAID_SUBSCRIPTION", "VARIABLE"];
      rules.forEach((r, j) => {
        const k = r?.kind;
        if (!GATE_KINDS.includes(k)) { errors.push(`ACCESS_GATE_BAD_KIND: ${who} - правило #${j + 1}: kind «${k}» не из {${GATE_KINDS.join(",")}}.`); return; }
        if (["TG_ID", "USERNAME", "PHONE"].includes(k) && blank(r.value)) errors.push(`ACCESS_GATE_NO_VALUE: ${who} - правило #${j + 1} (${k}) требует value.`);
        if (k === "SEGMENT" && blank(r.value)) errors.push(`ACCESS_GATE_NO_SEGMENT: ${who} - правило #${j + 1} (SEGMENT) требует value (id сегмента, audience_segments).`);
        if (k === "VARIABLE" && blank(r.key)) errors.push(`ACCESS_GATE_NO_KEY: ${who} - правило #${j + 1} (VARIABLE) требует key.`);
      });
      break;
    }
    case "CALL_WEBHOOK":
      if (blank(c.url) || !/^https?:\/\//.test(c.url)) errors.push(`${who}: url обязателен и http(s)://.`);
      break;
    case "DELAY":
      if (!blank(c.windowTz) && String(c.windowTz).trim().toLowerCase() !== "subscriber" && !validWindowZone(c.windowTz)) errors.push(`DELAY_BAD_WINDOW_TZ: ${who} - windowTz = "subscriber" или пояс (Europe/Moscow, UTC+3).`);
      if (c.kind === "FIXED") { if (!(Number(c.durationSec) > 0) && !(Number(c.duration) > 0)) errors.push(`${who}: FIXED требует durationSec>0 (или duration>0 + unit MINUTES|HOURS|DAYS).`); }
      else if (c.kind === "TOMORROW") { if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(c.time || ""))) errors.push(`${who}: TOMORROW требует time = HH:mm.`); }
      else if (c.kind === "UNTIL") {
        if (blank(c.isoTimestamp)) errors.push(`${who}: UNTIL требует isoTimestamp (ISO-8601 или шаблон {{var.x}}). isoDate+time рантайм НЕ читает.`);
        else if (!String(c.isoTimestamp).includes("{{") && isNaN(Date.parse(c.isoTimestamp))) errors.push(`DELAY_BAD_TIMESTAMP: ${who} — isoTimestamp не ISO-8601 и не шаблон {{var.x}}.`);
        checkTimeExtras(c, "DELAY", who);
      }
      else errors.push(`${who}: kind ∈ {FIXED,TOMORROW,UNTIL}.`);
      break;
    case "BRANCH":
      if (!Array.isArray(c.cases) || c.cases.length === 0) errors.push(`${who}: нужен хотя бы один case.`);
      break;
    case "SWITCH": {
      // Зеркало GraphValidator.validateSwitch(): развилка по значению (спека §5.3).
      if (blank(c.expression)) errors.push(`SWITCH_NO_EXPRESSION: ${who} — нужно expression (обычно {{var.x}}).`);
      if (!Array.isArray(c.cases) || c.cases.length === 0) {
        errors.push(`SWITCH_NO_CASES: ${who} — нужен хотя бы один case {id, value}.`);
        break;
      }
      const seenValues = new Set();
      for (const cs of c.cases) {
        const value = String((cs && cs.value) ?? "").trim();
        if (!value) errors.push(`SWITCH_EMPTY_VALUE: ${who} — у случая «${cs && cs.id}» пустое value.`);
        // Рантайм сравнивает без учёта регистра → второй такой случай недостижим.
        else if (seenValues.has(value.toLowerCase())) errors.push(`SWITCH_DUPLICATE_VALUE: ${who} — значение «${value}» повторяется.`);
        else seenValues.add(value.toLowerCase());
      }
      break;
    }
    case "AI_CLASSIFY": {
      // Зеркало GraphValidator.validateAiClassify(): ИИ-разбор текста (classify / yesno / extract).
      const mode = c.mode;
      if (!["classify", "yesno", "extract", "route"].includes(mode)) {
        errors.push(`AI_CLASSIFY_BAD_MODE: ${who} — mode ∈ {classify,yesno,extract,route}.`);
        break;
      }
      if (mode === "route") {
        // ИИ-развилка: метки #да #нет в logic, выход cat_<метка> на каждую + other.
        const logic = String(c.logic || "");
        if (logic.length > 1000) errors.push(`AI_ROUTE_LONG_LOGIC: ${who} — logic длиннее 1000 знаков.`);
        if (!blank(c.saveTo) && !VAR_RE.test(String(c.saveTo))) errors.push(`AI_CLASSIFY_BAD_SAVE_TO: ${who} — saveTo ∈ [a-z_][a-z0-9_]{0,63}.`);
        const raw = [...logic.matchAll(/#([\p{L}\p{N}_]+)/gu)].map((m) => m[1].toLowerCase());
        if (!raw.length) errors.push(`AI_ROUTE_NO_LABELS: ${who} — добавьте в logic хотя бы одну метку, например #да.`);
        else {
          if (new Set(raw).size < raw.length) errors.push(`AI_ROUTE_DUPLICATE_LABELS: ${who} — метки в logic должны быть уникальны.`);
          if (new Set(raw).size > 10) errors.push(`AI_ROUTE_TOO_MANY_LABELS: ${who} — не больше 10 меток.`);
        }
        break;
      }
      if (typeof c.instruction === "string" && c.instruction.length > 1000) errors.push(`AI_CLASSIFY_LONG_INSTRUCTION: ${who} — instruction длиннее 1000 знаков.`);
      if (!blank(c.saveTo) && !VAR_RE.test(String(c.saveTo))) errors.push(`AI_CLASSIFY_BAD_SAVE_TO: ${who} — saveTo ∈ [a-z_][a-z0-9_]{0,63}.`);
      if (mode === "extract") {
        if (blank(c.field)) errors.push(`AI_CLASSIFY_NO_FIELD: ${who} — для extract нужно field (что достать).`);
        if (blank(c.saveTo)) errors.push(`AI_CLASSIFY_NO_SAVE_TO: ${who} — для extract нужен saveTo, иначе значение теряется.`);
        break;
      }
      if (blank(c.instruction)) errors.push(`AI_CLASSIFY_NO_INSTRUCTION: ${who} — нужна instruction.`);
      if (mode === "classify") {
        const cats = Array.isArray(c.categories) ? c.categories : [];
        const ids = cats.map((x) => String((x && x.id) ?? "").trim());
        const uniq = new Set(ids.filter(Boolean));
        if (uniq.size < 2) errors.push(`AI_CLASSIFY_FEW_CATEGORIES: ${who} — нужно минимум 2 категории с уникальными id.`);
        else if (cats.length > uniq.size || cats.length > 10) errors.push(`AI_CLASSIFY_BAD_CATEGORIES: ${who} — id категорий уникальные и непустые, не больше 10.`);
      }
      break;
    }
    case "SEND_POLL": {
      // Зеркало GraphValidator.validateSendPoll (Java).
      if (platform && platform !== "TELEGRAM") errors.push(`POLL_TELEGRAM_ONLY: ${who} — опрос есть только в Telegram.`);
      const q = String(c.question || "");
      if (blank(q)) errors.push(`POLL_NO_QUESTION: ${who} — пустой question.`);
      else if (q.length > 300) errors.push(`POLL_QUESTION_TOO_LONG: ${who} — question до 300 символов.`);
      const opts = Array.isArray(c.options) ? c.options : [];
      if (opts.length < 1 || opts.length > 12 || opts.some(blank)) errors.push(`POLL_BAD_OPTIONS: ${who} — options: 1..12 непустых вариантов.`);
      if (opts.some((o) => String(o || "").length > 100)) errors.push(`POLL_OPTION_TOO_LONG: ${who} — вариант до 100 символов.`);
      if (c.quiz === true) {
        const k = Number(c.correctOption);
        if (!Number.isInteger(k) || k < 0 || k >= opts.length) errors.push(`POLL_QUIZ_NO_CORRECT: ${who} — у квиза correctOption = индекс верного варианта.`);
      }
      break;
    }
    case "DELETE_MESSAGE": {
      // Зеркало GraphValidator.validateDeleteMessage (Java).
      if (!["NODE", "PREVIOUS", "USER_LAST", "NEXT"].includes(c.mode)) {
        errors.push(`DELETE_BAD_MODE: ${who} — mode ∈ {NODE,PREVIOUS,USER_LAST,NEXT}.`);
        break;
      }
      if (c.mode === "NODE") {
        const target = nodes.find((x) => x.id === c.nodeId);
        const SENDERS = ["SEND_MESSAGE", "SEND_PHOTO", "SEND_VIDEO", "SEND_DOCUMENT", "SEND_VOICE", "SEND_VIDEO_NOTE",
          "SEND_MEDIA_GROUP", "ASK_QUESTION", "AI_REPLY", "PAYMENT_LINK", "YOOKASSA_PAYMENT", "ACTIONS", "SEND_POLL"];
        if (!target) errors.push(`DELETE_NODE_MISSING: ${who} — nodeId должен указывать на узел этого сценария.`);
        else if (!SENDERS.includes(target.type)) errors.push(`DELETE_NODE_NOT_SENDER: ${who} — узел nodeId ничего не отправляет.`);
      }
      // Зеркало FlowExecutor.deleteDelaySec: дробная пауза округляется вверх, потолок 24 часа.
      const delay = c.delay === undefined || c.delay === null ? 0 : Number(c.delay);
      const mult = c.unit === "HOURS" ? 3600 : c.unit === "MINUTES" ? 60 : 1;
      const delaySec = Number.isFinite(delay) && delay > 0 ? Math.min(Math.ceil(delay * mult), 86400) : 0;
      if (!Number.isFinite(delay) || delay < 0) errors.push(`DELETE_BAD_DELAY: ${who} — delay должен быть числом не меньше 0.`);
      else if (delaySec >= 86400) errors.push(`DELETE_DELAY_TOO_LONG: ${who} — пауза должна быть меньше 24 часов.`);
      if (c.mode === "NEXT" && delaySec <= 0) errors.push(`DELETE_NEXT_NO_DELAY: ${who} — для mode NEXT нужен delay больше нуля.`);
      if (c.mode === "NEXT") {
        // Флаг «удалить следующее» живёт в одном прогоне: пауза (DELAY/SCHEDULE) до отправки его сжигает.
        const SENDERS_NEXT = ["SEND_MESSAGE", "SEND_PHOTO", "SEND_VIDEO", "SEND_DOCUMENT", "SEND_VOICE", "SEND_VIDEO_NOTE",
          "SEND_MEDIA_GROUP", "ASK_QUESTION", "AI_REPLY", "PAYMENT_LINK", "YOOKASSA_PAYMENT", "ACTIONS", "SEND_POLL"];
        const out = {};
        for (const e of edges) (out[e.sourceNodeId] = out[e.sourceNodeId] || []).push(e.targetNodeId);
        const seen = new Set();
        const queue = [[n.id, false]];
        let senderFound = false, parkedSender = false;
        while (queue.length) {
          const [id, parked] = queue.shift();
          for (const t of out[id] || []) {
            const tn = nodes.find((x) => x.id === t);
            if (!tn || seen.has(`${t}:${parked}`)) continue;
            seen.add(`${t}:${parked}`);
            if (SENDERS_NEXT.includes(tn.type)) { senderFound = true; if (parked) parkedSender = true; }
            else queue.push([t, parked || tn.type === "DELAY" || tn.type === "SCHEDULE"]);
          }
        }
        if (parkedSender) warns.push(`DELETE_NEXT_PARKED: ${who} — между узлом и отправкой есть пауза (DELAY/SCHEDULE): сценарий паркуется, удаление следующего сообщения не сработает.`);
        else if (!senderFound) warns.push(`DELETE_NEXT_NO_SENDER: ${who} — после узла нет блока, который отправляет сообщение.`);
      }
      break;
    }
    case "STOP_AND_ERROR":
      // message необязателен (рантайм подставит свой текст), но безымянная ошибка в журнале бесполезна.
      if (blank(c.message)) warns.push(`${who}: STOP_AND_ERROR без message — в журнале будет обезличенное «Сценарий остановлен с ошибкой».`);
      break;
    case "CONDITION": {
      if (c.match !== "ALL" && c.match !== "ANY") errors.push(`CONDITION_BAD_MATCH: ${who} — match ∈ {ALL,ANY}.`);
      if (!Array.isArray(c.conditions) || c.conditions.length === 0) {
        errors.push(`CONDITION_EMPTY: ${who} — нужно хотя бы одно условие.`);
        break;
      }
      c.conditions.forEach((cond, i) => {
        if (!cond || typeof cond !== "object") { errors.push(`${who}: условие #${i + 1} — не объект.`); return; }
        const kind = cond.kind;
        // Бэкенд блокирует публикацию только для TAG.value и VARIABLE.key:
        if (kind === "TAG" && !TAG_RE.test(String(cond.value || ""))) errors.push(`CONDITION_BAD_TAG: ${who} — TAG.value ∈ [a-z0-9_-]{1,64}.`);
        if (kind === "TAG" && (cond.op === "OLDER_THAN" || cond.op === "WITHIN")
            && !(Number.isFinite(cond.tagDays) && cond.tagDays >= 1 && cond.tagDays <= 3650)) errors.push(`CONDITION_BAD_TAG_DAYS: ${who} — TAG с OLDER_THAN/WITHIN требует tagDays 1..3650.`);
        if (kind === "VARIABLE" && !VAR_RE.test(String(cond.key || ""))) errors.push(`CONDITION_BAD_KEY: ${who} — VARIABLE.key ∈ [a-z_][a-z0-9_]{0,63}.`);
        // Остальное — подсказки (рантайм бэкенда отдаст false, но публикацию не сорвёт):
        if (!COND_OPS[kind]) warns.push(`${who}: неизвестный kind «${kind}» в условии #${i + 1} — рантайм даст false.`);
        else if (cond.op && !COND_OPS[kind].includes(cond.op)) warns.push(`${who}: op «${cond.op}» не из {${COND_OPS[kind].join(",")}} для ${kind} — рантайм даст false.`);
        if (kind === "SUBSCRIBED" && !/^-?\d+$/.test(String(cond.key || "").trim())) warns.push(`${who}: SUBSCRIBED.key должен быть числовым id канала — иначе false (и бот должен быть админом канала).`);
        if (kind === "UTM" && !cond.key) warns.push(`${who}: UTM без key — рантайм даст false (ожидается source/medium/campaign/content/term).`);
        if (kind === "LINK_CLICKED") {
          const target = nodes.find((x) => x.id === cond.key);
          const tracked = target && (((target.config || {}).buttons) || []).flat().some((b) => b && b.kind === "URL" && b.track === true);
          if (!cond.key || !target) warns.push(`${who}: LINK_CLICKED.key должен быть id шага с отслеживаемой URL-кнопкой — иначе false.`);
          else if (!tracked) warns.push(`${who}: у шага «${(target.config || {})._title || target.id}» из LINK_CLICKED.key нет URL-кнопки с track:true — рантайм даст false.`);
        }
      });
      break;
    }
    case "SET_VARIABLE":
      if (!VAR_RE.test(String(c.key || ""))) errors.push(`VAR_BAD_KEY: ${who} — key ∈ [a-z_][a-z0-9_]{0,63}.`);
      break;
    case "ADD_TAG":
    case "REMOVE_TAG":
      if (!TAG_RE.test(String(c.tag || ""))) errors.push(`TAG_BAD_NAME: ${who} — tag ∈ [a-z0-9_-]{1,64}.`);
      break;
    case "RANDOM_TEXT": {
      // Зеркало GraphValidator.validateRandomText: потолки 500 текстов / 65 536 на текст / 1 500 000 суммарно.
      const texts = Array.isArray(c.texts) ? c.texts.filter((x) => typeof x === "string" && x.trim()) : [];
      if (texts.length === 0) errors.push(`RANDOM_TEXT_NO_TEXTS: ${who} — нужен хотя бы один непустой текст в config.texts[].`);
      if (texts.length > 500) errors.push(`RANDOM_TEXT_TOO_MANY: ${who} — текстов больше 500.`);
      if (texts.some((x) => x.length > 65536)) errors.push(`RANDOM_TEXT_TOO_LONG: ${who} — текст длиннее 65 536 символов.`);
      if (texts.reduce((a, x) => a + x.length, 0) > 1500000) errors.push(`RANDOM_TEXT_TOTAL_TOO_LONG: ${who} — тексты вместе длиннее 1 500 000 символов.`);
      if (c.mode === "variable" && !VAR_RE.test(String(c.saveTo || ""))) errors.push(`RANDOM_TEXT_BAD_SAVE_TO: ${who} — в режиме variable saveTo ∈ [a-z_][a-z0-9_]{0,63}.`);
      break;
    }
    case "FORMULA":
      if (blank(c.expression)) errors.push(`FORMULA_NO_EXPRESSION: ${who} — нужен expression.`);
      if (!VAR_RE.test(String(c.saveTo || ""))) errors.push(`FORMULA_BAD_SAVE_TO: ${who} — saveTo ∈ [a-z_][a-z0-9_]{0,63}.`);
      break;
    case "SCHEDULE": {
      // Зеркало GraphValidator.validateSchedule (G2): YYYY-MM-DD (+ time), ISO-8601 дата-время или шаблон {{var.x}}.
      const iso = String(c.isoDate ?? "").trim();
      const template = iso.includes("{{");
      const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(iso);
      if (!iso || (!template && isNaN(Date.parse(iso)))) errors.push(`SCHEDULE_BAD_DATE: ${who} — isoDate = YYYY-MM-DD, ISO-8601 дата-время или шаблон {{var.x}}.`);
      if ((!blank(c.time) || (dateOnly && !template)) && !/^([01]\d|2[0-3]):[0-5]\d$/.test(String(c.time || ""))) errors.push(`SCHEDULE_BAD_TIME: ${who} — time = HH:mm.`);
      checkTimeExtras(c, "SCHEDULE", who);
      break;
    }
    case "TRIGGER_SCHEDULE": {
      // Зеркало GraphValidator.validateScheduleTrigger: cron из 5 полей, известная зона.
      const parts = String(c.cron ?? "").trim().split(/\s+/).filter(Boolean);
      if (parts.length !== 5) errors.push(`SCHEDULE_TRIGGER_BAD_CRON: ${who} — cron из 5 полей: минута час день месяц день-недели (например «0 9 * * 1-5»).`);
      if (!blank(c.timezone) && !validZone(String(c.timezone).trim())) errors.push(`SCHEDULE_TRIGGER_BAD_TIMEZONE: ${who} — неизвестный часовой пояс «${c.timezone}».`);
      break;
    }
    case "ACTIONS": {
      if (!Array.isArray(c.actions) || c.actions.length === 0) { errors.push(`ACTIONS_EMPTY: ${who} — нужен непустой actions[].`); break; }
      // Счёт ставит блок на паузу до вебхука кассы, а возобновиться с середины списка движок
      // не умеет — значит действия после счёта молча не выполнятся. Зеркало GraphValidator.
      {
        const invIdx = c.actions.map((a, i) => (a && (a.kind === "issue_invoice" || a.kind === "issue_stars_invoice") ? i : -1)).filter((i) => i >= 0);
        if (invIdx.length > 1) {
          errors.push(`INVOICE_DUPLICATE: ${who} — в блоке больше одного счёта, непонятно какой ждать.`);
        }
        if (invIdx.length === 1 && invIdx[0] !== c.actions.length - 1) {
          errors.push(`INVOICE_NOT_LAST: ${who} — счёт должен быть последним действием в блоке: после него блок ждёт оплату.`);
        }
      }
      c.actions.forEach((a, i) => {
        if (!a || typeof a !== "object") { errors.push(`${who}: действие #${i + 1} — не объект.`); return; }
        if (blank(a.kind)) { errors.push(`ACTION_UNKNOWN_KIND: ${who} — у действия #${i + 1} нет kind.`); return; }
        if (!ACTION_KINDS.has(a.kind)) {
          // Действия Integration Core (actions[].kind из integration_catalog) бэкенд узнаёт по реестру провайдеров —
          // оффлайн их не проверить; опечатку поймает publish_graph (ACTION_UNKNOWN_KIND).
          warns.push(`${who}: kind «${a.kind}» (#${i + 1}) не из встроенного списка — допустим, только если он есть в actions[].kind провайдера в integration_catalog.`);
          return;
        }
        if (["booking_slots", "booking_book", "booking_reschedule", "booking_waitlist"].includes(a.kind) && blank(a.calendarId))
          errors.push(`ACTION_BOOKING_NO_CALENDAR: ${who} — ${a.kind} требует calendarId (booking_calendar_list).`);
        if (["booking_slots", "booking_book"].includes(a.kind) && !blank(a.saveTo) && !VAR_RE.test(String(a.saveTo)))
          errors.push(`ACTION_BAD_KEY: ${who} — ${a.kind}.saveTo ∈ [a-z_][a-z0-9_]{0,63}.`);
        if (a.kind === "publish_post") {
          if (a.target !== "channel" && a.target !== "vk")
            errors.push(`PUBLISH_BAD_TARGET: ${who} — publish_post.target ∈ channel|vk.`);
          else if (blank(a.target === "vk" ? a.accountId : a.chatId))
            errors.push(`PUBLISH_NO_DESTINATION: ${who} — publish_post.${a.target === "vk" ? "accountId" : "chatId"} обязателен.`);
          if (blank(a.text) && blank(a.mediaUrl)) errors.push(`PUBLISH_EMPTY: ${who} — publish_post требует text или mediaUrl.`);
        }
        if (a.kind === "start_broadcast") {
          if (!UUID_RE.test(String(a.draftId || "").trim()))
            errors.push(`BROADCAST_BAD_DRAFT: ${who} — start_broadcast.draftId = UUID черновика рассылки (broadcast_drafts).`);
          if (!blank(a.segmentId) && !UUID_RE.test(String(a.segmentId).trim()))
            errors.push(`BROADCAST_BAD_SEGMENT: ${who} — start_broadcast.segmentId = UUID сохранённого сегмента (audience_segments) или пусто.`);
          if (a.minIntervalHours != null && !(Number.isInteger(a.minIntervalHours) && a.minIntervalHours >= 1 && a.minIntervalHours <= 720))
            errors.push(`BROADCAST_BAD_INTERVAL: ${who} — start_broadcast.minIntervalHours — целое 1..720 (по умолчанию 24).`);
          if (a.idempotencyKey != null && (typeof a.idempotencyKey !== "string" || a.idempotencyKey.length > 100))
            errors.push(`${who}: start_broadcast.idempotencyKey — строка до 100 символов.`);
        }
        if (a.kind === "issue_promo") {
          const num = (v) => (blank(v) ? null : Number(String(v).replace(",", ".").replace(/ /g, "")));
          const kind = blank(a.discount) ? "percent" : a.discount, value = num(a.value), days = num(a.days), min = num(a.minOrder);
          if (!["percent", "fixed"].includes(kind) || !(value > 0) || (kind === "percent" && value > 100) || (days != null && !(Number.isInteger(days) && days >= 0 && days <= 3650)) || (min != null && !(min >= 0)))
            errors.push(`ACTION_PROMO_BAD_TERMS: ${who} — issue_promo: discount percent|fixed, value больше 0 (процент до 100), days — целое число дней или пусто, minOrder — число или пусто.`);
          if (!blank(a.saveTo) && !/^[a-z_][a-z0-9_]{0,50}$/.test(String(a.saveTo)))
            errors.push(`ACTION_BAD_KEY: ${who} — issue_promo.saveTo: латиница в нижнем регистре, цифры и _.`);
        }
        if (a.kind === "chain_enqueue") {
          if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(a.chainId || "").trim()))
            errors.push(`CHAIN_ENQUEUE_BAD_CHAIN: ${who} — chain_enqueue.chainId = UUID цепочки (chain_list).`);
          if (blank(a.text) && blank(a.mediaUrl)) errors.push(`CHAIN_ENQUEUE_EMPTY: ${who} — chain_enqueue требует text или mediaUrl.`);
        }
        if (["add_tag", "remove_tag", "autoflow_add", "autoflow_remove"].includes(a.kind) && !TAG_RE.test(String(a.tag || "")))
          errors.push(`ACTION_BAD_TAG: ${who} — ${a.kind}.tag ∈ [a-z0-9_-]{1,64}.`);
        if (a.kind === "set_field" && !VAR_RE.test(String(a.key || "")))
          errors.push(`ACTION_BAD_KEY: ${who} — set_field.key ∈ [a-z_][a-z0-9_]{0,63}.`);
        if (["subscriber_webhook", "external_request"].includes(a.kind) && !isHttp(a.url))
          errors.push(`ACTION_BAD_URL: ${who} — ${a.kind}.url должен быть http(s)://.`);
        if (a.kind === "issue_invoice") {
          if (blank(a.connectionId)) errors.push(`YK_NO_CONNECTION: ${who} — нужен connectionId подключения ЮKassa (list_integrations).`);
          const amount = String(a.amount == null ? "" : a.amount);
          if (blank(amount)) errors.push(`YK_NO_AMOUNT: ${who} — нужна amount.`);
          else if (!amount.includes("{{")) {
            const n = Number(amount.trim().replace(",", "."));
            if (!Number.isFinite(n)) errors.push(`YK_BAD_AMOUNT: ${who} — amount должна быть числом.`);
            else if (n <= 0) errors.push(`YK_BAD_AMOUNT: ${who} — amount должна быть > 0.`);
          }
          if (blank(a.description)) errors.push(`YK_NO_DESC: ${who} — нужно description (за что платят).`);
          if (a.timeoutMinutes != null) {
            const t = Number(a.timeoutMinutes);
            if (!Number.isFinite(t) || t < 1 || t > 1440) errors.push(`YK_BAD_TIMEOUT: ${who} — timeoutMinutes ∈ [1, 1440].`);
          }
        }
        if (a.kind === "issue_stars_invoice") {
          // Зеркало GraphValidator.validateStarsInvoice: Telegram Stars (XTR), только Telegram-боты.
          const amount = String(a.amount == null ? "" : a.amount).trim();
          if (blank(amount)) errors.push(`STARS_NO_AMOUNT: ${who} — нужна amount (целое число звёзд).`);
          else if (!amount.includes("{{") && !(/^\d+$/.test(amount) && Number(amount) >= 1 && Number(amount) <= 10000))
            errors.push(`STARS_BAD_AMOUNT: ${who} — amount должна быть целым числом звёзд от 1 до 10000.`);
          if (blank(a.title)) errors.push(`STARS_NO_TITLE: ${who} — нужно title (название товара, до 32 знаков).`);
          else if (!String(a.title).includes("{{") && String(a.title).trim().length > 32)
            errors.push(`STARS_TITLE_TOO_LONG: ${who} — title не длиннее 32 символов.`);
          if (!blank(a.description) && !String(a.description).includes("{{") && String(a.description).trim().length > 255)
            errors.push(`STARS_DESC_TOO_LONG: ${who} — description не длиннее 255 символов.`);
          if (platform !== "TELEGRAM") errors.push(`STARS_TELEGRAM_ONLY: ${who} — оплата звёздами доступна только в Telegram-ботах.`);
          if (a.timeoutMinutes != null) {
            const t = Number(a.timeoutMinutes);
            if (!Number.isFinite(t) || t < 1 || t > 1440) errors.push(`YK_BAD_TIMEOUT: ${who} — timeoutMinutes ∈ [1, 1440].`);
          }
        }
        if (a.kind === "external_request") {
          // Имя переменной бэкенд не чистит: кривое имя запишется, а {{var.<имя>}} его не найдёт.
          for (const field of ["saveStatusTo", "saveBodyTo"]) {
            if (!blank(a[field]) && !VAR_RE.test(String(a[field])))
              errors.push(`ACTION_BAD_SAVE_TO: ${who} — ${field} «${a[field]}» ∈ [a-z_][a-z0-9_]{0,63}.`);
          }
          (Array.isArray(a.extract) ? a.extract : []).forEach((ex, j) => {
            if (blank(ex?.path) || blank(ex?.saveTo))
              errors.push(`ACTION_BAD_EXTRACT: ${who} — извлечение #${j + 1} требует path и saveTo.`);
            else if (!VAR_RE.test(String(ex.saveTo)))
              errors.push(`ACTION_BAD_SAVE_TO: ${who} — extract[${j}].saveTo ∈ [a-z_][a-z0-9_]{0,63}.`);
          });
          if (a.timeoutMs != null && (Number(a.timeoutMs) < 500 || Number(a.timeoutMs) > 30000))
            warns.push(`${who}: timeoutMs ${a.timeoutMs} будет прижат к диапазону 500…30000 мс.`);
        }
        if (a.kind === "call_scenario") {
          // Зеркало GraphValidator.validateScenarioCalls. Владение целью (сценарий этого же бота) проверит publish_graph.
          if (i !== c.actions.length - 1)
            errors.push(`CALL_SCENARIO_NOT_LAST: ${who} — переход в сценарий должен быть последним действием в блоке.`);
          if (a.mode != null && !["goto", "call"].includes(String(a.mode)))
            errors.push(`CALL_SCENARIO_BAD_MODE: ${who} — mode: «goto» (перейти) или «call» (вызвать и вернуться).`);
          (Array.isArray(a.variables) ? a.variables : []).forEach((v, j) => {
            const key = String(v?.key ?? "");
            if (!VAR_RE.test(key) || key.startsWith("_"))
              errors.push(`ACTION_BAD_KEY: ${who} — call_scenario.variables[${j}].key ∈ [a-z][a-z0-9_]{0,63} (служебные _* нельзя).`);
          });
          if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(a.graphId ?? "").trim()))
            errors.push(`CALL_SCENARIO_NO_TARGET: ${who} — нужен graphId сценария этого же бота (list_graphs).`);
          else if (g.id && String(a.graphId).trim().toLowerCase() === String(g.id).trim().toLowerCase())
            errors.push(`CALL_SCENARIO_SELF: ${who} — сценарий не может переходить сам в себя.`);
        }
        if (a.kind === "gsheets_send" && (!a.googleEmail || !a.spreadsheetId || !Array.isArray(a.cells) || a.cells.length === 0))
          errors.push(`ACTION_GSHEETS_INCOMPLETE: ${who} — gsheets_send требует googleEmail + spreadsheetId + непустой cells[] (Google-аккаунт подключается в вебе /bots, не через MCP).`);
        if (a.kind === "group_kick") {
          // «Выгнать или забанить» (зеркало GraphValidator.validateGroupKick)
          if (!blank(a.mode) && a.mode !== "kick" && a.mode !== "ban")
            errors.push(`GROUP_KICK_BAD_MODE: ${who} — group_kick.mode ∈ kick | ban.`);
          if (!blank(a.untilDays)) {
            const u = String(a.untilDays).trim();
            if (a.mode === "kick")
              errors.push(`GROUP_KICK_UNTIL_WITH_KICK: ${who} — untilDays в режиме kick не действует: человек может вернуться сразу.`);
            else if (!u.includes("{{")) {
              const d = Number(u.replace(",", "."));
              if (!(d >= 1 && d <= 366 && Number.isInteger(d))) errors.push(`GROUP_KICK_BAD_UNTIL: ${who} — untilDays: число дней от 1 до 366 (пусто = навсегда).`);
            }
          }
          if (!blank(a.chatId)) {
            const c = String(a.chatId).trim();
            if (!c.includes("{{") && !/^(-?\d{1,20}|@[A-Za-z0-9_]{4,64}|https:\/\/t\.me\/[A-Za-z0-9_]{4,64})$/.test(c))
              errors.push(`GROUP_KICK_BAD_CHAT: ${who} — chatId: числовой id, @username или шаблон {{var.*}}.`);
          }
        }
        if (a.kind === "send_email") {
          // «Отправить письмо» (TASK-4): один получатель — email не массив, список адресов сюда не идёт.
          if (blank(a.email)) errors.push(`ACTION_SEND_EMAIL_NO_RECIPIENT: ${who} — send_email требует email (адрес или {{var.*}}).`);
          else if (!String(a.email).includes("{{") && !EMAIL_RE.test(String(a.email).trim()))
            errors.push(`ACTION_SEND_EMAIL_BAD_EMAIL: ${who} — email «${a.email}» не похож на адрес.`);
          if (blank(a.text)) errors.push(`ACTION_SEND_EMAIL_NO_TEXT: ${who} — send_email требует text (текст письма).`);
          if (!blank(a.replyTo) && !String(a.replyTo).includes("{{") && !EMAIL_RE.test(String(a.replyTo).trim()))
            errors.push(`ACTION_SEND_EMAIL_BAD_REPLYTO: ${who} — replyTo «${a.replyTo}» не похож на адрес.`);
        }
      });
      break;
    }
    case "AI_REPLY": {
      if (String(c.mode) === "agent") {
        // Режим агента — отдельный набор ключей конфига, старые проверки (userPromptTemplate
        // и т.п.) к нему не относятся. Зеркало GraphValidator.validateAiAgent (Задача 12,
        // CARRY): обязано ловить то же самое, что и бэкенд, и не быть строже него.
        const outgoing = edges.filter((e) => e.sourceNodeId === n.id);
        const strict = boolConfig(c.strict, true);
        if (strict && blank(c.knowledgeBaseId)) {
          errors.push(`AGENT_NO_KNOWLEDGE_BASE: ${who} — в строгом режиме без базы знаний агент ответит «не знаю» на всё.`);
        }
        if (Array.isArray(c.actions)) {
          const seenIds = new Set();
          for (const a of c.actions) {
            if (!a) continue;
            const id = a.id == null ? null : String(a.id);
            const title = a.title == null ? null : String(a.title);
            // Битую запись (пустой id ИЛИ title) рантайм пропускает целиком — ругаться на
            // её ребро/дубль было бы ложной ошибкой (зеркало FlowExecutor.agentActions).
            if (blank(id) || blank(title)) continue;
            if (seenIds.has(id)) {
              errors.push(`AGENT_DUPLICATE_ACTION_ID: ${who} — действие с id '${id}' повторяется — выбор модели станет недетерминированным.`);
              continue;
            }
            seenIds.add(id);
            if (!outgoing.some((e) => e.sourceHandle === `action_${id}`)) {
              errors.push(`AGENT_ACTION_NOT_CONNECTED: ${who} — действие '${id}' не подключено к ветке — модель может его выбрать, а идти будет некуда.`);
            }
          }
        }
        const prompt = String(c.systemPrompt || "");
        if (prompt.length > 30000) {
          errors.push(`AGENT_PROMPT_TOO_LONG: ${who} — инструкция агента длиннее 30 000 символов.`);
        } else if (prompt.length > 10000) {
          // Мягкий порог — только warn: у MCP-сборщика нет инспектора, где владелец увидел бы
          // это предупреждение живьём (веб-редактор красит счётчик символов сам).
          warns.push(`${who}: инструкция агента длиннее 10 000 символов — модель хуже держит середину, и каждый ответ дороже.`);
        }
        if (Array.isArray(c.extract)) {
          const seenVars = new Set();
          for (const f of c.extract) {
            // Зеркало GraphValidator:1070 (!(o instanceof Map) → continue): элемент не объектом
            // (строка, число, массив) рантайм молча пропускает — публикация проходит; ругаться
            // на него было бы строже бэка (M4, фикс-раунд 1).
            if (!f || typeof f !== "object" || Array.isArray(f)) continue;
            const variable = f.variable == null ? null : String(f.variable);
            const description = f.description == null ? null : String(f.description);
            const problems = [];
            if (!variable || !VAR_RE.test(variable)) problems.push("имя переменной должно соответствовать [a-z_][a-z0-9_]{0,63}");
            if (blank(description)) problems.push("описание не должно быть пустым");
            if (variable === "ai_summary") problems.push("имя 'ai_summary' занято сводкой агента");
            if (variable && seenVars.has(variable)) problems.push("имя переменной повторяется");
            if (variable) seenVars.add(variable);
            if (problems.length) {
              errors.push(`AGENT_BAD_EXTRACT: ${who} — поле извлечения${variable ? ` '${variable}'` : ""}: ${problems.join("; ")}.`);
            }
          }
        }
        // Ветка "не знаю" не подключена — предупреждение, но только для узла, достижимого от
        // триггера (зеркало GraphValidator.draftWarnings:394-402): `reach` считается позже общего
        // per-node прохода, поэтому сама проверка — в отдельном проходе ниже.
      } else {
        if (blank(c.userPromptTemplate)) errors.push(`AI_NO_PROMPT: ${who} — нужен userPromptTemplate.`);
        if (typeof c.temperature === "number" && (c.temperature < 0 || c.temperature > 2)) errors.push(`AI_BAD_TEMPERATURE: ${who} — temperature ∈ [0.0, 2.0].`);
        if (c.sendToUser !== true && blank(c.saveTo)) errors.push(`AI_NO_OUTPUT: ${who} — нужен sendToUser:true или saveTo.`);
      }
      break;
    }
    case "PAYMENT_LINK": {
      const u = String(c.paymentUrl || "");
      if (blank(u)) errors.push(`PAY_NO_URL: ${who} — нужен paymentUrl.`);
      else if (!isHttp(u) && !u.startsWith("{{")) errors.push(`PAY_BAD_SCHEME: ${who} — paymentUrl = http(s):// или {{var.x}}.`);
      break;
    }
    case "YOOKASSA_PAYMENT": {
      // Зеркало GraphValidator.validateYooKassaPayment(): без кассы платёж создать нечем,
      // и раньше это вылезало только в рантайме — перед клиентом, на шаге оплаты.
      if (blank(c.connectionId)) {
        errors.push(`YK_NO_CONNECTION: ${who} — нужен connectionId подключения ЮKassa (list_integrations).`);
      }
      const amount = String(c.amount == null ? "" : c.amount);
      if (blank(amount)) {
        errors.push(`YK_NO_AMOUNT: ${who} — нужна amount.`);
      } else if (!amount.includes("{{")) {
        const n = Number(amount.trim().replace(",", "."));
        if (!Number.isFinite(n)) errors.push(`YK_BAD_AMOUNT: ${who} — amount должна быть числом.`);
        else if (n <= 0) errors.push(`YK_BAD_AMOUNT: ${who} — amount должна быть > 0.`);
      }
      if (blank(c.description)) errors.push(`YK_NO_DESC: ${who} — нужно description (за что платят).`);
      if (c.timeoutMinutes != null) {
        const t = Number(c.timeoutMinutes);
        if (!Number.isFinite(t) || t < 1 || t > 1440) {
          errors.push(`YK_BAD_TIMEOUT: ${who} — timeoutMinutes ∈ [1, 1440].`);
        }
      }
      break;
    }
    // TRIGGER_PAYMENT намеренно без проверок: отсутствие фильтров (minAmount /
    // descriptionContains) — рискованно, но для бэкенда это валидный граф. Ругаться здесь
    // строже, чем GraphValidator, значит расходиться с сервером: сценарий падал бы у
    // сборщика и публиковался бы вручную. Риск описан в schema.md.
  }
}

// --- достижимость от триггеров ---
const adj = {};
for (const e of edges) (adj[e.sourceNodeId] = adj[e.sourceNodeId] || []).push(e.targetNodeId);
const reach = new Set();
const stack = triggers.map((t) => t.id);
while (stack.length) { const x = stack.pop(); if (reach.has(x)) continue; reach.add(x); (adj[x] || []).forEach((y) => stack.push(y)); }
for (const n of nodes) {
  if (String(n.type).startsWith("TRIGGER") || n.type === "BROADCAST_FILTER") continue;
  if (!reach.has(n.id)) errors.push(`Недостижимый узел от триггера: «${n.config?._title || n.id}» (${n.type}).`);
}

// AI-агент: ветка "не знаю" не подключена — предупреждение, зеркало GraphValidator.draftWarnings
// (394-402): только для узла, реально достижимого от триггера (`reach` посчитан только что выше).
for (const n of nodes) {
  const c = n.config || {};
  if (n.type !== "AI_REPLY" || String(c.mode) !== "agent" || !reach.has(n.id)) continue;
  const hasUnknownEdge = edges.some((e) => e.sourceNodeId === n.id && e.sourceHandle === "unknown");
  if (!hasUnknownEdge) {
    const who = `«${c._title || n.id}» (${n.type})`;
    warns.push(`AGENT_UNKNOWN_NOT_CONNECTED: ${who} — ветка «не знаю» не подключена — диалог упрётся в тупик там, где нужен человек.`);
  }
}

// --- синхронные циклы (цикл без DELAY/ASK_QUESTION/SCHEDULE = ошибка) ---
const waitTypes = new Set(["ASK_QUESTION", "DELAY", "SCHEDULE"]);
const typeById = Object.fromEntries(nodes.map((n) => [n.id, n.type]));
const color = {}; // 0=white,1=gray,2=black
function dfs(u, pathHasWaitAtEdgeInto) {
  color[u] = 1;
  for (const v of adj[u] || []) {
    if (color[v] === 1) {
      // нашли цикл u->...->v; ок только если в цикле есть wait-узел
      // упрощённо: если ни u, ни v не wait — предупредим как потенциальный синхронный цикл
      if (!waitTypes.has(typeById[u]) && !waitTypes.has(typeById[v]))
        warns.push(`Возможный синхронный цикл рядом с ${v} — убедись, что в петле есть DELAY/ASK_QUESTION/SCHEDULE.`);
    } else if (color[v] !== 2) {
      dfs(v);
    }
  }
  color[u] = 2;
}
for (const n of nodes) if (!color[n.id]) dfs(n.id);

// ============================================================
// --- IG-специфические проверки (только для INSTAGRAM) ---
// Зеркало GraphValidator.platformErrors() (Java).
// IG_ALLOWED_NODES: TRIGGER_IG_COMMENT, TRIGGER_IG_DM, TRIGGER_IG_STORY_REPLY,
//   TRIGGER_IG_STORY_MENTION, SEND_MESSAGE, SEND_PHOTO, BRANCH, CONDITION,
//   SET_VARIABLE, ADD_TAG, REMOVE_TAG, FORMULA, ASK_QUESTION, DELAY, END,
//   SWITCH, STOP_AND_ERROR, RANDOM, RANDOM_TEXT.
// IG_ALLOWED_INPUT_KINDS: TEXT, EMAIL, PHONE, NUMBER, CONTACT (CONTACT деградирует в ручной ввод номера — кнопки в IG нет).
// IG_MAX_DELAY_SECONDS: 86400 (24 часа).
// ============================================================

if (platform === "INSTAGRAM") {
  const IG_ALLOWED_NODES = new Set([
    "TRIGGER_IG_COMMENT", "TRIGGER_IG_DM",
    "TRIGGER_IG_STORY_REPLY", "TRIGGER_IG_STORY_MENTION",
    "SEND_MESSAGE", "SEND_PHOTO",
    "BRANCH", "CONDITION", "SET_VARIABLE",
    "ADD_TAG", "REMOVE_TAG", "FORMULA",
    "ASK_QUESTION", "DELAY", "END",
    "SWITCH", "STOP_AND_ERROR",
    "RANDOM", "RANDOM_TEXT",
  ]);
  const IG_ALLOWED_INPUT_KINDS = new Set(["TEXT", "EMAIL", "PHONE", "NUMBER", "CONTACT"]);
  const IG_MAX_DELAY_SEC = 86400; // 24h messaging window

  function igDelaySeconds(c) {
    // Зеркало GraphValidator.igDelaySeconds():
    // только FIXED считаем конкретно; TOMORROW/UNTIL — всегда > 24h (Long.MAX_VALUE)
    if (!c || c.kind !== "FIXED") return Infinity;
    // legacy: durationSec
    if (typeof c.durationSec === "number") return c.durationSec;
    // new format: duration + unit
    if (typeof c.duration === "number") {
      const u = String(c.unit || "");
      if (u === "MINUTES") return c.duration * 60;
      if (u === "HOURS")   return c.duration * 3600;
      if (u === "DAYS")    return c.duration * 86400;
      return c.duration; // assume seconds
    }
    return Infinity; // malformed FIXED — treat as unbounded (block it)
  }

  // Достижимость от триггеров-комментариев: «Ответ в комментарии» (igReplyChannel="comment")
  // имеет смысл только в сценарии, запускаемом комментарием (иначе отвечать в комментарии некуда).
  const reachFromComment = new Set();
  {
    const st = nodes.filter((n) => n.type === "TRIGGER_IG_COMMENT").map((n) => n.id);
    while (st.length) { const x = st.pop(); if (reachFromComment.has(x)) continue; reachFromComment.add(x); (adj[x] || []).forEach((y) => st.push(y)); }
  }

  for (const n of nodes) {
    const type = n.type;
    const c = n.config || {};
    const who = `«${c._title || n.id}» (${type})`;
    if (!type) continue;

    // 1) Проверка allowlist
    if (!IG_ALLOWED_NODES.has(type)) {
      errors.push(`IG_NODE_UNSUPPORTED: ${who} — узел «${type}» недоступен для Instagram-бота`);
      continue; // дальнейшие проверки для этого узла бессмысленны
    }

    // 2) ASK_QUESTION: inputKind должен быть из IG_ALLOWED_INPUT_KINDS
    if (type === "ASK_QUESTION") {
      const kind = c.inputKind;
      if (kind != null && !IG_ALLOWED_INPUT_KINDS.has(String(kind).toUpperCase())) {
        errors.push(`IG_INPUT_UNSUPPORTED: ${who} — В Instagram нельзя запросить «${kind}» — только TEXT/EMAIL/PHONE/NUMBER/CONTACT (CONTACT = ручной ввод номера)`);
      }
    }

    // 3) DELAY: не более 24h (только для FIXED; TOMORROW/UNTIL всегда > 24h)
    if (type === "DELAY") {
      const sec = igDelaySeconds(c);
      if (sec > IG_MAX_DELAY_SEC) {
        errors.push(`IG_DELAY_OVER_24H: ${who} — задержка больше 24ч недопустима для Instagram (24-часовое окно доставки)`);
      }
    }

    // 4) «Ответ в комментарии» только в сценарии с триггером-комментарием
    if ((type === "SEND_MESSAGE" || type === "SEND_PHOTO" || type === "RANDOM_TEXT")
        && String(c.igReplyChannel) === "comment" && !reachFromComment.has(n.id)) {
      errors.push(`IG_COMMENT_REPLY_NO_COMMENT_TRIGGER: ${who} — «Ответ в комментарии» доступен только если шаг запускается триггером «Комментарий»; выбери «Личное сообщение» (igReplyChannel:"dm") или подключи шаг к TRIGGER_IG_COMMENT`);
    }

    // 4) TRIGGER_IG_STORY_MENTION: keywords игнорируется — текста упоминания нет
    if (type === "TRIGGER_IG_STORY_MENTION" && !blank(c.keywords)) {
      warns.push(`${who}: TRIGGER_IG_STORY_MENTION не фильтруется по ключевым словам (у упоминания нет текста) — keywords игнорируется`);
    }
  }
}

// --- отчёт ---
const byType = {};
nodes.forEach((n) => (byType[n.type] = (byType[n.type] || 0) + 1));
console.log(`Платформа: ${platform}`);
console.log(`Граф: ${nodes.length} узлов, ${edges.length} рёбер, ${triggers.length} триггеров`);
console.log(`Типы: ${JSON.stringify(byType)}`);
if (warns.length) { console.log(`\n⚠️  Предупреждения (${warns.length}):`); warns.forEach((w) => console.log("  • " + w)); }
if (errors.length) {
  console.log(`\n❌ Ошибки (${errors.length}) — публикация не пройдёт:`);
  errors.forEach((e) => console.log("  • " + e));
  process.exit(1);
}
console.log("\n✅ Валидация пройдена — граф готов к заливке/публикации.");
