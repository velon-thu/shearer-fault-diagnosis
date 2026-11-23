const assert = require("node:assert/strict");
const fs = require("node:fs");
const { test } = require("node:test");
const { readShmLive, watchShmHeartbeat } = require("../dist/shm/live.js");

test("首次访问可用已确认的新帧，残留快照、回放重启和中断要重新确认", (t) => {
  const file = "/dev/shm/" + (process.env.SHEARER_SHM_NAME ?? "td3sharemem");
  const snapshot = Buffer.alloc(8192);
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (name, ...args) =>
    name === file ? snapshot : read(name, ...args));
  let time = 0;
  t.mock.method(performance, "now", () => time);
  t.mock.timers.enable({ apis: ["setInterval"] });
  const tick = () => {
    time += 1000;
    t.mock.timers.tick(1000);
  };
  const write = (record) => {
    snapshot.writeUInt16LE(record & 0xffff, 4090 * 2);
    snapshot.writeUInt32LE(record, 4091 * 2);
  };
  const alive = () => readShmLive().meta.replayerAlive;

  write(41);
  const stop = watchShmHeartbeat();
  t.after(stop);
  tick();
  assert.equal(alive(), false);
  write(42);
  tick(); // Heartbeat observation happens before any tablet asks for this frame.
  assert.equal(alive(), true);
  tick();
  tick();
  tick();
  assert.equal(alive(), false);
  write(1);
  assert.equal(alive(), false);
  write(2);
  tick();
  assert.equal(alive(), true);
  time += 5000; // No observations while the host was suspended.
  write(8);
  assert.equal(alive(), false);
});
