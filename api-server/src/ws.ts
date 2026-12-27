import { WebSocketServer, WebSocket } from "ws";
import type { IncomingMessage, Server } from "http";
import jwt from "jsonwebtoken";
import { addSubscriber, removeSubscriber, setSubscriberViewingChat } from "./lib/eventBus";
import { registerSessionConnection, unregisterSessionConnection } from "./lib/sessionConnections";
import { isSessionActive } from "./lib/session";
import { db } from "@workspace/db";
import { callsTable, usersTable } from "@workspace/db/schema";
import { eq } from "drizzle-orm";

const jwtSecret = process.env["JWT_SECRET"];
if (!jwtSecret) throw new Error("FATAL: JWT_SECRET is required. WebSocket server cannot start without it.");
const JWT_SECRET: string = jwtSecret;
const JWT_ISSUER = process.env.JWT_ISSUER || "athoo-api";
const JWT_AUDIENCE = process.env.JWT_AUDIENCE || "athoo-clients";

const callRooms = new Map<string, Set<WebSocket>>();
const WS_MAX_PAYLOAD_BYTES = Number(process.env.WS_MAX_PAYLOAD_BYTES || 64 * 1024);
if (!Number.isInteger(WS_MAX_PAYLOAD_BYTES) || WS_MAX_PAYLOAD_BYTES < 1024 || WS_MAX_PAYLOAD_BYTES > 1024 * 1024) {
  throw new Error("WS_MAX_PAYLOAD_BYTES must be an integer between 1024 and 1048576");
}

const MAX_CALL_BUFFER_BYTES = 1024 * 1024;
const ACTIVE_CALL_STATUSES = new Set(["ringing", "active"]);

type DecodedToken = { userId: string; role: string; sessionId: string; deviceId?: string; tokenType?: string; purpose?: string };

function decodeToken(token: string | null): DecodedToken | null {
  if (!token) return null;
  try {
    const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ["HS256"], issuer: JWT_ISSUER, audience: JWT_AUDIENCE }) as unknown as DecodedToken;
    if (decoded.tokenType !== "purpose" || decoded.purpose !== "realtime") return null;
    if (!decoded?.userId || !decoded?.role || !decoded?.sessionId) return null;
    return { userId: decoded.userId, role: decoded.role, sessionId: decoded.sessionId, deviceId: decoded.deviceId };
  } catch {
    return null;
  }
}

function sendAuthError(ws: WebSocket, reason: string, closeCode = 4401): void {
  try {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ event: "auth:error", payload: { reason } }));
    }
  } catch { /* ignore */ }
  try { ws.close(closeCode, reason.slice(0, 120)); } catch { try { ws.terminate(); } catch { /* ignore */ } }
}

async function getActiveCallForParticipant(callId: string, userId: string) {
  const call = await db.query.callsTable.findFirst({ where: eq(callsTable.id, callId) });
  if (!call || (call.callerId !== userId && call.receiverId !== userId)) return null;
  if (!ACTIVE_CALL_STATUSES.has(String(call.status))) return null;
  return call;
}

async function isRealtimeAccountActive(decoded: DecodedToken): Promise<boolean> {
  const user = await db.query.usersTable.findFirst({
    where: eq(usersTable.id, decoded.userId),
    columns: { role: true, isBlocked: true, isDeactivated: true, accountStatus: true },
  });
  return Boolean(user && user.role === decoded.role && !user.isBlocked && !user.isDeactivated && user.accountStatus !== "deleted");
}

function startSessionHeartbeat(
  ws: WebSocket,
  decoded: DecodedToken,
  additionalValidation?: () => Promise<boolean>,
): ReturnType<typeof setInterval> {
  let validating = false;
  let awaitingPong = false;
  ws.on("pong", () => { awaitingPong = false; });
  return setInterval(async () => {
    if (validating || ws.readyState !== WebSocket.OPEN) return;
    if (awaitingPong) { ws.terminate(); return; }
    validating = true;
    try {
      const active = await isSessionActive(decoded.sessionId, decoded.userId, decoded.deviceId, decoded.role);
      if (!active || !(await isRealtimeAccountActive(decoded))) {
        sendAuthError(ws, "session_revoked", 4401);
        return;
      }
      if (additionalValidation && !(await additionalValidation())) {
        sendAuthError(ws, "call_inactive", 4404);
        return;
      }
      awaitingPong = true;
      ws.ping();
    } catch {
      // Do not disconnect on a single transient database failure. The next
      // heartbeat retries, while the connection remains bounded by session caps.
      try { awaitingPong = true; ws.ping(); } catch { /* ignore */ }
    } finally {
      validating = false;
    }
  }, 25_000);
}

// Bound incoming work independently of the maximum individual frame size.
function incomingMessageBudget(ws: WebSocket, maxMessages: number, maxBytes: number) {
  let windowStart = Date.now();
  let messages = 0;
  let bytes = 0;
  return (size: number): boolean => {
    const now = Date.now();
    if (now - windowStart >= 10_000) {
      windowStart = now;
      messages = 0;
      bytes = 0;
    }
    messages += 1;
    bytes += size;
    if (messages > maxMessages || bytes > maxBytes) {
      sendAuthError(ws, "realtime_rate_limited", 4429);
      return false;
    }
    return true;
  };
}

function makeCleanup(cleanup: () => void): () => void {
  let cleaned = false;
  return () => {
    if (cleaned) return;
    cleaned = true;
    cleanup();
  };
}

export function setupWebSocket(server: Server) {
  const callsWss = new WebSocketServer({ noServer: true, maxPayload: WS_MAX_PAYLOAD_BYTES });
  const eventsWss = new WebSocketServer({ noServer: true, maxPayload: WS_MAX_PAYLOAD_BYTES });

  let draining = false;
  let pendingAuthentications = 0;
  const configuredPendingLimit = Number(process.env.WS_MAX_PENDING_AUTH || 128);
  const pendingLimit = Number.isSafeInteger(configuredPendingLimit) && configuredPendingLimit >= 1 && configuredPendingLimit <= 4096 ? configuredPendingLimit : 128;
  function reserveAuthentication(ws: WebSocket): (() => void) | null {
    if (pendingAuthentications >= pendingLimit) {
      sendAuthError(ws, "realtime_busy", 4429);
      return null;
    }
    pendingAuthentications += 1;
    const timeout = setTimeout(() => { ws.terminate(); }, 15_000);
    return makeCleanup(() => {
      clearTimeout(timeout);
      pendingAuthentications -= 1;
    });
  }

  server.on("upgrade", (req: IncomingMessage, socket, head) => {
    if (draining) {
      socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nRetry-After: 1\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const url = req.url || "";
    const callMatch = url.match(/^(?:\/api)?\/ws\/calls\/([^/?]+)/);
    if (callMatch) {
      callsWss.handleUpgrade(req, socket as any, head, (ws) => callsWss.emit("connection", ws, req));
      return;
    }

    if (/^(?:\/api)?\/ws\/events(?:\?|$)/.test(url)) {
      eventsWss.handleUpgrade(req, socket as any, head, (ws) => eventsWss.emit("connection", ws, req));
      return;
    }

    socket.destroy();
  });

  callsWss.on("connection", async (ws: WebSocket, req: IncomingMessage) => {
    const releaseAuthentication = reserveAuthentication(ws);
    if (!releaseAuthentication) return;
    try {
      const url = req.url || "";
      const match = url.match(/^(?:\/api)?\/ws\/calls\/([^/?]+)/);
      if (!match) { sendAuthError(ws, "invalid_call_path", 4400); return; }

      const parsedUrl = new URL(url, "http://localhost");
      const decoded = decodeToken(parsedUrl.searchParams.get("token"));
      if (!decoded || !(await isSessionActive(decoded.sessionId, decoded.userId, decoded.deviceId, decoded.role)) || !(await isRealtimeAccountActive(decoded))) {
        sendAuthError(ws, "invalid_or_revoked_session", 4401);
        return;
      }

      const callId = match[1] as string;
      const call = await getActiveCallForParticipant(callId, decoded.userId);
      if (!call) {
        sendAuthError(ws, "call_forbidden_or_inactive", 4403);
        return;
      }

      if (draining || ws.readyState !== WebSocket.OPEN) return;
      const sessionConnection = registerSessionConnection(ws, decoded.userId, decoded.sessionId);
      if (!sessionConnection) {
        sendAuthError(ws, "too_many_realtime_connections", 4429);
        return;
      }

      if (!callRooms.has(callId)) callRooms.set(callId, new Set());
      const room = callRooms.get(callId)!;
      room.add(ws);

      const sessionHeartbeat = startSessionHeartbeat(
        ws,
        decoded,
        async () => Boolean(await getActiveCallForParticipant(callId, decoded.userId)),
      );

      const acceptMessage = incomingMessageBudget(ws, 300, 2 * 1024 * 1024);
      ws.on("message", (data: Buffer, isBinary: boolean) => {
        if (ws.readyState !== WebSocket.OPEN || !acceptMessage(data.length) || isBinary) return;
        for (const client of room) {
          if (client !== ws && client.readyState === WebSocket.OPEN) {
            if (client.bufferedAmount + data.length > MAX_CALL_BUFFER_BYTES) { client.terminate(); continue; }
            try { client.send(data, { binary: false }); } catch { /* peer cleanup handles failure */ }
          }
        }
      });

      const cleanup = makeCleanup(() => {
        clearInterval(sessionHeartbeat);
        unregisterSessionConnection(sessionConnection);
        room.delete(ws);
        if (room.size === 0) callRooms.delete(callId);
      });
      ws.on("close", cleanup);
      ws.on("error", cleanup);
    } catch {
      sendAuthError(ws, "realtime_auth_unavailable", 1011);
    } finally {
      releaseAuthentication();
    }
  });

  eventsWss.on("connection", async (ws: WebSocket, req: IncomingMessage) => {
    const releaseAuthentication = reserveAuthentication(ws);
    if (!releaseAuthentication) return;
    try {
      const url = new URL(req.url || "", "http://localhost");
      const decoded = decodeToken(url.searchParams.get("token"));
      if (!decoded || !(await isSessionActive(decoded.sessionId, decoded.userId, decoded.deviceId, decoded.role)) || !(await isRealtimeAccountActive(decoded))) {
        sendAuthError(ws, "invalid_or_revoked_session", 4401);
        return;
      }

      if (draining || ws.readyState !== WebSocket.OPEN) return;
      const sessionConnection = registerSessionConnection(ws, decoded.userId, decoded.sessionId);
      if (!sessionConnection) {
        sendAuthError(ws, "too_many_realtime_connections", 4429);
        return;
      }

      const sub = { ws, userId: decoded.userId, role: decoded.role, viewingChatId: null as string | null };
      addSubscriber(sub);
      try { ws.send(JSON.stringify({ event: "connected", payload: { userId: decoded.userId, role: decoded.role } })); } catch { /* ignore */ }

      // Lightweight client signal: {"type":"chat:view","payload":{"chatId":"..."}} when a
      // chat room is on screen, chatId null (or "chat:view-end") when leaving. Used only
      // to suppress native push for the conversation the user is actively reading.
      const acceptMessage = incomingMessageBudget(ws, 120, 128 * 1024);
      ws.on("message", (data: Buffer, isBinary: boolean) => {
        if (ws.readyState !== WebSocket.OPEN || !acceptMessage(data.length) || isBinary) return;
        try {
          const text = data.toString("utf8").slice(0, 512);
          const parsed = JSON.parse(text) as { type?: unknown; payload?: { chatId?: unknown } };
          if (parsed?.type === "chat:view" && parsed.payload) {
            setSubscriberViewingChat(decoded.userId, ws, parsed.payload.chatId);
          } else if (parsed?.type === "chat:view-end") {
            setSubscriberViewingChat(decoded.userId, ws, null);
          }
        } catch { /* ignore malformed client signals */ }
      });

      const sessionHeartbeat = startSessionHeartbeat(ws, decoded);
      const cleanup = makeCleanup(() => {
        clearInterval(sessionHeartbeat);
        unregisterSessionConnection(sessionConnection);
        removeSubscriber(sub);
      });
      ws.on("close", cleanup);
      ws.on("error", cleanup);
    } catch {
      sendAuthError(ws, "realtime_auth_unavailable", 1011);
    } finally {
      releaseAuthentication();
    }
  });
  return {
    drain() {
      draining = true;
      for (const wss of [callsWss, eventsWss]) {
        for (const client of wss.clients) client.close(1012, "Service restarting");
      }
    },
    terminate() {
      for (const wss of [callsWss, eventsWss]) {
        for (const client of wss.clients) client.terminate();
      }
    },
  };
}
