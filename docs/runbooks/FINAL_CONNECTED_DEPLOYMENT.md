# Athoo Final Connected Deployment

Use `ATHOO_V2_2_PRODUCTION_CERTIFICATION.zip` as the only Athoo V2.2 release candidate. Do not merge files from older ZIPs.

## 1. Certify the exact source

Use Node 22 and pnpm 10.33.2 from the committed workspace metadata:

```powershell
corepack enable
corepack prepare pnpm@10.33.2 --activate
pnpm install --frozen-lockfile
pnpm release:verify:code
pnpm mobile:doctor
pnpm mobile:export
```

Stop on the first failure. The dependency-backed typecheck, API/admin builds, Metro resolution and Expo export must pass before deployment.

## 2. Freeze one release identity

Commit the exact source and record the complete Git SHA and ZIP checksum:

```powershell
git status --short
git add .
git commit -m "Athoo V2.2 production certification integration"
git push origin main
$Commit = git rev-parse HEAD
Get-FileHash .\ATHOO_V2_2_PRODUCTION_CERTIFICATION.zip -Algorithm SHA256
```

Use one release version and the same `$Commit` for Render, Vercel and EAS.

Render configuration:

```text
RELEASE_VERSION=<release-version>
RELEASE_COMMIT_SHA=<full-git-sha>
```

Vercel configuration:

```text
VITE_RELEASE_VERSION=<same-release-version>
VITE_RELEASE_COMMIT_SHA=<same-full-git-sha>
```

`VERCEL_GIT_COMMIT_SHA` is also consumed automatically. The admin build publishes a safe, non-cacheable `/release.json` manifest. It contains no credentials.

EAS configuration:

```text
EXPO_PUBLIC_RELEASE_VERSION=<same-release-version>
EXPO_PUBLIC_RELEASE_COMMIT_SHA=<same-full-git-sha>
```

EAS also supplies `EAS_BUILD_GIT_COMMIT_HASH` and `EAS_BUILD_ID` when available. These are exposed only as non-secret build provenance in Expo Constants.

## 3. Configure production providers

Configure Render from `.env.production.example`. Never commit actual credentials. Required groups include:

- Neon PostgreSQL and migration controls
- JWT, refresh, session and OTP secrets
- Exact CORS origins
- Cloudflare R2 or another certified private storage adapter
- PostgreSQL durable queue
- Expo push and receipt endpoints
- SMTP and a phone-bound OTP channel
- TomTom or another configured map provider
- TURN URLs, username and credential
- Monitoring and escalation contacts
- Authenticated HTTPS malware scanner (`UPLOAD_SCAN_MODE=required`, `UPLOAD_SCANNER_URL`, `UPLOAD_SCANNER_TOKEN`)
- Upload quarantine maintenance and `UPLOAD_LEGACY_READ_POLICY=deny`
- Invoice verification secret and token/IP rate limits
- Release version, commit and build identity

For the current single Render API instance use:

```text
QUEUE_PROVIDER=postgres
CACHE_PROVIDER=memory
```

Do not scale to multiple API instances while using memory cache. Athoo V2.2 verification rejects horizontal scaling unless the active cache reports `horizontalScaleSafe=true`.

The external malware scanner is a required production dependency, not an optional UI feature. `/api/healthz/deep` must fail readiness when scanning is unsafe. Before enforcing `UPLOAD_LEGACY_READ_POLICY=deny`, inventory, scan and backfill all existing media into the verified-upload authorization records. Test real R2/GCS quarantine, locked snapshot, clean promotion, rejected deletion and stale-record cleanup.

## 4. Verify Neon before API rollout

Create a Neon restore point, then run:

```powershell
pnpm db:status
pnpm db:verify
pnpm db:integrity
```

The expected latest migration is:

```text
20260802_phase19_security_flow_performance.sql
```

Do not start the updated API when migration verification or integrity checks fail. The database must report all 53 migrations applied, zero pending migrations, no checksum drift and the exact Athoo V2.2 schema fingerprint used during certification.

## 5. Deploy Render and Vercel from the same commit

Confirm:

```text
https://<api-domain>/api/healthz
https://<api-domain>/api/healthz/deep
https://<admin-domain>/release.json
```

Deep health must report current migrations, database, queue, cache, storage, maps, email, OTP, push and `calls.productionReady=true`.

The API health identity and admin `/release.json` must contain the same release version and Git SHA. The admin deployment must return its configured security headers and `Cache-Control: no-store` for `/release.json`.

## 6. Run strict connected verification

Use controlled customer, provider and administrator accounts:

```powershell
$env:CONNECTED_API_BASE_URL="https://<api-domain>"
$env:CONNECTED_ADMIN_ORIGIN="https://<admin-domain>"
$env:CONNECTED_EXPECTED_RELEASE_VERSION="<release-version>"
$env:CONNECTED_EXPECTED_COMMIT_SHA="<full-git-sha>"
$env:CONNECTED_EXPECTED_API_INSTANCES="1"
$env:CONNECTED_MAX_FAILED_QUEUE_JOBS="0"
$env:CONNECTED_CUSTOMER_IDENTIFIER="<test-customer>"
$env:CONNECTED_CUSTOMER_PASSWORD="<test-password>"
$env:CONNECTED_PROVIDER_IDENTIFIER="<eligible-test-provider>"
$env:CONNECTED_PROVIDER_PASSWORD="<test-password>"
$env:CONNECTED_ADMIN_IDENTIFIER="<test-admin>"
$env:CONNECTED_ADMIN_PASSWORD="<test-password>"
$env:CONNECTED_OTP_TEST_PHONE="<controlled-registered-phone>"
# Only set this to a fresh code actually received through the configured provider.
$env:CONNECTED_OTP_TEST_CODE="<received-four-digit-code>"
$env:CONNECTED_EMAIL_TEST_TO="<controlled-email>"
$env:CONNECTED_STRICT="true"
pnpm runtime:verify:connected
```

The OTP proof requires a dedicated controlled account. Without a code, the verifier requests an OTP and records admission as unverified delivery (strict mode fails). Once the code arrives, rerun with the fresh code before expiry; this consumes it and may replace existing sessions on that test account. Never put the code in source control, a report or a public log. Remove the environment value immediately after use. No production proof is implied by a public `success: true` admission response.

This verifies:

- API and admin deployment provenance
- Admin security headers and exact CORS allowlist
- Neon-backed deep health and migration status
- PostgreSQL queue operation and failed-job threshold
- Cache safety for the declared instance count
- Map tiles, search, reverse geocoding and directions
- Provider broadcast eligibility
- TURN configuration returned to an authenticated provider
- Policy centers and admin governance queues
- Storage write/metadata/delete connectivity test
- Real upload-scanner clean PNG acceptance and safe EICAR signature rejection
- Map-provider connectivity test
- SMTP transport and one real test email
- One real phone-bound authentication OTP request

The controlled provider must be approved, active, have categories and coordinates, and not be busy.

The GitHub Actions workflow `.github/workflows/connected-runtime.yml` performs the same source, Neon, API, admin and provider checks. Store the controlled credentials and `CONNECTED_DATABASE_URL` only in the `production-verification` GitHub environment.

## 7. Build fresh native applications

From `athoo-app`:

```powershell
eas whoami
eas project:info
eas build --platform android --profile preview --clear-cache
eas build --platform ios --profile preview --clear-cache
```

Fresh native builds from the exact release commit are mandatory for notification sounds, Android channels, biometrics and WebRTC native configuration. Record each EAS build ID and source commit.

## 8. Complete physical-device evidence

Use the exact Athoo V2.2 ZIP and the same release commit used by Render, Vercel and EAS:

```powershell
pnpm device:evidence:init -- --artifact .\ATHOO_V2_2_PRODUCTION_CERTIFICATION.zip --release-version <release-version> --commit <full-git-sha>
```

Complete both build records and every case in `device-acceptance-evidence.json`, then validate:

```powershell
pnpm device:evidence:validate -- .\device-acceptance-evidence.json .\ATHOO_V2_2_PRODUCTION_CERTIFICATION.zip
```

The validator binds the evidence to the active candidate name, real non-zero ZIP checksum, exact Git commit, both native build IDs and both physical devices. Cross-role cases must identify the Android and iPhone used. It rejects generic evidence such as ΓÇ£OKΓÇ¥ or ΓÇ£PassedΓÇ¥, stale timestamps, missing cases, unknown cases and build/commit mismatches.

The physical matrix explicitly covers full map-tile rendering, canonical Pakistan location selection, saved-address reuse, fresh provider location on open/foreground, radius persistence and matching, single-accept broadcast behavior, rejected-offer recountering, scheduled-job safety and reminders, private refund evidence, immediate old-device revocation, biometric enable/unlock/disable, verified Cloudflare relay and two-way audio, secure-upload clean promotion and malware rejection, signed non-PII invoice QR verification, time-picker layout, bottom safe area, availability state animation, notification delivery and invoices with no tax.

HTTP verification does not prove actual Expo receipt, sound playback, killed-state deep links or two-way audio. Those remain mandatory physical-device checks.

## 9. Final decision

Complete the production evidence file and reference the passed device summary produced above:

```powershell
Copy-Item docs/qa/rc2-evidence-template.json rc2-evidence.json
# Set deviceEvidenceSummary to the relative path under release-evidence/.
pnpm rc2:decision .\rc2-evidence.json
```

The RC2 gate verifies that the device summary is schema v4, has status `passed`, and matches the same candidate ZIP, release version, Git commit and SHA-256.

Launch is prohibited unless the result is `GO`, every non-waivable gate passes, legal review is recorded, production credentials have been rotated, monitoring is active, and open P0/P1 defects are both zero.
