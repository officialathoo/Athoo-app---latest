import test from "node:test";
import assert from "node:assert/strict";
import type { WebSocket } from "ws";
import { addSubscriber, removeSubscriber, emitToUser, emitToUsers, emitToRole, isUserViewingChat, setSubscriberViewingChat } from "../src/lib/eventBus.ts";

function subscriber(userId: string, readyState = 1, bufferedAmount = 0, fail = false) {
  const messages: string[] = [];
  const state = { readyState, bufferedAmount, terminated: false, send(message: string) { if (fail) throw new Error("send failed"); messages.push(message); }, terminate() { this.terminated = true; this.readyState = 3; } };
  const sub = { userId, role: "customer", ws: state as unknown as WebSocket, viewingChatId: null as string | null };
  return { sub, state, messages };
}

test("realtime delivery counts only queued messages and isolates recipients", () => {
  const live = subscriber("event-a"), closed = subscriber("event-a", 3), slow = subscriber("event-a", 1, 1024 * 1024), failed = subscriber("event-a", 1, 0, true), other = subscriber("event-b");
  const entries = [live, closed, slow, failed, other];
  entries.forEach(e => addSubscriber(e.sub));
  try {
    assert.equal(emitToUser("event-a", "notification:new", { id: "notice" }), 1);
    assert.equal(live.messages.length, 1);
    assert.equal(JSON.parse(live.messages[0]).payload.id, "notice");
    assert.equal(slow.state.terminated, true);
    assert.equal(other.messages.length, 0);
    emitToUsers(["event-b", "event-b"], "notification:new", {});
    assert.equal(other.messages.length, 1);
  } finally { entries.forEach(e => removeSubscriber(e.sub)); }
});

test("closed or removed sockets do not suppress chat notifications", () => {
  const entry = subscriber("view-user");
  addSubscriber(entry.sub);
  try {
    setSubscriberViewingChat("wrong-user", entry.sub.ws, "chat-a");
    assert.equal(isUserViewingChat("view-user", "chat-a"), false);
    setSubscriberViewingChat("view-user", entry.sub.ws, "chat-a");
    assert.equal(isUserViewingChat("view-user", "chat-a"), true);
    entry.state.readyState = 3;
    assert.equal(isUserViewingChat("view-user", "chat-a"), false);
    entry.state.readyState = 1;
    removeSubscriber(entry.sub);
    assert.equal(isUserViewingChat("view-user", "chat-a"), false);
  } finally { removeSubscriber(entry.sub); }
});

test("role and user index preserve recipient isolation, deduplication and cleanup", () => {
  const customer = subscriber("index-c"), provider = subscriber("index-p"), admin = subscriber("index-a");
  provider.sub.role = "provider";
  admin.sub.role = "admin";
  const entries = [customer, provider, admin];
  entries.forEach(e => { addSubscriber(e.sub); addSubscriber(e.sub); });
  try {
    emitToRole("provider", "booking:new", {});
    assert.deepEqual(entries.map(e => e.messages.length), [0, 1, 0]);
    emitToUsers(["index-c", "index-c", "index-a", ""], "notification:new", {});
    assert.deepEqual(entries.map(e => e.messages.length), [1, 1, 1]);
    removeSubscriber(provider.sub);
    emitToRole("provider", "booking:new", {});
    assert.equal(emitToUser("index-p", "notification:new", {}), 0);
    assert.deepEqual(entries.map(e => e.messages.length), [1, 1, 1]);
    addSubscriber(provider.sub);
    assert.equal(emitToUser("index-p", "notification:new", {}), 1);
  } finally { entries.forEach(e => removeSubscriber(e.sub)); }
});

test("direct events do not inspect unrelated socket state", () => {
  const target = subscriber("bounded-target");
  let unrelatedReads = 0;
  const entries = Array.from({ length: 2000 }, (_, i) => subscriber("unrelated-" + i));
  entries.forEach(entry => {
    const id = entry.sub.userId;
    Object.defineProperty(entry.sub, "userId", { get: () => { unrelatedReads++; return id; } });
    addSubscriber(entry.sub);
  });
  addSubscriber(target.sub);
  try {
    unrelatedReads = 0;
    assert.equal(emitToUser("bounded-target", "notification:new", {}), 1);
    assert.equal(unrelatedReads, 0);
    assert.equal(isUserViewingChat("bounded-target", "none"), false);
    assert.equal(unrelatedReads, 0);
  } finally { entries.forEach(e => removeSubscriber(e.sub)); removeSubscriber(target.sub); }
});
