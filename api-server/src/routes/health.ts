import { Router, type IRouter } from "express";
import { eq, sql } from "drizzle-orm";
import { db, pool } from "@workspace/db";
import { serviceAreasTable } from "@workspace/db/schema";
import { HealthCheckResponse } from "@workspace/api-zod";
import { getMigrationHealth } from "../lib/databaseMigrations";
import { queueStats } from "../lib/queue";
import { bookingSweeperStats } from "../lib/bookingSweeper";
import { runtimeMetricsSnapshot } from "../lib/runtimeMetrics";
import { getRuntimeEmailConfigurationStatus } from "../lib/email";
import { getMapConfigurationStatus } from "../lib/mapConfiguration";
import { getRuntimeMapOverrides } from "../lib/mapRuntime";
import { getRuntimePushConfigurationStatus } from "../lib/push";
import { getOtpDeliveryConfigurationStatus } from "../lib/otpDelivery";
import { getStorageConfigurationStatus } from "../lib/storageProvider";
import { getRateLimitStoreStatus } from "../lib/rateLimits";
import { getReleaseIdentity } from "../lib/releaseIdentity";
import { getInfrastructureProviderStatus } from "../lib/infrastructureConfiguration";
import { getUploadScannerStatus } from "../lib/uploadScanner";
import { uploadSecurityMaintenanceStats } from "../lib/uploadSecurityMaintenance";
import { hasMetricsAccess } from "../lib/metricsAccess";

const router: IRouter = Router();

router.get("/healthz", (_req, res) => {
  const data = HealthCheckResponse.parse({ status: "ok" });
  res.json({ ...data, release: getReleaseIdentity() });
});

// The operator-facing deep certification remains strict. Traffic readiness is
// independent only when new uploads are explicitly paused and fail closed.
async function coreReadiness() {
  const startedAt = Date.now();
  const result = await db.execute(sql`SELECT 1 AS ok`);
  const database = { ok: true, latencyMs: Date.now() - startedAt, rows: result.rows?.length ?? 0 };
  const migrations = await getMigrationHealth();
  const [areaSummary] = await db.select({ active: sql<number>`count(*)::int` })
    .from(serviceAreasTable).where(eq(serviceAreasTable.isActive, true));
  const activeServiceAreas = Number(areaSummary?.active || 0);
  const serviceAreas = { ok: activeServiceAreas > 0, active: activeServiceAreas };
  const rateLimit = getRateLimitStoreStatus();
  const uploadScanner = getUploadScannerStatus();
  const deployed = ["production", "staging"].includes(String(process.env.NODE_ENV || "").trim().toLowerCase());
  const coreHealthy = migrations.ok && rateLimit.ready && (!deployed || serviceAreas.ok);
  const certified = coreHealthy && (!deployed || uploadScanner.productionSafe);
  const safeUploadPause = deployed && uploadScanner.uploadsPaused
    && uploadScanner.mode === "required" && !uploadScanner.temporaryBypass;
  const ready = coreHealthy && (!deployed || uploadScanner.productionSafe || safeUploadPause);
  return { database, migrations, serviceAreas, rateLimit, uploadScanner, certified, ready, safeUploadPause };
}

router.get("/healthz/ready", async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const core = await coreReadiness();
    const { error: migrationError, ...publicMigrations } = core.migrations;
    res.status(core.ready ? 200 : 503).json({
      status: !core.ready ? "unavailable" : core.safeUploadPause ? "ready_with_uploads_paused" : "ready",
      securityCertificationReady: core.certified,
      release: getReleaseIdentity(),
      checks: {
        database: core.database,
        migrations: { ...publicMigrations, ...(migrationError ? { error: "Migration check failed" } : {}) },
        serviceAreas: core.serviceAreas, rateLimit: core.rateLimit, uploadScanner: core.uploadScanner,
      },
    });
  } catch {
    res.status(503).json({ status: "unavailable", securityCertificationReady: false, checks: { database: { ok: false, error: "Database readiness check failed" } } });
  }
});

router.get("/healthz/deep", async (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const { database, migrations, serviceAreas, rateLimit, uploadScanner, certified } = await coreReadiness();
    const [runtimeMapOverrides, emailStatus, pushStatus, otpDeliveryStatus] = await Promise.all([
      getRuntimeMapOverrides(),
      getRuntimeEmailConfigurationStatus(),
      getRuntimePushConfigurationStatus(),
      getOtpDeliveryConfigurationStatus(),
    ]);
    const infrastructure = getInfrastructureProviderStatus();
    const { error: migrationError, ...publicMigrations } = migrations;
    const { lastError: queueError, handlers: _handlers, ...publicQueue } = queueStats();
    const { lastError: sweeperError, ...publicSweeper } = bookingSweeperStats();
    const { lastError: maintenanceError, ...publicMaintenance } = uploadSecurityMaintenanceStats();
    res.status(certified ? 200 : 503).json({
      status: certified ? "ok" : "degraded",
      uptimeSeconds: Math.round(process.uptime()),
      release: getReleaseIdentity(),
      checks: {
        database,
        migrations: { ...publicMigrations, ...(migrationError ? { error: "Migration check failed" } : {}) },
        serviceAreas,
        queue: { ...publicQueue, lastError: queueError ? "Queue check failed" : null },
        cache: infrastructure.cache,
        rateLimit,
        bookingSweeper: { ...publicSweeper, lastError: sweeperError ? "Booking maintenance failed" : null },
        email: emailStatus,
        maps: getMapConfigurationStatus(runtimeMapOverrides),
        push: pushStatus,
        storage: getStorageConfigurationStatus(),
        uploadScanner,
        uploadSecurityMaintenance: { ...publicMaintenance, lastError: maintenanceError ? "Upload maintenance failed" : null },
        otpDelivery: otpDeliveryStatus,
        calls: infrastructure.calls,
      },
    });
  } catch {
    res.status(503).json({
      status: "degraded",
      uptimeSeconds: Math.round(process.uptime()),
      checks: { database: { ok: false, error: "Database readiness check failed" } },
    });
  }
});

router.get("/healthz/metrics", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!hasMetricsAccess(process.env.METRICS_TOKEN, req.headers["x-metrics-token"], process.env.NODE_ENV)) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  res.json({
    status: "ok",
    runtime: runtimeMetricsSnapshot(Number(req.query.limit || 25)),
    databasePool: { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount },
    queue: queueStats(),
    bookingSweeper: bookingSweeperStats(),
  });
});

export default router;
