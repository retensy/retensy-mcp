import assert from "node:assert/strict";
import { createIdeas, IDEA_TOOLS } from "../src/ideas.mjs";
import { annotate, requiredScope } from "../src/policy.mjs";

const calls = [];
const run = createIdeas({ api: async (path, opts) => { calls.push([opts?.method || "GET", path, opts?.body]); return { ok: true }; } });

await run("idea_list", { q: "рассылка", sort: "new" });
await run("idea_get", { id: "#12" });
await run("idea_vote", { id: "12" });
assert.equal(calls[0][1], `/api/public/ideas?q=${encodeURIComponent("рассылка")}&sort=new`);
assert.equal(calls[1][1], "/api/public/ideas/12");
assert.deepEqual(calls[2], ["POST", "/api/ideas/12/vote", { on: true }]);

await assert.rejects(run("idea_moderate", { id: "12", status: "DONE" }), /confirm/);
await assert.rejects(run("idea_get", { id: "../admin" }), /номер/);
calls.length = 0;
await run("idea_moderate", { id: "12", status: "PLANNED", reply: "Берем", confirm: true });
assert.deepEqual(calls.map((c) => c[1]), ["/api/ideas/12/reply", "/api/ideas/12/status"]);
assert.equal(await run("list_bots", {}), null);

const tools = Object.fromEntries(IDEA_TOOLS.map((t) => [t.name, annotate(t)]));
assert.equal(tools.idea_list.annotations.readOnlyHint, true);
assert.equal(tools.idea_get.annotations.readOnlyHint, true);
assert.equal(tools.idea_moderate.annotations.readOnlyHint, false);
assert.equal(requiredScope(tools.idea_moderate), "broadcast");
assert.equal(requiredScope(tools.idea_create), "write:bots");
console.log("ideas: ok");
