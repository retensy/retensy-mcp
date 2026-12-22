// Политика удалённого (HTTP) режима: аннотации инструментов, профили (/mcp, /mcp/sites, ...) и мягкий фильтр по правам токена.
// Чистые функции без состояния и без обращения к сети. Проверка прав настоящая на бэкенде (PatAuthFilter);
// здесь только то, чтобы клиент не видел заведомо недоступное и мог отличить чтение от записи (ChatGPT спрашивает
// подтверждение на каждый инструмент без readOnlyHint).

// ---- Аннотации ----

/** Читающие инструменты, которые не угадать по имени. */
const READ_EXPLICIT = new Set([
  "dry_run", "analytics_ask", "faq_suggestions", "audience_export", "bot_users_export", "site_leads_export",
  "consents_export", "catalog_export", "reels_export", "site_lead_file_download", "delivery_calc", "delivery_track",
  "product_help", "preset_list", "webhook_requests", "web_widget_snippet", "ab_results", "utm_sources", "source_revenue",
  "unsubscribe_reasons", "publications_usage", "storage_usage", "dialog_search", "audience_search", "integration_status",
  "bot_runs", "scenario_runs", "bot_user_runs", "bot_user_get", "dialog_messages", "integration_calls",
]);
/** Имена, которые похожи на чтение, но меняют данные. */
const WRITE_OVERRIDE = new Set(["order_status", "site_lead_status", "integration_test", "http_test", "agent_tool_test",
  "agent_tests_run", "broadcast_test", "support_ask", "support_call_human", "dialog_remember"]);
const READ_PREFIX_RX = /^(list|get|search|find|read|check|validate|describe|show|fetch)_/;
const READ_SUFFIX_RX = /_(list|get|search|status|stats|preview|schema|catalog|templates|health|runs|results|usage|fields|segments|messages|snippet|analytics|history|versions|timeseries|summary|overview|quota|readiness|checklist|calls|requests|assignees|unread|recent|slots|seats|docs|structure|texts|insights|latest|info|report|metrics|sources|revenue|reasons|pipelines|accounts|connections|validate|check|calc|track|presets|readiness|categories|channels|events|files|links|users)$/;

/** Необратимое или внешне заметное: удаление, возврат, отмена, остановка, отправка людям, оплата, смена секретов. */
const DESTRUCTIVE_TOKEN_RX = /(^|_)(delete|remove|revoke|refund|refunds_retry|cancel|reject|rollback|purge|reset|disconnect|unpublish|stop|kill|send|post|undo|abandon|clear|rotate|change|purchase|reply)(_|$)/;
const DESTRUCTIVE_EXCLUDE = new Set(["broadcast_send_test", "order_refunds", "order_refund_abandon_list",
  // черновики настроек/шаблонов SMS: имя начинается с send_, но ничего не отправляют
  "send_templates_save", "send_settings_set"]);
const OPEN_WORLD_RX = /(^vk_|channel_post|http_test|broadcast_send|dialog_reply|integration|^connect_|amocrm|bitrix|sendpulse|whatsapp|avito|telemost|zoom|^social_|marketplace|yandex|gsheets|email|metrika|^kb_add_site|migration|bothelp|upload_file|site_upload_asset|reels_|tg_business)/;

export function isReadOnlyName(name) {
  if (WRITE_OVERRIDE.has(name)) return false;
  if (READ_EXPLICIT.has(name)) return true;
  return READ_PREFIX_RX.test(name) || READ_SUFFIX_RX.test(name);
}

export function isDestructiveName(name) {
  if (DESTRUCTIVE_EXCLUDE.has(name)) return false;
  return DESTRUCTIVE_TOKEN_RX.test(name);
}

export function humanTitle(name) {
  const s = String(name).replace(/_/g, " ").trim();
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

/**
 * Копия инструмента с полными аннотациями. Уже заданное сервером (destructiveHint у requiresConfirmation) не ослабляется:
 * destructiveHint только повышается. Читающий инструмент не бывает destructive.
 */
export function annotate(tool) {
  const prev = tool.annotations && typeof tool.annotations === "object" ? tool.annotations : {};
  const readOnly = prev.readOnlyHint === true || (prev.readOnlyHint === undefined && prev.destructiveHint !== true && isReadOnlyName(tool.name));
  const destructive = !readOnly && (prev.destructiveHint === true || isDestructiveName(tool.name));
  const title = typeof tool.title === "string" && tool.title ? tool.title : humanTitle(tool.name);
  return {
    ...tool,
    title,
    annotations: {
      ...prev,
      title,
      readOnlyHint: readOnly,
      destructiveHint: destructive,
      idempotentHint: prev.idempotentHint ?? readOnly,
      openWorldHint: prev.openWorldHint ?? OPEN_WORLD_RX.test(tool.name),
    },
  };
}

// ---- Права токена ----

const BROADCAST_RX = /^(broadcast_(send|send_now|ab_send|recurring|follow_up|group|copy|duplicate)|dialog_reply|channel_post|vk_post|social_post_create|whatsapp_|send_to_phone|messenger_account_test|avito_message_send|sendpulse_send_email|idea_moderate)/;
const BILLING_RX = /^(ai_pack_purchase|stars_|commerce_yookassa|order_refund)/;
const SITES_RX = /^(site_|article_|vk_landing|shop_|catalog_|promo_|event_|booking_calendar_site|ticket|web_widget|ai_widget)/;
const CRM_RX = /^(audience_|bot_user|bot_users|dialog_|clients_|leads_|booking_|quick_reply|operator_|consent)/;

/** Какое право нужно на запись этому инструменту (грубо, по имени). */
export function requiredScope(tool) {
  const n = tool.name;
  if (BILLING_RX.test(n)) return "billing";
  if (BROADCAST_RX.test(n)) return "broadcast";
  if (tool.annotations?.destructiveHint === true && /(delete|remove|revoke|export|reset)/.test(n)) return "destructive";
  if (SITES_RX.test(n)) return "write:sites";
  if (CRM_RX.test(n)) return "crm";
  return "write:bots";
}

/**
 * Скрыть инструменты, на которые у токена заведомо нет прав. scopes == null (сервер их не отдал) — ничего не скрываем,
 * решает бэкенд. Вход — уже annotate()-нутые инструменты.
 */
export function filterByScopes(tools, scopes) {
  if (!Array.isArray(scopes)) return tools;
  const have = new Set(scopes);
  return tools.filter((t) => t.annotations?.readOnlyHint === true || have.has(requiredScope(t)));
}

// ---- Профили ----

/** Ядро: 25-40 инструментов для общего агента (боты, сценарии, рассылки на чтение и черновики, аудитория, диалоги, аналитика). */
export const CORE_TOOLS = [
  "list_bots", "bot_get", "bot_health", "bot_stop", "bot_resume",
  "list_graphs", "get_graph", "create_graph", "update_graph", "patch_graph", "dry_run", "graph_validate",
  "publish_graph", "unpublish_graph", "graph_versions_list", "graph_analytics", "list_templates", "create_graph_from_template",
  "scenario_list", "scenario_get",
  "broadcast_list", "broadcast_get", "broadcast_preview", "broadcast_drafts", "broadcast_draft_save",
  "audience_search", "audience_fields", "audience_segments", "audience_tag_edit",
  "dialog_recent", "dialog_unread", "dialog_messages", "dialog_search", "dialog_reply", "bot_user_get",
  "bot_subscriber_analytics", "scenario_timeseries", "analytics_ask", "funnel_report",
];
/** Нужны в любом профиле, чтобы узнать id бота/файла. */
const BASE_TOOLS = ["list_bots", "bot_get", "list_files", "upload_file", "media_list"];

const SITES_GROUP_RX = /^(site_|article_|vk_landing|web_widget|booking_|event_|redirects_|yandex_maps)/;
const SHOP_GROUP_RX = /^(shop_|catalog_|order_|promo_|delivery_|commerce_|ticket|stars_|payment_reminder|marketplace_|invoice|abandoned|leads_|transfer_)/;
const AGENTS_GROUP_RX = /^(agent_|kb_|faq_|ai_widget|unmatched_reply|ai_pack|ab_)/;

export const PROFILE_NAMES = ["core", "sites", "shop", "agents", "all"];
const PATH_TO_PROFILE = { "/mcp": "core", "/mcp/sites": "sites", "/mcp/shop": "shop", "/mcp/agents": "agents", "/mcp/all": "all" };

export function profileForPath(pathname) {
  return PATH_TO_PROFILE[String(pathname).replace(/\/+$/, "") || "/"] || null;
}

const CORE_SET = new Set(CORE_TOOLS);
const BASE_SET = new Set(BASE_TOOLS);

export function inProfile(profile, name) {
  switch (profile) {
    case "all": return true;
    case "core": return CORE_SET.has(name);
    case "sites": return BASE_SET.has(name) || SITES_GROUP_RX.test(name);
    case "shop": return BASE_SET.has(name) || SHOP_GROUP_RX.test(name);
    case "agents": return BASE_SET.has(name) || AGENTS_GROUP_RX.test(name);
    default: return false;
  }
}

/** Всегда скрыты в remote: управление локальной установкой. */
export const REMOTE_BLOCKED = new Set(["setup", "set_token", "account_add", "account_list", "account_remove"]);
