# Scoped public Redis cache

The optional `PUBLIC_CATEGORY_CACHE_PROVIDER=redis` adapter is intentionally limited to the **active public service category catalogue**. It leaves all protected routes and other cache consumers on their existing `CACHE_PROVIDER` behavior. This is not a certification of full shared caching or horizontal scalability.

Configuration (default remains the existing in-process cache):
- `PUBLIC_CATEGORY_CACHE_PROVIDER=inherit` (default) or `redis`.
- `PUBLIC_CATEGORY_REDIS_URL=rediss://...` in production/staging; provision only an existing authorized TLS Redis endpoint.
- `PUBLIC_CATEGORY_REDIS_HMAC_KEY`: unique, securely generated secret of at least 32 bytes, shared only by replicas of this service. Never reuse JWT or rate-limit signing keys.
- `PUBLIC_CATEGORY_CACHE_TTL_MS=2500`: 15% jitter; maximum 30 seconds.

Key schema: `cache:<environment>:public-platform:v1:categories:<HMAC-SHA256>:generation` and the corresponding `:value` key. The only namespace currently supported in application wiring is the public catalogue (not private/tenant/user data). The value is an authenticated envelope. HMAC covers the complete key, generation, and exact base64url-encoded JSON bytes; verify before parsing. Values are bounded to 256 KiB. Creator identity is excluded from public category responses and customer/provider category-change events.

A read requires one MGET if cached and coalesces concurrent loads within each API process. On miss, it loads the source of truth and atomically stores only if the generation still matches. Writes invalidate the shared value with an atomic script and generation rotation. An outage opens a short circuit and falls back to the database; protected/write authorization is unchanged. If invalidation fails, stale public data is bounded by TTL. Redis connection queue and command timeouts are bounded. Other consumers are not migrated by this change.

Redis ACL: use a dedicated service user restricted to this exact key-prefix pattern, with only MGET, GET, SET, DEL and the fixed-script EVAL needed by this adapter (plus connection handshake commands supported by the selected Redis deployment). Deny administrative/destructive commands and all other keyspaces. Treat Redis scripting permissions as privileged; do not share service credentials. Verify ACL restrictions with the actual endpoint, including negative cross-key and admin-command checks. Do not expose Redis to unrestricted ingress.

Before activation: run release gate, local isolated Redis coalescing/invalidation tests, connected TLS and ACL tests, cache-hit and outage tests, then compare p50/p95/p99 on a controlled environment. Revert by selecting `inherit` and redeploying. No production cache or quota store is enabled automatically.
