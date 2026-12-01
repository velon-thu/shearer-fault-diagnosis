const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const { test } = require("node:test");
const Fastify = require("fastify");
const websocket = require("@fastify/websocket");
const { SQLITE_SCHEMA_STATEMENTS } = require("../dist/db/schema.js");
const { nfcRoutes } = require("../dist/nfc/routes.js");
const { nfcReplaceText: replaceText, nfcTextOf: textOf, nfcTextRecord: textRecord } = require("@shearer/contracts");
const { NfcStore } = require("../dist/nfc/store.js");

const KEY = "key-of-tablet-one-123456";
const KEY2 = "key-of-tablet-two-123456";
const TOKEN = "login-token";
const UID = "040073841F0101";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const openDb = () => {
  const db = new DatabaseSync(":memory:");
  for (const statement of SQLITE_SCHEMA_STATEMENTS) db.exec(statement);
  const store = new NfcStore(db);
  store.registerTablet("TAB-01", KEY);
  store.registerTablet("TAB-02", KEY2);
  return { db, store };
};

/** 起一个只有 NFC 接口的真服务；同一个 db 可以先后起两次，模拟工控机重启 */
const startServer = async (t, db) => {
  const app = Fastify();
  app.register(websocket);
  app.register(nfcRoutes, { db, authenticate: (x) => (x === TOKEN ? "tiandi" : null) });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${app.server.address().port}`;
  let closed = false;
  const close = async () => {
    if (!closed) {
      closed = true;
      await app.close();
    }
  };
  t.after(close);
  const api = async (method, path, body, token = TOKEN) => {
    const res = await fetch(`http://${base}/api/nfc${path}`, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json() };
  };
  return { base, api, close };
};

const connect = (url, options) => {
  const ws = new WebSocket(url, options);
  const c = { ws, msgs: [], code: null };
  ws.onmessage = (e) => c.msgs.push(JSON.parse(e.data));
  c.closed = new Promise((r) => (ws.onclose = (e) => { c.code = e.code; r(e.code); }));
  c.opened = new Promise((r, j) => { ws.onopen = r; ws.onerror = () => j(new Error("open failed")); });
  c.opened.catch(() => {});
  c.wait = async (pred, ms = 2000) => {
    const end = Date.now() + ms;
    for (;;) {
      const m = c.msgs.find(pred);
      if (m) return m;
      if (Date.now() > end) throw new Error("等不到消息：" + JSON.stringify(c.msgs).slice(-600));
      await sleep(5);
    }
  };
  c.send = (m) => ws.send(typeof m === "string" ? m : JSON.stringify(m));
  return c;
};

let seq = 0;
const env = (type, f) => ({ v: 1, type, id: `m${++seq}`, ts: "2026-12-01T10:00:00.000+08:00", ...f });
const hello = (tabletId = "TAB-01") =>
  env("hello", { tabletId, agentVersion: "1.0.0", hostname: "ubuntu", reader: { state: "ready", firmware: "F", serial: "S" } });
const seen = (f = {}) =>
  env("tag.seen", { uid: UID, chip: "NTAG213", capacityBytes: 144, writable: true, ndef: { state: "ok", records: [textRecord("你好")], text: "你好" }, readMs: 150, replayed: false, ...f });
const result = (commandId, f = {}) =>
  env("write.result", { commandId, ok: true, code: "OK", message: "", uid: UID, verified: true, bytesWritten: 20, writeMs: 200, replayed: false, ...f });

const agent = async (base, key = KEY, tabletId = "TAB-01") => {
  const a = connect(`ws://${base}/ws/nfc-agent`, { headers: { authorization: `Bearer ${key}` } });
  await a.opened;
  a.send(hello(tabletId));
  await a.wait((m) => m.type === "hello.ack");
  return a;
};
const page = async (base, tabletId = "TAB-01") => {
  const p = connect(`ws://${base}/ws/nfc`);
  await p.opened;
  p.send({ type: "subscribe", tabletId, token: TOKEN });
  await p.wait((m) => m.type === "tablet");
  return p;
};
const pop = (p) => p.msgs.filter((m) => m.type === "tag");

test("密钥：不带、错的都拒绝握手；编号和密钥对不上会断开；库里没有明文", async (t) => {
  const { db } = openDb();
  const { base } = await startServer(t, db);
  for (const options of [undefined, { headers: { authorization: "Bearer wrong-key-wrong-key" } }]) {
    const a = connect(`ws://${base}/ws/nfc-agent`, options);
    await assert.rejects(a.opened);
  }
  const a = connect(`ws://${base}/ws/nfc-agent`, { headers: { authorization: `Bearer ${KEY}` } });
  await a.opened;
  a.send(hello("TAB-02"));
  assert.equal(await a.closed, 4403);
  assert.ok(!JSON.stringify(db.prepare("SELECT * FROM nfc_tablets").all()).includes(KEY));
});

test("碰标签：先落库再确认，只推给选了这台平板的网页", async (t) => {
  const { db, store } = openDb();
  const { base, api } = await startServer(t, db);
  const [a, p1, p2] = [await agent(base), await page(base), await page(base, "TAB-02")];
  const m = seen();
  a.send(m);
  await a.wait((x) => x.type === "ack" && x.ackId === m.id);
  assert.equal(store.recentTagEvents("TAB-01", 10).length, 1);
  const got = await p1.wait((x) => x.type === "tag");
  assert.equal(got.data.uid, UID);
  assert.equal(got.data.ndef.text, "你好");
  await sleep(50);
  assert.equal(pop(p2).length, 0);
  const list = await api("GET", "/tablets");
  assert.deepEqual(list.json.data.tablets.map((x) => [x.tabletId, x.online, x.tag?.uid ?? null]), [["TAB-01", true, UID], ["TAB-02", false, null]]);
  a.send(env("tag.removed", { uid: UID }));
  await p1.wait((x) => x.type === "tablet" && x.data.online && x.data.tag === null && p1.msgs.indexOf(x) > p1.msgs.indexOf(got));
});

test("没收到确认的重发：每次都确认，但只记一条、只弹一次", async (t) => {
  const { db, store } = openDb();
  const { base, api } = await startServer(t, db);
  const [a, p] = [await agent(base), await page(base)];
  const m = seen();
  a.send(m); a.send(m); a.send(m);
  await a.wait(() => a.msgs.filter((x) => x.type === "ack" && x.ackId === m.id).length === 3);
  await sleep(50);
  a.send(env("tag.removed", { uid: UID }));
  a.send(m);                                    // 拿开之后才到的重发
  await a.wait(() => a.msgs.filter((x) => x.type === "ack" && x.ackId === m.id).length === 4);
  await sleep(50);
  assert.equal(store.recentTagEvents("TAB-01", 10).length, 1);
  assert.equal(pop(p).length, 1);
  assert.equal((await api("GET", "/tablets/TAB-01")).json.data.tag, null);
});

test("断网期间碰的：补传只进记录，不弹、不算当前标签", async (t) => {
  const { db, store } = openDb();
  const { base, api } = await startServer(t, db);
  const [a, p] = [await agent(base), await page(base)];
  const before = p.msgs.filter((x) => x.type === "tablet").length;
  const m = seen({ replayed: true });
  a.send(m);
  await a.wait((x) => x.ackId === m.id);
  await sleep(50);
  assert.ok(p.msgs.filter((x) => x.type === "tablet").length > before);   // 页面据此刷新记录
  assert.equal(store.recentTagEvents("TAB-01", 10)[0].replayed, true);
  assert.equal(pop(p).length, 0);
  assert.equal((await api("GET", "/tablets/TAB-01")).json.data.tag, null);
});

test("WiFi 闪断：标签没拿开，重连后不再弹；拿开再碰要弹", async (t) => {
  const { db } = openDb();
  const { base, api } = await startServer(t, db);
  const p = await page(base);
  let a = await agent(base);
  a.send(seen());
  await p.wait((x) => x.type === "tag");
  a.ws.close();
  await p.wait((x) => x.type === "tablet" && !x.data.online && p.msgs.indexOf(x) > 0);
  a = await agent(base);
  a.send(seen());
  await sleep(100);
  assert.equal(pop(p).length, 1);
  assert.equal((await api("GET", "/tablets/TAB-01")).json.data.tag.uid, UID);
  a.send(env("tag.removed", { uid: UID }));
  a.send(seen());
  await p.wait(() => pop(p).length === 2);
});

test("写标签：下发、进度、结果；工控机只认第一次结果", async (t) => {
  const { db } = openDb();
  const { base, api } = await startServer(t, db);
  const [a, p] = [await agent(base), await page(base)];
  const r = await api("POST", "/tablets/TAB-01/writes", { uid: UID, text: "截割电机 #3" });
  assert.equal(r.status, 200);
  const cmd = r.json.data.commandId;
  const req = await a.wait((x) => x.type === "write.request");
  assert.equal(req.commandId, cmd);
  assert.equal(req.expectedUid, UID);
  assert.equal(req.timeoutMs, 30000);
  assert.equal(Buffer.from(req.records[0].payloadBase64, "base64").toString("utf8"), "\x02zh截割电机 #3");
  a.send(env("write.progress", { commandId: cmd, stage: "writing", uid: UID }));
  await p.wait((x) => x.type === "write" && x.data.stage === "writing" && x.data.code === null);
  const m1 = result(cmd);
  a.send(m1);
  await a.wait((x) => x.ackId === m1.id);
  await p.wait((x) => x.type === "write" && x.data.code === "OK");
  const m2 = result(cmd, { ok: false, code: "WRITE_FAILED" });
  a.send(m2);
  await a.wait((x) => x.ackId === m2.id);
  a.send(env("write.progress", { commandId: cmd, stage: "waiting_tag", uid: UID }));
  await sleep(50);
  const w = (await api("GET", `/writes/${cmd}`)).json.data;
  assert.equal(w.code, "OK");
  assert.equal(w.stage, "writing");
});

test("取消：转告平板，结果以平板回的为准", async (t) => {
  const { db } = openDb();
  const { base, api } = await startServer(t, db);
  const a = await agent(base);
  const cmd = (await api("POST", "/tablets/TAB-01/writes", { uid: UID, text: "x" })).json.data.commandId;
  assert.equal((await api("POST", `/writes/${cmd}/cancel`)).json.data.code, null);
  await a.wait((x) => x.type === "write.cancel" && x.commandId === cmd);
  a.send(result(cmd, { ok: false, code: "CANCELLED", verified: false }));
  await sleep(50);
  assert.equal((await api("GET", `/writes/${cmd}`)).json.data.code, "CANCELLED");
});

test("工控机中途重启：命令还在，平板补报的结果记得上", async (t) => {
  const { db } = openDb();
  const s1 = await startServer(t, db);
  await agent(s1.base);
  const cmd = (await s1.api("POST", "/tablets/TAB-01/writes", { uid: UID, text: "x" })).json.data.commandId;
  await s1.close();
  const s2 = await startServer(t, db);
  const a = await agent(s2.base);
  const m = result(cmd, { replayed: true });
  a.send(m);
  await a.wait((x) => x.ackId === m.id);
  assert.equal((await s2.api("GET", `/writes/${cmd}`)).json.data.code, "OK");
});

test("平板一直没回音：记为 NO_RESPONSE；真结果晚到时以真结果为准", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { db, store } = openDb();
  const { NfcHub } = require("../dist/nfc/hub.js");
  store.addWrite({ commandId: "c1", tabletId: "TAB-01", uid: UID, records: [], requestedBy: null, timeoutMs: 1000 });
  const hub = new NfcHub(store, { info() {}, warn() {} });
  t.mock.timers.tick(20999);
  assert.equal(store.getWrite("c1").code, null);
  t.mock.timers.tick(2);
  assert.equal(store.getWrite("c1").code, "NO_RESPONSE");
  assert.equal(store.finishWrite("c1", "TAB-02", { code: "OK", message: "", bytesWritten: 1, writeMs: 1 }), false);
  assert.equal(store.finishWrite("c1", "TAB-01", { code: "OK", message: "", bytesWritten: 1, writeMs: 1 }), true);
  assert.equal(store.getWrite("c1").code, "OK");
  hub.close();
});

test("请求不合法、平板不在线、没登录、未登记，各有各的错误", async (t) => {
  const { db } = openDb();
  const { api, base } = await startServer(t, db);
  const post = (body, token) => api("POST", "/tablets/TAB-01/writes", body, token);
  assert.equal((await post({ uid: UID, text: "x" })).json.error.code, "NFC_TABLET_OFFLINE");
  for (const body of [{ uid: "xyz", text: "x" }, { uid: UID }, { uid: UID, text: "x", records: [] }, { uid: UID, text: "x", timeoutMs: 1 }]) {
    assert.equal((await post(body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await post({ uid: UID, text: "x" }, null)).status, 401);
  assert.equal((await api("GET", "/tablets", undefined, "bad")).status, 401);
  assert.equal((await api("GET", "/tablets/TAB-99")).status, 404);
  assert.equal((await api("POST", "/writes/nope/cancel")).status, 404);
  for (const [message, code] of [
    ["not json", 4400],
    [JSON.stringify({ type: "subscribe", tabletId: "TAB-01", token: "bad" }), 4401],
    [JSON.stringify({ type: "subscribe", tabletId: "TAB-99", token: TOKEN }), 4404],
  ]) {
    const p = connect(`ws://${base}/ws/nfc`);
    await p.opened;
    p.send(message);
    assert.equal(await p.closed, code);
  }
});

test("看不懂的消息：不崩；要确认的仍然确认，免得平板一直重发", async (t) => {
  const { db, store } = openDb();
  const { base } = await startServer(t, db);
  const a = await agent(base);
  a.send("{{{");
  a.send(JSON.stringify(null));
  a.send(env("something.new", {}));
  const bad = seen({ uid: "bad-uid" });
  a.send(bad);
  await a.wait((x) => x.ackId === bad.id);
  assert.equal(store.recentTagEvents("TAB-01", 10).length, 0);
  const good = seen();
  a.send(good);
  await a.wait((x) => x.ackId === good.id);
});

test("同一台平板重复连上：新的顶掉旧的，状态不闪成离线", async (t) => {
  const { db } = openDb();
  const { base, api } = await startServer(t, db);
  const p = await page(base);
  const a1 = await agent(base);
  const a2 = await agent(base);
  await a1.closed;
  await sleep(50);
  assert.equal((await api("GET", "/tablets/TAB-01")).json.data.online, true);
  assert.ok(p.msgs.filter((m) => m.type === "tablet").slice(1).every((m) => m.data.online));
  await api("POST", "/tablets/TAB-01/writes", { uid: UID, text: "x" });
  await a2.wait((x) => x.type === "write.request");
});

test("没发 hello 之前的消息不处理", async (t) => {
  const { db, store } = openDb();
  const { base } = await startServer(t, db);
  const a = connect(`ws://${base}/ws/nfc-agent`, { headers: { authorization: `Bearer ${KEY}` } });
  await a.opened;
  a.send(seen());
  await sleep(80);
  assert.equal(store.recentTagEvents("TAB-01", 10).length, 0);
  assert.equal(a.msgs.length, 0);
});

/* ---------------- 标签详情与改内容 ---------------- */

const edit = (api, body, tablet = "TAB-01", uid = UID) => api("POST", `/tablets/${tablet}/tags/${uid}/text`, body);
const detail = async (api, uid = UID) => (await api("GET", `/tags/${uid}`)).json.data;
const URL_RECORD = { tnf: 1, type: "U", payloadBase64: Buffer.from("\x04example.com").toString("base64") };

test("改内容：写下去的是新文字，其他记录原样保留；写成后不用重新贴也是新内容", async (t) => {
  const { db } = openDb();
  const { base, api } = await startServer(t, db);
  const [a, p] = [await agent(base), await page(base)];
  a.send(seen({ ndef: { state: "ok", records: [URL_RECORD, textRecord("一\n二")], text: "一\n二" } }));
  await p.wait((x) => x.type === "tag");
  let d = await detail(api);
  assert.deepEqual([d.text, d.state, d.unfinished, d.otherBytes], ["一\n二", "ok", null, 2 + 1 + 1 + 12]);
  const r = await edit(api, { base: "一\n二", text: "一\n二\n三" });
  assert.equal(r.status, 200);
  const req = await a.wait((x) => x.type === "write.request");
  assert.deepEqual(req.records[0], URL_RECORD);
  assert.equal(textOf(req.records), "一\n二\n三");
  a.send(result(req.commandId));
  await p.wait((x) => x.type === "write" && x.data.code === "OK");
  await p.wait((x) => x.type === "tablet" && x.data.tag?.ndef.text === "一\n二\n三");
  d = await detail(api);
  assert.deepEqual([d.text, d.connections.map((c) => c.action)], ["一\n二\n三", ["written"]]);
  assert.equal(pop(p).length, 1);
  // 接着再改，以刚写的为准
  assert.equal((await edit(api, { base: "一\n二", text: "x" })).json.error.code, "NFC_TAG_CHANGED");
  assert.equal((await edit(api, { base: "一\n二\n三", text: "" })).status, 200);
  const req2 = await a.wait((x) => x.type === "write.request" && x.commandId !== req.commandId);
  assert.deepEqual(req2.records, [URL_RECORD]);
});

test("改内容：平板不在线、没贴、贴的是别的、只读、内容变了，一个都不下发", async (t) => {
  const { db } = openDb();
  const { base, api } = await startServer(t, db);
  assert.equal((await edit(api, { base: "", text: "x" })).json.error.code, "NFC_TABLET_OFFLINE");
  const [a, p] = [await agent(base), await page(base)];
  assert.equal((await edit(api, { base: "", text: "x" })).json.error.code, "NFC_TAG_NOT_PRESENT");
  a.send(seen({ uid: "04AABB11223344" }));
  await p.wait((x) => x.type === "tag");
  assert.equal((await edit(api, { base: "你好", text: "x" })).json.error.code, "NFC_TAG_NOT_PRESENT");
  a.send(env("tag.removed", { uid: "04AABB11223344" }));
  a.send(seen({ writable: false }));
  await p.wait(() => pop(p).length === 2);
  assert.equal((await edit(api, { base: "你好", text: "x" })).json.error.code, "NFC_TAG_READONLY");
  a.send(env("tag.removed", { uid: UID }));
  a.send(seen({ ndef: { state: "ok", records: [textRecord("别人改过")], text: "别人改过" } }));
  await p.wait(() => pop(p).length === 3);
  assert.equal((await edit(api, { base: "你好", text: "x" })).json.error.code, "NFC_TAG_CHANGED");
  assert.equal((await edit(api, { base: "你好" })).status, 400);
  assert.equal((await edit(api, { base: "你好", text: "x" }, "TAB-99")).status, 404);
  assert.ok(!a.msgs.some((x) => x.type === "write.request"));
});

test("写到一半拿开：记住没写完的内容，重新贴上（空标签）后能原样写回", async (t) => {
  const { db } = openDb();
  const { base, api } = await startServer(t, db);
  const [a, p] = [await agent(base), await page(base)];
  a.send(seen());
  await p.wait((x) => x.type === "tag");
  const cmd = (await edit(api, { base: "你好", text: "你好\n新的" })).json.data.commandId;
  a.send(result(cmd, { ok: false, code: "WRITE_FAILED", verified: false, bytesWritten: 44 }));
  await p.wait((x) => x.type === "write" && x.data.code === "WRITE_FAILED");
  let d = await detail(api);
  assert.deepEqual([d.state, d.text, d.unfinished, d.connections[0].action], ["unknown", "", "你好\n新的", "write_failed"]);
  // 没重新贴之前不让写
  assert.equal((await edit(api, { base: "你好", text: "x" })).json.error.code, "NFC_TAG_NOT_PRESENT");
  a.send(seen({ ndef: { state: "empty", records: [], text: null } }));
  await p.wait(() => pop(p).length === 2);
  d = await detail(api);
  assert.deepEqual([d.state, d.unfinished], ["empty", "你好\n新的"]);
  const cmd2 = (await edit(api, { base: "", text: d.unfinished })).json.data.commandId;
  a.send(result(cmd2));
  await p.wait((x) => x.type === "write" && x.data.commandId === cmd2 && x.data.code === "OK");
  d = await detail(api);
  assert.deepEqual([d.text, d.unfinished, d.connections.map((c) => c.action)], ["你好\n新的", null, ["written", "write_failed"]]);
});

test("同一次连接里写过几回：显示最后一回的结果，没动过标签的失败不算", async (t) => {
  const { db } = openDb();
  const { base, api } = await startServer(t, db);
  const [a, p] = [await agent(base), await page(base)];
  a.send(seen());
  await p.wait((x) => x.type === "tag");
  const once = async (from, to, f) => {
    const cmd = (await edit(api, { base: from, text: to })).json.data.commandId;
    a.send(result(cmd, f));
    await p.wait((x) => x.type === "write" && x.data.commandId === cmd && x.data.code);
    await sleep(5);
    return (await detail(api)).connections[0].action;
  };
  assert.equal(await once("你好", "一", {}), "written");
  assert.equal(await once("一", "二", { ok: false, code: "CAPACITY_EXCEEDED", bytesWritten: 0 }), "written");
  assert.equal(await once("一", "二", { ok: false, code: "VERIFY_FAILED", bytesWritten: 8 }), "write_failed");
});

test("一个字节都没动的失败：内容还在，不算没写完", async (t) => {
  const { db } = openDb();
  const { base, api } = await startServer(t, db);
  const [a, p] = [await agent(base), await page(base)];
  a.send(seen());
  await p.wait((x) => x.type === "tag");
  for (const code of ["CAPACITY_EXCEEDED", "WRITE_FAILED", "NO_TAG_TIMEOUT"]) {
    const cmd = (await edit(api, { base: "你好", text: "长" })).json.data.commandId;
    a.send(result(cmd, { ok: false, code, verified: false, bytesWritten: 0 }));
    await p.wait((x) => x.type === "write" && x.data.commandId === cmd && x.data.code === code);
  }
  const d = await detail(api);
  assert.deepEqual([d.state, d.text, d.unfinished, d.connections[0].action], ["ok", "你好", null, "read"]);
});

test("最近连接：只取 10 次，按发生时间排（补传的不会跑到最上面），跨平板合在一起", async (t) => {
  const { db } = openDb();
  const { base, api } = await startServer(t, db);
  const a1 = await agent(base);
  const a2 = await agent(base, KEY2, "TAB-02");
  const at = (i) => `2026-12-01T10:${String(i).padStart(2, "0")}:00.000+08:00`;
  for (let i = 0; i < 12; i++) {
    const m = { ...seen(), ts: at(i) };
    (i % 2 ? a2 : a1).send(m);
    await (i % 2 ? a2 : a1).wait((x) => x.ackId === m.id);
  }
  const late = { ...seen({ replayed: true }), ts: "2026-12-01T10:08:30.000+08:00" };
  a1.send(late);
  await a1.wait((x) => x.ackId === late.id);
  const d = await detail(api);
  assert.deepEqual(d.connections.map((c) => c.at.slice(14, 19)), ["11:00", "10:00", "09:00", "08:30", "08:00", "07:00", "06:00", "05:00", "04:00", "03:00"]);
  assert.deepEqual(d.connections.slice(0, 4).map((c) => [c.tabletId, c.replayed]), [["TAB-02", false], ["TAB-01", false], ["TAB-02", false], ["TAB-01", true]]);
  assert.equal((await api("GET", "/tags/04FFFFFFFFFFFF")).status, 404);
});

test("时钟往回跳：最新内容、连接顺序、改写记录都按到达顺序，不看时间", async (t) => {
  const { db, store } = openDb();
  const { base, api } = await startServer(t, db);
  const [a, p] = [await agent(base), await page(base)];
  const put = async (ts, text) => {
    const m = { ...seen({ ndef: { state: "ok", records: [textRecord(text)], text } }), ts };
    a.send(m);
    await a.wait((x) => x.ackId === m.id);
    a.send(env("tag.removed", { uid: UID }));
    return m;
  };
  await put("2026-12-01T10:00:05.000+08:00", "旧");
  await put("2026-12-01T10:00:03.000+08:00", "新");
  let d = await detail(api);
  assert.equal(d.text, "新");
  assert.deepEqual(d.connections.map((c) => c.at.slice(17, 19)), ["03", "05"]);

  // 平板时钟没事、工控机时钟往回跳了 1 小时：写成的内容仍然算数
  const m = seen({ ndef: { state: "ok", records: [textRecord("甲")], text: "甲" } });
  a.send(m);
  await p.wait((x) => x.type === "tag" && x.data.id === m.id);
  const cmd = (await edit(api, { base: "甲", text: "乙" })).json.data.commandId;
  const RealDate = Date;
  t.after(() => { global.Date = RealDate; });
  global.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [RealDate.now() - 3600_000])); }
    static now() { return RealDate.now() - 3600_000; }
  };
  a.send(result(cmd));
  while (store.getWrite(cmd).code === null) await new Promise((r) => setImmediate(r));
  global.Date = RealDate;
  d = await detail(api);
  assert.deepEqual([d.text, d.connections[0].action], ["乙", "written"]);

  // 写完之后又读到的内容优先
  a.send(env("tag.removed", { uid: UID }));
  await put("2026-12-01T09:00:00.000+08:00", "丙");
  d = await detail(api);
  assert.deepEqual([d.text, d.connections.map((c) => c.action).slice(0, 2)], ["丙", ["read", "written"]]);
});

const local = (f = {}) =>
  env("write.local", { commandId: `local-${++seq}`, code: "OK", message: "", uid: UID, records: [textRecord("离线写的")], bytesWritten: 20, writeMs: 300, replayed: false, ...f });

test("离线软件写的：工控机在线时页面跟着变，历史记为改写；重发不重复记", async (t) => {
  const { db } = openDb();
  const { base, api } = await startServer(t, db);
  const [a, p] = [await agent(base), await page(base)];
  a.send(seen());
  await p.wait((x) => x.type === "tag");
  const m = local();
  a.send(m);
  a.send(m);
  await a.wait(() => a.msgs.filter((x) => x.ackId === m.id).length === 2);
  await p.wait((x) => x.type === "tablet" && x.data.tag?.ndef.text === "离线写的");
  let d = await detail(api);
  assert.deepEqual([d.text, d.connections.map((c) => c.action)], ["离线写的", ["written"]]);
  // 接着在网页上改，以离线写的为准
  assert.equal((await edit(api, { base: "你好", text: "x" })).json.error.code, "NFC_TAG_CHANGED");
  assert.equal((await edit(api, { base: "离线写的", text: "x" })).status, 200);
});

test("工控机没电时用离线软件改的：恢复后补传，归到补传的那次连接，内容是改过的", async (t) => {
  const { db } = openDb();
  const { base, api } = await startServer(t, db);
  const a = await agent(base);
  const ack = async (m) => { a.send(m); await a.wait((x) => x.ackId === m.id); };
  const at = (s) => `2026-12-01T10:00:${s}.000+08:00`;
  await ack({ ...seen(), ts: at("01") });
  a.send(env("tag.removed", { uid: UID }));
  await ack({ ...seen({ replayed: true }), ts: at("05") });
  await ack(local({ replayed: true }));
  await ack({ ...seen({ replayed: true, ndef: { state: "ok", records: [textRecord("离线写的")], text: "离线写的" } }), ts: at("09") });
  let d = await detail(api);
  assert.deepEqual(d.connections.map((c) => [c.at.slice(17, 19), c.replayed, c.action]), [["09", true, "read"], ["05", true, "written"], ["01", false, "read"]]);
  assert.equal(d.text, "离线写的");
  // 离线写坏了：记着没写完的
  await ack(local({ replayed: true, code: "INTERRUPTED", records: [textRecord("没写完")], bytesWritten: 0 }));
  d = await detail(api);
  assert.deepEqual([d.state, d.unfinished, d.connections[0].action], ["unknown", "没写完", "write_failed"]);
});

test("文字编解码：UTF-16 的标签也读得对；空文字去掉那条记录", () => {
  const be = Buffer.from("采煤机", "utf16le").swap16();
  assert.equal(textOf([{ tnf: 1, type: "T", payloadBase64: Buffer.concat([Buffer.from([0x82]), Buffer.from("zh"), be]).toString("base64") }]), "采煤机");
  assert.equal(textOf([{ tnf: 1, type: "T", payloadBase64: "" }]), "");
  assert.deepEqual(replaceText({ state: "ok", records: [textRecord("a")], text: "a" }, ""), []);
  assert.deepEqual(replaceText({ state: "corrupt", records: [URL_RECORD], text: null }, "b"), [textRecord("b")]);
});
