# ATHOO security and latency plan

The [master engineering checklist](../qa/MASTER_ENGINEERING_CHECKLIST.md) tracks current deduplicated acceptance gates and the most recent independently executed evidence. This document retains architecture proposals and design constraints.

This plan distinguishes controls found in source, patches in the audit branch, and infrastructure changes that require a staging rollout. Measure p95 from the same client region on warmed API and database instances. Report cold starts and mobile network latency independently. The initial target is under 100 ms at the edge for warmed, representative synchronous reads. Measure login, uploads, payment confirmation and third-party delivery separately.

## Findings by impact

| Priority | Evidence from source | Action |
| --- | --- | --- |
| High | Report creation accepted caller-supplied booking and reported account identifiers before checking the reporter's relationship to them. Report review accepted arbitrary status values and used a second lookup after updating. | Audit patch requires booking membership, derives the counterpart on the server, bounds text and status values, and returns the updated row from the same SQL statement. |
| High | Session verification uses locally verified 15-minute HS256 access JWTs and DB-backed revocation, MFA, account status and device checks. Refresh rotates by atomically replacing the previous token hash. The baseline has no asymmetric verification keyset for an edge gateway. | Audit patch selects only the columns the checks need and adds opt-in ES256 access-token issuance, a locally loaded verification keyring, public JWKS endpoint and HS256 migration compatibility. Purpose tokens retain their previous scheme. Gateway integration and retirement of HS256 require coordinated staging; origin revocation and authorization remain enforced. |
| High | PostgreSQL uses parameterized Drizzle expressions and a pool. Ownership controls are route-specific. The code has no platform-wide tenant registry and no verified database row-level isolation or workload mTLS boundary. | Define tenant membership first. Stage separate non-owner app, migration, queue and reporting roles; add transaction-scoped tenant context, policy tests and verified service identities before enabling enforcement. |
| High availability | Redis-backed limits are optional fixed-window counters. The shared store currently fails closed, including public reads. The global limiter and route-specific limiter can add separate Redis calls. | Audit patch adds an opt-in Redis TIME-based atomic token bucket for the two global IP and credential budgets, dedicated HMAC secret, TLS requirement, and bounded anonymous-public fallback. Existing route-specific quotas are preserved and may incur additional network calls. Default settings remain unchanged until real Redis staging passes. |
| High availability | Process shutdown waited for HTTP and did not put an independent hard bound on upgraded connections and background work. | Audit patch closes WebSockets with a reconnect signal, rejects new upgrades, drains HTTP and queue work, and enforces a hard deadline. |
| Performance | PostgreSQL connections are pooled; health and request statistics exist. Public marketing cached raw query variants in process and categories went to PostgreSQL for every request. Shared Redis cache is explicitly unimplemented. | Audit patch canonicalizes public cache variants, adds TTL jitter and avoids stale refills. Category reads now coalesce local cache misses. The database statement budget is configurable and opt-in until validated with the pooler. |
| Performance | CORS configuration parsing ran in the request path; CSP and HSTS are set by API Helmet and the admin container sets CSP. Managed edge TLS protocol, load-balancer settings, private origin ingress and effective admin headers still need deployment verification. | Audit patch builds the CORS set once and returns safe 400/413 parser responses. Keep origin headers during gateway rollout. Check the rendered deployment for one consistent policy before centralizing headers. |

Treat legacy account phone changes as a separate release gate. The existing routes require a full delivery, ownership, attempt-limit and concurrent verification review before they can be certified.

## Cache and limiter key contracts

| Scope | Key | Implementation status |
| --- | --- | --- |
| Public marketing | `public:v1:/api/marketing/{resource}:{audience}`, where audience is `all`, `customer` or `provider` | Process-local, 2.5 s default with ±15% jitter. Authorization or session cookies bypass. |
| Active category catalog | One process-local entry for active categories. | Coalesces concurrent loads. Admin writes invalidate it. 2.5 s default with ±15% jitter. |
| Current shared quota | `rl:{namespace}:{scope}:{base64url(HMAC-SHA256(secret, domain + identity))}` | Existing fixed-window store for route-specific limits and default globals. Use separate namespaces per environment and a dedicated secret. Rotate deliberately because changing the secret resets active buckets. |
| Optional atomic global quota | `rl:{namespace}:public-platform:v2:{scope}:{digest}` | HMAC of version, namespace, scope, server-derived identity; Redis TIME and expiring hash state. One Lua operation per budget in steady state, with separate IP and token budgets. |
| Proposed shared cache | `cache:{env}:{tenant}:v1:{entity}:{kid}:{digest}` | Digest covers a canonical tuple of environment, server-authorized tenant, entity and normalized projection arguments. Begin with tenant `public` and field-allowlisted catalog data. |
| Proposed authenticated quota | `rl:{env}:{tenant}:v2:{scope}:{kid}:{digest}` | Digest uses a separate quota secret over server-authorized tenant, credential identifier digest and policy group. Route cost is an input to the atomic script, so expensive routes spend more of the same budget. |

Use separate Redis ACL principals for cache and quota. Limit their key patterns and commands. Use certificate-verified TLS, keep administrative commands away from application users, and allow only the script execution needed by the limiter. Cap response bytes, verify signed cache envelopes before JSON decoding, and bind the envelope signature to key, version and expiry. Do not store raw bearer tokens, personal identifiers, payment data or private account rows in shared cache. Pass read permissions before lookup. Use explicit invalidation after writes and keep cache lifetimes short enough for the documented freshness requirement.

At the edge, use coarse IP and provider-supported abuse signals and document how trusted proxy addresses are established. The audit code implements one atomic Redis token-bucket operation per global budget, not a combined per-tenant limit. True route-cost weighting and a single combined application-budget round trip remain dependent on the tenant identity design. Return 429 with Retry-After and quota headers. On a store outage, only explicitly allowlisted public reads may use a smaller bounded in-process budget. Authentication, writes and financial endpoints must keep fail-closed behavior and return a short Retry-After with 503 on store unavailability. Before enabling per-tenant quotas, establish who owns the tenant identifier and reject unknown or mismatched claims.

## Proposed load-balancer and timeout settings

These are staging starting values. The Render service currently uses managed ingress. The audit branch does not provision another load balancer.

| Boundary | Proposed staging setting |
| --- | --- |
| Internet edge | TLS 1.3 and HTTP/2. Enable HTTP/3 where the chosen edge supports it. Apply HSTS and the app-specific CSP at the edge. Use report-only CSP first and confirm app images, admin forms, websocket connections and downloads. |
| Edge to origin | Verified TLS. Require mTLS or workload identity with a private origin listener when the platform supports it. Discard external identity headers, including tenant assertions. Keep origin schema and authorization enforcement even after moving cheap rejection checks to the gateway. |
| Routing | Least-connections or latency-aware selection if available. Use shallow liveness and a lightweight dependency-aware readiness probe. Start with 5 s intervals, 1 s probe timeout and two consecutive failing probes. Keep the existing deep diagnostics on their own limited cadence. |
| HTTP application traffic | Start with 500 ms upstream connect, 4 s response/write budget and a client budget of at least 6 s for ordinary API calls. Stage this by route. Keep separate login/OTP, direct upload and WebSocket budgets. For HTTP keep-alive use 10 s at the proxy and at least 15 s at the origin. |
| Database | Keep the connection pool, size its max across all replicas against the database budget including maintenance connections, and separate interactive from long-running job budgets. Test a 1.5 s SQL statement timeout on the interactive role. Enable `DB_STATEMENT_TIMEOUT_MS` only after pgbouncer startup-parameter and worker testing. Prefer a PostgreSQL role setting if the pooler cannot forward startup parameters. |
| Drain and retries | Begin with the audit code's 10 s hard application drain. Set a longer termination grace period at the platform. Use at most one bounded, jittered retry for idempotent requests when time remains. Validate realtime reconnection with both app roles before rollout. |

Use short signing-key overlap for asymmetric JWTs. Publish public verification keys before changing the signing key, keep the issuer, audience, token purpose and expiry checks, and stop accepting the previous signing key when the last valid token expires. Let gateways cache JWKS with a bounded refresh on unknown key IDs. Keep current mutable session, account and device checks at the authenticated origin.

## Verification gates

1. Run the repository release code checks and the cache singleflight and invalidation tests. Separately confirm CI passed for the exact commit being reviewed.
2. Use only confirmed audit-staging or disposable local environments. Run the existing bounded smoke test after confirming the staging release identity. Compare p50, p95, p99, error rate and cache hit ratio per route before and after enabling changes. Capture cold-start results separately. Use representative peak concurrency and low-to-high incremental steps with a defined stop threshold.
3. With seeded staging accounts, verify booking report membership and invalid input handling, read-only admin roles, device binding and immediate user/session revocation. Test that authenticated cache lookups cannot expose another account or tenant and that invalid signatures and expired entries become misses.
4. In isolated staging, validate quota boundary values with controlled integration tests and simulated Redis failures, plus TLS and CSP/HSTS scanning. Verify proxy header handling, draining and reconnection using ordinary requests and test calls.
5. Check small and large devices, dark/light and English/Urdu, slow connections and failed retries. Confirm Wallet balance states, provider discovery pagination and booking report submission with test identities. Keep test runs free of real payments or real customer data.
6. Monitor route p95/p99, auth errors, 429/503 rates, Redis timeouts and evictions, pool wait and SQL durations, queue delay, event-loop lag and reconnects. Use route templates and avoid personal identifiers in metric labels.

## Release boundaries

The audit patches are local source changes, not deployed infrastructure. No gateway, mTLS, tenant registry/RLS, shared response-cache adapter, Redis ACL policies, live load test, connected-service verification, or signed mobile build has been certified by these changes. Existing origin validation and headers are kept intentionally: moving checks to an unverified gateway would remove defense in depth. Production settings and flags must not be enabled until an isolated staging environment, approved identities and dependencies are verified.
