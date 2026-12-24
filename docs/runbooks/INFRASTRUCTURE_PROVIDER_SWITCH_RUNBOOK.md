# Infrastructure provider switch runbook

1. Configure the target provider credentials in the deployment secret manager.
2. Validate production readiness and connectivity before changing the selector.
3. Stop accepting new background work or calls when the provider is stateful.
4. Wait for queue jobs and active calls to drain.
5. Change the provider environment value.
6. Restart one instance first and check health, logs, queue stats, and call configuration.
7. Complete the rollout only after the canary instance passes.
8. Keep the previous provider available until rollback risk has passed.

Never change a queue or TURN provider during active traffic without draining. Never expose provider secrets to the mobile app or Admin Panel.

## Cache scaling gate

Keep `CACHE_PROVIDER=memory` while Render runs one API instance. Do not select `redis` merely because `REDIS_URL` exists; Phase 22 intentionally reports it as not configured until the shared adapter and cross-instance invalidation tests exist. Use `CACHE_PROVIDER=disabled` when diagnosing cache-related behavior. A future shared-cache rollout requires canary verification and a restart.

## Shared request quotas

For a staging or production API with multiple instances, set `RATE_LIMIT_STORE=redis` and configure `RATE_LIMIT_REDIS_URL` as a private service secret. Use the same `RATE_LIMIT_REDIS_NAMESPACE` and `JWT_SECRET` on all replicas of that environment. Give staging and production different namespaces. Keep `CACHE_PROVIDER=disabled` for multi-instance verification until a shared response cache exists.

The Redis user needs permission to load and run the rate limiter's scripts and read, increment, expire, decrement and delete its own quota keys. Keep credentials in the hosting platform configuration. Verify that deep readiness reports a ready, shared rate limiter. Check quotas against both staging API replicas before enabling production traffic.

With Redis mode enabled, protected requests return a temporary service error if Redis is unavailable. The shallow liveness endpoint remains available. Use an edge service for volumetric traffic filtering before requests reach the API.

