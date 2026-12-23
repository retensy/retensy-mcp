#!/usr/bin/env node
// Smoke-тест MCP-сервера: запускает src/index.mjs, шлёт initialize + tools/list
// по stdio и проверяет ответы. Выход 0 — ок, 1 — провал. Используется в CI.

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const child = spawn(process.execPath, [join(root, "src", "index.mjs")], {
  env: { ...process.env, RETENSY_MCP_TOKEN: "zmcp_smoke", RETENSY_MCP_CATALOG: "off" },
  stdio: ["pipe", "pipe", "inherit"],
});

const got = {};
const timer = setTimeout(() => fail("timeout (нет ответов за 2 мин)"), 120_000);

const rl = createInterface({ input: child.stdout });
rl.on("line", (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m && m.id != null) got[m.id] = m;
  if (got[1] && got[2]) finish();
});

function finish() {
  clearTimeout(timer);
  const init = got[1];
  const tl = got[2];
  const tools = tl?.result?.tools;
  const toolNames = Array.isArray(tools) ? tools.map((t) => t.name) : [];
  const ok =
    init?.result?.serverInfo?.name === "retensy-mcp" &&
    Array.isArray(tools) &&
    tools.length === 354 && // 354: 353 + booking_waitlist; 353: 347 + 6 idea_* (доска идей и багов); 347: 344 + instagram_invite_create/list/revoke; 344: 342 + catalog_category_delete, catalog_category_merge; 342: 340 (фактически на master) + booking_result, booking_export; 338: 337 + grow_research_refine (обсуждение слов до запуска); 337: 321 + 16 (grow_memory*, reels_teardown/script, grow_folder*, grow_team*); 321: 309 + reels_keywords + 12 grow_* (research, library, collections, trends, quota) - reels_watch_subscribe; 309: 302 + 7 (booking_calendar_site/_link, event_seating_get/set, event_seats, event_site/_link); 302: 301 + service_balances (балансы сервисов, админам); 301: 297 + 4 social_* (публикация видео в YouTube/TikTok/Instagram); 297: 287 + 10 reels_* (подборки Instagram Reels, мониторинг); 287: 286 + site_revision_diff (сравнение версии сайта с черновиком); 286: 284 + site_leads_bulk_delete, site_lead_retention_set; 284: 288 - 4 article_* (бэкенд-контроллер статей удалён); 288: 285 + ai_widget_get/enable/external; 285: 284 + 1 commerce_limits (лимиты магазинов/товаров/заявок и срок хранения); 284: 281 + 3 support_status/support_ask/support_call_human (поддержка Retensy); 281: 273 + 8 marketplace_* (отзывы и вопросы Wildberries); 273: 270 + 3 shop_avito_get/set/status; 270: 266 + 4 shop_list/shop_create/shop_link_site/shop_link_bot (несколько магазинов); 266: 261 + 5 shop_carriers_get/set, shop_shipment_create/refresh/label (службы доставки); 261: 257 + 4 site_lead_retry/site_leads_retry/site_lead_comment/site_lead_assign (мини-CRM заявок); 257: 256 + publish_check (проверка перед публикацией); 256: 253 + 3 broadcast_ab_send/results/winner (A/B рассылки); 253: 252 + broadcast_follow_up; 252: 250 + 2 dialog_assignees/dialog_assign; 250: 247 + 3 quick_reply_list/save/delete (шаблоны ответов оператора); 247: 246 + 1 storage_usage (хранилище по разделам); 246: 245 + 1 shop_seller_checklist (B2B iteration 3); 245: 220 + 25 shop B2B (src/shop-b2b.mjs); 220: после снятия answers_list (было 221); 220 = 219 + 1: node_types_pick; 216 + 4: node_types_list, node_type_schema, integrations_for_spec, graph_structure; 213 + 2: zaytsv_migration_preview/commit; 210 + 3: graph_build_from_spec, graph_edit, dialog_recent; 209 + 1: funnel_report; 208 + 1: instagram_status; 205 + 3: account_add, account_list, account_remove; 197 + 8: event_list/get/create/update, ticket_type_upsert, tickets_list, ticket_checkin, ticket_cancel; 194 + 3: catalog_item_upsert (локально: фото и категории), catalog_category_list/upsert; 188 + 6: bot_access, preset_list/save/delete, webhook_requests, http_test; 186 + 2: bot_health, unsubscribe_reasons; 184 + 2: analytics_ask, faq_suggestions; 183 + 1: broadcast_undo; 182 + 1: source_revenue; 180 + 2: agent_tests_run, agent_tests_list (проверка ИИ-клиентами); 179 + 1: agent_tool_calls; 176 + 3: audience_segments, bot_delivery_window, broadcast_test (quiet hours / saved segments / test send); 174 + 2: graph_versions_list/graph_version_rollback (история версий) = 167 (master) + 5: vk_landing_list/get/create/update/delete (Направление B, VK Mini App-лендинги) + 1: chain_create_draft (POST /api/bots/chains/draft) + 1: unpublish_graph (дополнительные сценарии)
    new Set(toolNames).size === toolNames.length &&
    toolNames.includes("list_channels") &&
    toolNames.includes("list_integrations") &&
    toolNames.includes("edit_graph_live") &&
    toolNames.includes("copy_graph") &&
    toolNames.includes("patch_graph") &&
    toolNames.includes("upload_file") &&
    ["site_list", "site_create", "site_get", "site_schema", "site_edit", "site_publish", "site_upload_asset", "site_leads", "site_rollback", "site_domains", "site_lead_settings", "site_templates",
      "create_bot", "bot_stop", "bot_resume", "connect_integration", "disconnect_integration",
      "integration_catalog", "integration_status", "integration_test", "channel_post",
      "broadcast_list", "broadcast_get", "broadcast_preview", "broadcast_send", "broadcast_cancel",
      "broadcast_recurring", "broadcast_drafts", "broadcast_duplicate",
      "agent_list", "agent_get", "agent_create", "agent_update", "agent_publish", "agent_health",
      "agent_test_chat", "kb_docs", "kb_add_qa", "kb_add_text", "kb_add_site", "kb_reindex", "agent_unanswered", "agent_tests_run", "agent_tests_list",
      "audience_fields", "audience_search", "audience_tag_edit", "audience_variable_edit", "audience_export",
      "dialog_search", "publications_usage", "vk_status", "vk_connect", "vk_disconnect", "vk_post",
      "migration_presets", "migration_preview", "migration_commit", "zaytsv_migration_preview", "zaytsv_migration_commit", "broadcast_group",
      "booking_confirm", "booking_reject", "booking_result", "booking_export", "booking_waitlist",
      "scenario_list", "scenario_create", "scenario_get", "scenario_update_source", "scenario_publish", "scenario_rotate_secret",
      "agent_api_key_create", "agent_api_key_list", "agent_api_key_revoke", "ai_packs", "ai_pack_purchase",
      "vk_landing_list", "vk_landing_get", "vk_landing_create", "vk_landing_update", "vk_landing_delete"]
      .every((n) => toolNames.includes(n));
  child.kill();
  if (!ok) {
    console.error("SMOKE FAIL:", JSON.stringify({ init, tl }, null, 2));
    process.exit(1);
  }
  console.log(`smoke OK: initialize=${init.result.serverInfo.name} v${init.result.serverInfo.version}, tools=${tools.length}, list_channels=${toolNames.includes("list_channels")}`);
  process.exit(0);
}

function fail(reason) {
  console.error("SMOKE FAIL:", reason);
  child.kill();
  process.exit(1);
}

child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
