// A synchronous lease protects against taps in the same render frame. Releasing
// an old lease must never unlock a newer operation.
export function createOperationGate() {
  let active: symbol | undefined;
  return {
    isActive: () => active !== undefined,
    acquire(): (() => void) | undefined {
      if (active) return;
      const lease = Symbol();
      active = lease;
      return () => { if (active === lease) active = undefined; };
    },
  };
}

export function createLatestOperation() {
  let current: AbortController | undefined;
  const cancel = () => {
    current?.abort();
    current = undefined;
  };
  return {
    cancel,
    begin() {
      cancel();
      const controller = new AbortController();
      current = controller;
      return {
        signal: controller.signal,
        isCurrent: () => current === controller && !controller.signal.aborted,
        cancel: () => { if (current === controller) cancel(); },
      };
    },
  };
}

export function parseWholeRupees(input: string, minimum = 0, maximum = Number.MAX_SAFE_INTEGER): number | undefined {
  const trimmed = input.trim();
  if (!/^\d+$/.test(trimmed)) return;
  const amount = Number(trimmed);
  return Number.isSafeInteger(amount) && amount >= minimum && amount <= maximum ? amount : undefined;
}

// Preserve an ID only for an identical payload. Editing a plan, period,
// payment reference or receipt after a failed request starts a new identity.
export function createPayloadRetryIdentity() {
  let previous: { payload: string; id: string } | undefined;
  return {
    get(payload: string, createId: () => string) {
      if (previous?.payload !== payload) previous = { payload, id: createId() };
      return previous!.id;
    },
    clear() { previous = undefined; },
  };
}
