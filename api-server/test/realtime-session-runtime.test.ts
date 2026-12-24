import test from "node:test";
import assert from "node:assert/strict";
import type { WebSocket } from "ws";
import { registerSessionConnection, unregisterSessionConnection, disconnectSessions, disconnectUserSessions } from "../src/lib/sessionConnections.ts";

function socket() {
  const state = { readyState: 1, closes: 0, close() { this.closes++; this.readyState = 2; }, terminate() { this.readyState = 3; } };
  return { state, ws: state as unknown as WebSocket };
}

test("session quota is enforced and duplicate cleanup does not release another slot", () => {
  const entries: NonNullable<ReturnType<typeof registerSessionConnection>>[] = [];
  try {
    for (let i = 0; i < 32; i++) {
      const entry = registerSessionConnection(socket().ws, "quota-user", "quota-session");
      if (!entry) break;
      entries.push(entry);
    }
    assert.ok(entries.length >= 1 && entries.length <= 32);
    assert.equal(registerSessionConnection(socket().ws, "quota-user", "quota-session"), null);
    unregisterSessionConnection(entries[0]);
    unregisterSessionConnection(entries[0]);
    const replacement = registerSessionConnection(socket().ws, "quota-user", "quota-session");
    assert.ok(replacement);
    entries.push(replacement);
    assert.equal(registerSessionConnection(socket().ws, "quota-user", "quota-session"), null);
  } finally { for (const entry of entries) unregisterSessionConnection(entry); }
});

test("session revocation closes only targeted sockets and releases quota", () => {
  const a = socket(), b = socket();
  const first = registerSessionConnection(a.ws, "revocation-user", "revocation-a");
  const second = registerSessionConnection(b.ws, "revocation-user", "revocation-b");
  assert.ok(first && second);
  try {
    assert.equal(disconnectSessions(["revocation-a"]), 1);
    assert.equal(a.state.closes, 1);
    assert.equal(b.state.closes, 0);
    assert.equal(disconnectSessions(["revocation-a"]), 0);
    assert.equal(disconnectUserSessions("revocation-user", "revocation-b"), 0);
    assert.equal(disconnectUserSessions("revocation-user"), 1);
    assert.equal(b.state.closes, 1);
  } finally { unregisterSessionConnection(first); unregisterSessionConnection(second); }
});
