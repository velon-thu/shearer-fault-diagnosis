const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const { test } = require("node:test");
const { SQLITE_SCHEMA_STATEMENTS } = require("../dist/db/schema.js");
const { buildApp } = require("../dist/app.js");

const status = {
  tabletToIpc: "connected", hpc: "ok", moc: "ok", boc: "ok", axi: "ok", wcr: "ok",
  sgc: "ok", bp1: "ok", bp2: "ok", syncAt: "2026-12-01T00:00:00.000Z",
};

test("/ws/live 能连上、收到连接状态，断开后不留订阅", async (t) => {
  const db = new DatabaseSync(":memory:");
  for (const statement of SQLITE_SCHEMA_STATEMENTS) db.exec(statement);
  const subs = new Set();
  const app = buildApp({
    db,
    adapter: {
      subscribe(onEvent) {
        subs.add(onEvent);
        return () => subs.delete(onEvent);
      },
    },
  });
  app.log.level = "silent";
  t.after(() => app.close());
  await app.listen({ host: "127.0.0.1", port: 0 });

  const ws = new WebSocket(`ws://127.0.0.1:${app.server.address().port}/ws/live`);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error("连不上"));
  });
  const got = new Promise((resolve) => (ws.onmessage = (event) => resolve(JSON.parse(event.data))));
  for (let i = 0; subs.size === 0 && i < 100; i++) await new Promise((r) => setTimeout(r, 10));
  for (const fn of subs) fn({ type: "connection_status", data: status });
  assert.deepEqual(await got, { type: "connection_status", data: status });

  ws.close();
  for (let i = 0; subs.size > 0 && i < 100; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(subs.size, 0);
});
