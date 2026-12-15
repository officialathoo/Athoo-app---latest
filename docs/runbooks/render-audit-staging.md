# Render audit staging

Use `render.staging.yaml` on `audit/security-verification-v2.2` to create a new Render Blueprint. Choose the custom Blueprint path when connecting the repository. The Blueprint creates `athoo-audit-api`, `athoo-audit-evolution` from `audit/security-verification`, and `athoo-audit-app-db`. Confirm the proposed changes list only these staging resources before applying. Both services require a manual deploy for subsequent commits.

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

The Blueprint is for WhatsApp OTP acceptance. Email, SMS, push, and map providers are disabled for this profile. A separate staging admin or mobile preview can be configured for device acceptance using the new API URL.

## Acceptance

1. Confirm the API health response identifies `audit-staging` and the expected app audit commit. Confirm the Evolution service is running its audit branch.
2. Create and pair the `AthooAudit` Baileys instance using a dedicated test sender. Scan the QR code from the test handset using the Evolution dashboard.
3. Request an OTP from the staging API for the configured test recipient. Confirm the code arrives over WhatsApp and verify it in the staging client. Record the result without the number, message code, or service credentials.
4. Run `pnpm db:status`, `pnpm db:verify`, and `pnpm db:integrity` from an authorized runtime with access to the staging app database. Complete Android and iOS device checks with builds configured for staging.
