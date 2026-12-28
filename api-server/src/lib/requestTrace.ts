import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { RequestHandler } from "express";

type TraceContext = { requestId?: string; jobId?: string; jobName?: string };
const context = new AsyncLocalStorage<TraceContext>();

export function traceFields(): TraceContext {
  return context.getStore() ?? {};
}

/** An untrusted client must never choose the server's correlation identity. */
export const requestTrace: RequestHandler = (req, res, next) => {
  const requestId = randomUUID();
  req.id = requestId;
  res.setHeader("X-Request-Id", requestId);
  context.run({ requestId }, next);
};

export function withJobTrace<T>(jobId: string, jobName: string, fn: () => T): T {
  return context.run({ jobId, jobName }, fn);
}
