#!/usr/bin/env node
// Инструменты скидок и промокодов на тариф приходят из каталога сервера (без релиза npm): проверяем, что их
// описания проходят валидацию каталога и не перекрывают локальные promo_* (промокоды магазина - другая сущность).

import { mergeTools, validCatalogTool } from "../src/catalog.mjs";

let failed = 0;
const check = (name, cond) => { console.log(`  ${cond ? "ok" : "FAIL"}  ${name}`); if (!cond) failed++; };
const obj = (properties = {}, required = []) => ({ type: "object", properties, required });

const server = [
  { name: "billing_discount", description: "Скидка на оплату тарифа платформы", inputSchema: obj({ planId: { type: "string" }, period: { type: "string" }, promoCode: { type: "string" } }) },
  { name: "plan_checkout", description: "ЭТО ПЛАТЁЖ. Оплатить тариф платформы", inputSchema: obj({ planId: { type: "string" }, method: { type: "string", enum: ["card", "sbp", "crypto", "balance"] }, autoRenew: { type: "string", enum: ["true", "false"] } }, ["planId", "method", "autoRenew"]) },
  { name: "billing_promo_list", description: "Только владелец: промокоды на тарифы", inputSchema: obj({ search: { type: "string" } }) },
  { name: "billing_promo_create", description: "Только владелец: создать промокод на тарифы", inputSchema: obj({ code: { type: "string" }, kind: { type: "string", enum: ["PERCENT", "FIXED"] }, value: { type: "number" }, planIds: { type: "array", items: { type: "string" } } }, ["code", "kind", "value"]) },
  { name: "billing_promo_toggle", description: "Только владелец: включить или выключить промокод", inputSchema: obj({ id: { type: "string" }, active: { type: "boolean" } }, ["id", "active"]) },
];
for (const t of server) check(`${t.name}: описание проходит валидацию каталога`, validCatalogTool(t));

// Апгрейд тарифа: описание с тремя режимами длиннее 2 КБ, оно не должно выпадать из tools/list.
const upgrade = [
  { name: "billing_upgrade_quote", description: "options: CONVERT, DIFF, FULL. ".padEnd(1100, "я"), inputSchema: obj({ planId: { type: "string" } }, ["planId"]) },
  { name: "billing_upgrade_start", description: "ЭТО ПЛАТЁЖ. Только после согласия человека.", inputSchema: obj({ planId: { type: "string" }, method: { type: "string" }, mode: { type: "string" }, confirmedDays: { type: "string" } }, ["planId", "method"]) },
];
const up = mergeTools([], upgrade);
check("billing_upgrade_quote с длинным описанием не отброшен", up.some((t) => t.name === "billing_upgrade_quote"));
check("billing_upgrade_start: mode и confirmedDays в схеме, mode не обязателен",
  ["mode", "confirmedDays"].every((k) => up[1]?.inputSchema.properties[k]) && !up[1].inputSchema.required.includes("mode"));

const local = [{ name: "promo_create", description: "промокод магазина", inputSchema: obj() }];
const merged = mergeTools(local, server);
check("новые инструменты появляются в tools/list", server.every((t) => merged.some((m) => m.name === t.name)));
check("промокод магазина не перекрыт", merged.find((t) => t.name === "promo_create").description === "промокод магазина");

if (failed) { console.log(`\n${failed} FAILED`); process.exit(1); }
console.log("\nbilling-promo-catalog: all passed");
