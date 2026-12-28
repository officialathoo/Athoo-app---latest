import express, { type NextFunction, type Request, type Response } from "express";
import { rateLimit, RateLimitStoreUnavailable, startRateLimitStore, stopRateLimitStore } from "../../src/lib/rateLimits";

const app = express();
const limit = { windowMs: 2_000, limit: 2 };
app.get("/quota", rateLimit("test-quota", limit), (_req, res) => res.sendStatus(204));
app.get("/separate", rateLimit("test-separate", limit), (_req, res) => res.sendStatus(204));
app.get("/bucket", rateLimit("api-ip", { ...limit, standardHeaders: true, legacyHeaders: true }), (_req, res) => res.sendStatus(204));
app.get("/account-bucket", rateLimit("api-token", { ...limit, standardHeaders: true, legacyHeaders: true }), (_req, res) => res.sendStatus(204));
app.use((error: Error, _req: Request, res: Response, next: NextFunction) => {
  if (error instanceof RateLimitStoreUnavailable) {
    res.sendStatus(503);
    return;
  }
  next(error);
});

startRateLimitStore()
  .then(() => {
    const server = app.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address && typeof address !== "string") process.send?.(address.port);
    });
    process.on("SIGTERM", () => {
      server.close(() => {
        stopRateLimitStore();
        process.exit(0);
      });
    });
  })
  .catch(() => process.exit(1));
