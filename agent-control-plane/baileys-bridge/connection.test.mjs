import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createConnection } from "./connection.mjs";

function fixture() {
  const sockets = [], timers = new Map();
  let next = 0, saves = 0;
  const engine = createConnection({
    connect: async () => {
      const s = { ev: new EventEmitter(), user: { id: "123@c.us" }, end() {} };
      sockets.push(s); return s;
    },
    saveCredentials: async () => { saves++; },
    isLoggedOut: error => error === "logout",
    schedule: (fn, delay) => { const id = ++next; timers.set(id, { fn, delay }); return id; },
    cancel: id => timers.delete(id)
  });
  return { engine, sockets, timers, get saves() { return saves; } };
}

test("start is idempotent and stop flushes credential writes", async () => {
  const f = fixture();
  await Promise.all([f.engine.start(), f.engine.start()]);
  assert.equal(f.sockets.length, 1);
  f.sockets[0].ev.emit("connection.update", { connection: "open" });
  assert.equal(f.engine.state, "open");
  f.sockets[0].ev.emit("creds.update");
  await f.engine.stop();
  assert.equal(f.saves, 1);
  assert.equal(f.engine.state, "close");
});

test("transient disconnect schedules one retry and stop cancels it", async () => {
  const f = fixture(); await f.engine.start();
  const s = f.sockets[0];
  s.ev.emit("connection.update", { connection: "close" });
  s.ev.emit("connection.update", { connection: "close" });
  assert.equal(f.timers.size, 1);
  assert.equal([...f.timers.values()][0].delay, 1000);
  await f.engine.stop();
  assert.equal(f.timers.size, 0);
});

test("logout does not schedule reconnect", async () => {
  const f = fixture(); await f.engine.start();
  f.sockets[0].ev.emit("connection.update", { connection: "close", lastDisconnect: { error: "logout" } });
  assert.equal(f.engine.state, "logged_out");
  assert.equal(f.timers.size, 0);
});

test("credential save failure immediately disconnects and prevents retry or restart", async () => {
  let connections = 0, disposed = 0, attempts = 0;
  const ev = new EventEmitter();
  const engine = createConnection({
    connect: async () => { connections++; return { ev, user: { id: "000001@c.us" }, end() { disposed++; } }; },
    saveCredentials: async () => { throw new Error("synthetic write failure"); },
    schedule: () => { attempts++; },
    isLoggedOut: () => false
  });
  await engine.start();
  ev.emit("connection.update", { connection: "open" });
  ev.emit("creds.update");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(engine.state, "storage_error");
  assert.equal(engine.user, undefined);
  assert.equal(disposed, 1);
  await engine.start();
  assert.equal(connections, 1);
  assert.equal(attempts, 0);
  await engine.stop();
  assert.equal(engine.state, "storage_error");
});
