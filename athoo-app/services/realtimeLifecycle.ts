export type RealtimeMessage = { type: string; payload: any };
type Socket = Pick<WebSocket, "readyState" | "onopen" | "onmessage" | "onclose" | "onerror" | "send" | "close">;
type Timer = ReturnType<typeof setTimeout>;

type Options = {
  getTicket: (signal: AbortSignal) => Promise<string | null>;
  openSocket: (ticket: string) => Socket;
  onMessage: (message: RealtimeMessage) => void;
  onUnauthorized: () => void;
  setTimer?: (callback: () => void, ms: number) => Timer;
  clearTimer?: (timer: Timer) => void;
  random?: () => number;
  connectTimeoutMs?: number;
};

/** One connection attempt, socket and reconnect timer per active session.
 * Native WebSocket callbacks and ticket requests may finish after close/abort;
 * ownership is checked before any state change or event delivery. */
export function createRealtimeLifecycle(options: Options) {
  const schedule = options.setTimer ?? setTimeout;
  const cancel = options.clearTimer ?? clearTimeout;
  const random = options.random ?? Math.random;
  let enabled = false;
  let generation = 0;
  let pending: AbortController | null = null;
  let socket: Socket | null = null;
  let retryTimer: Timer | null = null;
  let connectTimer: Timer | null = null;
  let attempts = 0;
  let viewingChatId: string | null = null;

  const clearRetry = () => { if (retryTimer !== null) cancel(retryTimer); retryTimer = null; };
  const clearConnect = () => { if (connectTimer !== null) cancel(connectTimer); connectTimer = null; };
  const owns = (wave: number, ws?: Socket) => enabled && wave === generation && (!ws || socket === ws);
  function detach(ws: Socket) {
    ws.onopen = null;
    ws.onmessage = null;
    ws.onclose = null;
    ws.onerror = null;
    try { ws.close(); } catch {}
  }

  function stop() {
    enabled = false;
    generation++;
    clearRetry();
    clearConnect();
    const controller = pending;
    pending = null;
    controller?.abort();
    const previous = socket;
    socket = null;
    if (previous) detach(previous);
    attempts = 0;
    viewingChatId = null;
  }

  function announce(ws: Socket) {
    if (ws.readyState !== 1) return;
    try {
      ws.send(JSON.stringify(viewingChatId
        ? { type: "chat:view", payload: { chatId: viewingChatId } }
        : { type: "chat:view-end" }));
    } catch {}
  }

  function retry(wave: number) {
    if (!owns(wave) || retryTimer !== null || pending || socket) return;
    attempts = Math.min(attempts + 1, 10);
    const base = Math.min(1000 * 2 ** attempts, 30_000);
    const delay = Math.min(30_000, Math.round(base * (0.8 + 0.4 * random())));
    const scheduled = schedule(() => {
      if (retryTimer !== scheduled || !owns(wave)) return;
      retryTimer = null;
      void connect();
    }, delay);
    retryTimer = scheduled;
  }

  function disconnected(wave: number, ws: Socket, unauthorized = false) {
    if (!owns(wave, ws)) return;
    clearConnect();
    socket = null;
    detach(ws);
    if (unauthorized) {
      stop();
      options.onUnauthorized();
    } else retry(wave);
  }

  async function connect() {
    if (!enabled || pending || socket || retryTimer !== null) return;
    const wave = generation;
    const controller = new AbortController();
    pending = controller;
    try {
      const ticket = await options.getTicket(controller.signal);
      if (!owns(wave) || pending !== controller) return;
      pending = null;
      if (!ticket) { stop(); return; }
      const ws = options.openSocket(ticket);
      socket = ws;
      let closingAfterError = false;
      ws.onopen = () => {
        if (!owns(wave, ws) || closingAfterError) return;
        clearConnect();
        attempts = 0;
        announce(ws);
      };
      ws.onmessage = evt => {
        if (!owns(wave, ws)) return;
        try {
          const raw = typeof evt.data === "string" ? JSON.parse(evt.data) : null;
          const parsed: RealtimeMessage = { type: raw?.type || raw?.event, payload: raw?.payload };
          if (typeof parsed.type !== "string" || !parsed.type) return;
          // RN does not always preserve custom close codes. The server's
          // auth:error signal must still invalidate the current session once.
          if (parsed.type === "auth:error") {
            const reason = String(parsed.payload?.reason || "").toLowerCase();
            if (reason.includes("session") || reason.includes("auth") || reason.includes("token")) {
              disconnected(wave, ws, true);
              return;
            }
          }
          options.onMessage(parsed);
        } catch {}
      };
      ws.onclose = event => disconnected(wave, ws, event.code === 4401);
      const armDeadline = (ms: number) => {
        clearConnect();
        const deadline = schedule(() => {
          if (connectTimer !== deadline || !owns(wave, ws)) return;
          connectTimer = null;
          disconnected(wave, ws);
        }, ms);
        connectTimer = deadline;
      };
      ws.onerror = () => {
        if (!owns(wave, ws) || closingAfterError) return;
        closingAfterError = true;
        // Preserve the native close event (including 4401) if it arrives.
        // Some mobile transports never emit close on error, so bound the wait.
        armDeadline(2_000);
        try { ws.close(); } catch { disconnected(wave, ws); }
      };
      armDeadline(options.connectTimeoutMs ?? 15_000);
    } catch {
      if (pending === controller) pending = null;
      if (owns(wave)) retry(wave);
    }
  }

  return {
    start() {
      if (enabled) return;
      enabled = true;
      attempts = 0;
      void connect();
    },
    stop,
    isOpen() { return !!socket && socket.readyState === 1; },
    setViewingChat(chatId: string | null) {
      const normalized = typeof chatId === "string" && chatId.trim() ? chatId.trim().slice(0, 120) : null;
      if (normalized === viewingChatId) return;
      viewingChatId = normalized;
      if (socket) announce(socket);
    },
  };
}
