# API compatibility and native release guidance

Current installed ATHOO clients use the existing `/api` contract. Never move
or remove legacy routes merely because a new API namespace is introduced.

## First v1 surface

GET/HEAD (and CORS preflight) for:

| Versioned route | Existing canonical route |
| --- | --- |
| `/api/v1/compatibility` | `/api/compatibility` |
| `/api/v1/categories` | `/api/categories` |
| `/api/v1/settings/public` | `/api/settings/public` |

Aliases run through the same ingress, security, rate-limit, cache and
maintenance middleware. Other versioned methods/routes return 404; don't
introduce aliases for auth, writes, signed media, billing, or WebSocket
upgrades without path-specific contract and security tests. Clients must not
blindly replace every `/api` prefix. No v2 route or legacy retirement date is
being announced. See [the discovery OpenAPI contract](../../lib/api-spec/compatibility.openapi.yaml).

## Native release policy

Request `GET /api/v1/compatibility?platform=android&version=2.2.0`
(or select ios). Omit both query parameters to discover available policies.
Native versions are canonical numeric major.minor.patch triplets, not OTA
commit identifiers. Invalid inputs return 400. The response is no-store.

Set optional environment values only after verifying actual accessible signed
release artifacts and a rollback plan:

- `APP_ANDROID_MIN_SUPPORTED_VERSION` / `APP_ANDROID_RECOMMENDED_VERSION`
- `APP_IOS_MIN_SUPPORTED_VERSION` / `APP_IOS_RECOMMENDED_VERSION`

Unset or invalid/inverted values produce no guidance for the affected OS.
Valid values compare independently: below_minimum, update_recommended,
supported. Missing policy gives not_configured. The API always reports
advisory enforcement; it does not reject credentials, sessions, old app
requests, or delete client data based on claims. No remote redirect URL is
returned. Release identifiers are not security controls.

## Before enabling any customer-facing forced update

Do not activate a forced-update screen in the currently installed app
without an accessible, signed APK/store release, both device upgrade
acceptance, native build identity validation, a rollback-compatible OTA and
offline/recovery behavior. First implement a non-blocking advisory prompt,
test rollback to an earlier API returning 404 and server/network outage,
then introduce critical-only blocking with owner approval, time-bounded
grace, status/retry/recovery and safe verified update destination. Never
replace account authorization with user-supplied version checks.

Keep policies blank in production until the replacement artifacts and
user journey are verified. To roll back this advisory phase, clear the
optional configuration; existing clients do not depend on the new paths.
