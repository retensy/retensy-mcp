#!/usr/bin/env node
/**
 * booking_calendar_site/_link, event_site/_link, event_seating_get/set, event_seats и prepayment календаря:
 * правильные методы, пути и тела запросов (API подменяется локальным сервером). Выход 0 — ок, 1 — провал.
 */
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const seen = [];
const srv = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    const body = raw ? JSON.parse(raw) : null;
    seen.push({ method: req.method, url: req.url, body });
    res.writeHead(200, { "Content-Type": "application/json" });
    if (req.method === "GET" && /\/booking\/calendars\/[0-9a-f-]{36}$/.test(req.url)) res.end(JSON.stringify({ id: "c", name: "Cal", zone: "Europe/Moscow", slug: "cal" }));
    else res.end(JSON.stringify({ ok: true }));
  });
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));

const home = fs.mkdtempSync(join(os.tmpdir(), "retensy-mcp-evsite-"));
const child = spawn(process.execPath, [join(root, "src", "index.mjs")], {
  env: { RETENSY_MCP_CATALOG: "off",
    ...process.env, HOME: home, USERPROFILE: home,
    RETENSY_BASE_URL: `http://127.0.0.1:${srv.address().port}`,
    RETENSY_MCP_TOKEN: "zmcp_test_evsite", RETENSY_MCP_TELEMETRY: "off", RETENSY_MCP_AUTOUPDATE: "0",
  },
  stdio: ["pipe", "pipe", "ignore"],
});
const waiting = new Map();
createInterface({ input: child.stdout }).on("line", (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  waiting.get(m?.id)?.(m);
});
const call = (id, name, args) => {
  const reply = new Promise((resolve) => waiting.set(id, resolve));
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }) + "\n");
  return Promise.race([reply, new Promise((r) => setTimeout(() => r(null), 8000))]);
};

const CAL = "11111111-2222-3333-4444-555555555555";
const r1 = await call(1, "booking_calendar_site", { calendarId: CAL });
const r2 = await call(2, "booking_calendar_site_link", { calendarId: CAL, siteId: "s1" });
const r3 = await call(3, "event_site", { eventId: "ev1" });
const r4 = await call(4, "event_site_link", { eventId: "ev1", siteId: "s2" });
const r5 = await call(5, "event_seating_get", { eventId: "ev1" });
const r6 = await call(6, "event_seats", { eventId: "ev1" });
const SEAT = { mode: "seated", zones: [{ id: "vip", name: "VIP", price: 1500, color: "#ff0000" }], rows: [{ label: "A", seats: 10, zoneId: "vip", gap: [5] }] };
const r7 = await call(7, "event_seating_set", { eventId: "ev1", ...SEAT });
const r8 = await call(8, "booking_calendar_update", { calendarId: CAL, prepayment: { enabled: true, amount: 500 } });
const r9 = await call(9, "booking_calendar_update", { calendarId: CAL, prepayment: { enabled: true, amount: 0 } });
const r10 = await call(10, "booking_calendar_site", { calendarId: "bad" });
child.kill();
srv.close();
try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* windows lock */ }

const find = (m, u) => seen.find((s) => s.method === m && s.url === u);
const put = seen.find((s) => s.method === "PUT" && s.url === `/api/bots/booking/calendars/${CAL}`);
const checks = [
  ["booking_calendar_site: POST .../site", find("POST", `/api/bots/booking/calendars/${CAL}/site`) && r1?.result?.isError !== true],
  ["booking_calendar_site_link: PUT {siteId}", find("PUT", `/api/bots/booking/calendars/${CAL}/site`)?.body?.siteId === "s1"],
  ["event_site: POST", find("POST", "/api/bots/tickets/events/ev1/site") && r3?.result?.isError !== true],
  ["event_site_link: PUT {siteId}", find("PUT", "/api/bots/tickets/events/ev1/site")?.body?.siteId === "s2"],
  ["event_seating_get / event_seats: GET /seats", seen.filter((s) => s.method === "GET" && s.url === "/api/bots/tickets/events/ev1/seats").length === 2 && !r5?.result?.isError && !r6?.result?.isError],
  ["event_seating_set: PUT /seating, тело без eventId", JSON.stringify(find("PUT", "/api/bots/tickets/events/ev1/seating")?.body) === JSON.stringify(SEAT) && !r7?.result?.isError],
  ["prepayment: уходит в PUT календаря", put?.body?.prepayment?.enabled === true && put.body.prepayment.amount === 500 && !r8?.result?.isError],
  ["prepayment enabled с amount 0: ошибка", r9?.result?.isError === true],
  ["плохой calendarId: ошибка без запроса", r10?.result?.isError === true && !seen.some((s) => s.url.includes("/bad/"))],
];
let failed = 0;
for (const [name, ok] of checks) {
  console.log(ok ? `  ok  ${name}` : `  FAIL  ${name}`);
  if (!ok) failed += 1;
}
if (failed) { console.error(`events-site FAIL: ${failed}
${JSON.stringify(seen, null, 1)}`); process.exit(1); }
console.log("events-site OK");
process.exit(0);
