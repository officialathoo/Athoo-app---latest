# Render audit staging

Use `render.staging.yaml` on `audit/security-verification-v2.2` to create a new Render Blueprint. Choose the custom Blueprint path when connecting the repository. The Blueprint creates `athoo-audit-api`, `athoo-audit-evolution` from `audit/security-verification`, `athoo-audit-app-db`, and the private `athoo-audit-rate-limits` Key Value instance. Confirm the proposed changes list only these staging resources before applying. Both services require a manual deploy for subsequent commits.

## Inputs

| Render setting | Staging value |
| --- | --- |
| Evolution `DATABASE_CONNECTION_URI` | Connection URI for a separate, empty PostgreSQL database dedicated to Evolution staging. The Blueprint provisions the app database independently. |
| API `OTP_TEST_RECIPIENT` | One designated test mobile number in international Pakistani format, beginning with `+923`. |
| API `ADMIN_BASE_URL`, `CORS_ORIGINS` | HTTPS origin of the staging admin or test client. For API-only checks with no web client, use the staging API origin for both. |
| API `STORAGE_S3_*` | Test bucket and credentials scoped to that bucket. Use the provider's HTTPS S3-compatible endpoint and enter `true` or `false` for path-style access. |
| API `UPLOAD_SCANNER_URL`, `UPLOAD_SCANNER_TOKEN` | HTTPS URL and token for a staging scanner. Upload scanning is required. |
| API `TURN_URLS`, `TURN_USERNAME`, `TURN_CREDENTIAL` | Staging TURN settings required by the existing deployment validator. |

Enter these values in Render. The Evolution key is generated on that service and referenced by the API. Keep production databases, production Evolution credentials, and production storage out of the staging services. Stop before applying if Render proposes a paid plan or any existing production resource.

The API reads the private Key Value URL through the Blueprint. Staging uses a dedicated rate-limit namespace and disables the process-local response cache. Public access to Key Value is closed, and quota keys are retained until expiry even under memory pressure.

The Blueprint is for WhatsApp OTP acceptance. Email, SMS, push, and map providers are disabled for this profile. A separate staging admin or mobile preview can be configured for device acceptance using the new API URL.

## Acceptance

1. Confirm the API health response identifies `audit-staging` and the expected app audit commit. Confirm the Evolution service is running its audit branch.
2. Create and pair the `AthooAudit` Baileys instance using a dedicated test sender. Scan the QR code from the test handset using the Evolution dashboard.
3. Request an OTP from the staging API for the configured test recipient. Confirm the code arrives over WhatsApp and verify it in the staging client. Record the result without the number, message code, or service credentials.
4. Run `pnpm db:status`, `pnpm db:verify`, and `pnpm db:integrity` from an authorized runtime with access to the staging app database. Complete Android and iOS device checks with builds configured for staging.


## Staging performance smoke

Confirm `/api/health` reports `rateLimit.provider=redis`, `ready=true` and `sharedAcrossInstances=true`. Set the staging API origin and run the bounded smoke check below. The script checks the deployment identity before sending measurement traffic.

```bash
PERF_API_BASE_URL=https://YOUR-AUDIT-API.onrender.com \
PERF_EXPECTED_DEPLOYMENT_ENVIRONMENT=audit-staging \
PERF_CONCURRENCY=3 PERF_REQUESTS_PER_ROUTE=20 \
PERF_ROUTES=/api/healthz,/api/categories,/api/settings/public \
pnpm performance:smoke
```

Record p95 and error rate after the staging service wakes up. The free staging profile has one API instance. Test two independently running replicas with the same Redis namespace in an isolated environment when verifying quota sharing. Real device push acceptance also needs a staging build and a test push provider configuration.
