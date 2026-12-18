import { createPurposeToken, getApiBase } from "./api";

type RealtimeMsg = { type: string; payload: Record<string, unknown> };
type Listener = (msg: RealtimeMsg) => void;

let ws: WebSocket | null = null;
let shouldReconnect = false;
let opening = false;
let generation = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<Listener>();

async function buildUrl(): Promise<string> { const base = getApiBase().replace(/^http/, "ws"); const token = await createPurposeToken("realtime"); return `${base}/api/ws/events?token=${encodeURIComponent(token)}`; }

function scheduleReconnect(): void {
  if (!shouldReconnect || reconnectTimer) return;
  reconnectTimer = setTimeout(() => { reconnectTimer = null; void openSocket(); }, 3000);
}

async function openSocket(): Promise<void> {
  if (!shouldReconnect || opening || (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN))) return;
  opening = true;
  const attempt = generation;
  try {
    const url = await buildUrl();
    if (!shouldReconnect || attempt !== generation) return;
    const socket = new WebSocket(url);
    ws = socket;
    socket.onmessage = (e) => {
      if (ws !== socket || attempt !== generation) return;
      try {
        const raw = JSON.parse(e.data as string);
        const msg: RealtimeMsg = { type: raw.event ?? raw.type ?? "", payload: raw.payload ?? raw };
        listeners.forEach((fn) => fn(msg));
      } catch { /* ignore malformed frames */ }
    };
    socket.onclose = () => {
      if (ws !== socket) return;
      ws = null;
      scheduleReconnect();
    };
    socket.onerror = () => { socket.close(); };
  } catch {
    if (attempt === generation) scheduleReconnect();
  } finally {
    opening = false;
    if (attempt !== generation && shouldReconnect) void openSocket();
  }
}

export const adminRealtime = {
  connect(): void {
    shouldReconnect = true;
    openSocket();
  },
  disconnect(): void {
    shouldReconnect = false;
    generation += 1;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    ws?.close();
    ws = null;
  },
  on(fn: Listener): () => void {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
};
