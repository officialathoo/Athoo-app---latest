import { EMPTY_INVOICE_BUSINESS, parseInvoiceBusiness, type InvoiceBusiness } from "../domain/invoiceBusiness";
import { currentCommissionLimit, type CommissionLimitChange } from "../domain/commissionDeadline";
import crypto from "crypto";
import { db } from "@workspace/db";
import { appSettingsTable, usersTable, type User } from "@workspace/db/schema";
import { eq } from "drizzle-orm";
import { isInProcessCacheEnabled } from "./infrastructureConfiguration";
import { createPublicReadCache } from "./publicReadCache";

const SETTINGS_KEY = "platform";

// ─── In-process settings cache ────────────────────────────────────────────────
// getPlatformSettings is called on every booking, broadcast, and dashboard
// request. Without a cache, each request hits the DB unnecessarily.
// Cache is busted immediately when savePlatformSettings() is called.
const SETTINGS_CACHE_TTL_MS = 60_000; // Cache-aside with jitter and one in-flight read.
const platformSettingsCache = createPublicReadCache(() => loadPlatformSettings(db), SETTINGS_CACHE_TTL_MS);

export function bustSettingsCache(): void {
  platformSettingsCache.invalidate();
}

export type PlatformSettings = {
  commissionRate: number;
  defaultCommissionLimit: number;
  commissionLimitUpdatedAt?: string;
  commissionLimitSchedule: CommissionLimitChange[];
  platformName: string;
  supportPhone: string;
  supportEmail: string;
  invoiceBusiness: InvoiceBusiness;
  maintenanceMode: boolean;
  defaultVisitCharge: number;
  maxBookingsPerDay: number;
  appVersion: string;
  minBookingNoticeHours: number;
  bookingBeforeBufferMinutes: number;
  bookingAfterBufferMinutes: number;
  bookingMaxAdvanceDays: number;
  bookingSameDayEnabled: boolean;
  allowGuestBrowsing: boolean;
  providerAutoApprove: boolean;
  bookingCancellationWindowHours: number;
  // Broadcast
  broadcastTTLMinutes: number;
  broadcastInitialRadiusKm: number;
  broadcastExpansionRadiusKm: number;
  broadcastExpandAfterMinutes: number;
  // Negotiation
  maxNegotiationRounds: number;
  // Premium
  premiumCommissionDiscountPercent: number;
  premiumPriorityBoost: boolean;
  premiumProfileBadgeEnabled: boolean;
  // Service area
  defaultServiceRadiusKm: number;
  // Cancellation fees
  customerCancellationFee: number;
  providerCancellationPenalty: number;
  // Inactivity lifecycle. Permanent deletion is deliberately not automatic.
  inactivityLifecycleEnabled: boolean;
  inactivityWarningDays: number;
  inactivityRestrictionDays: number;
  inactivityReviewDays: number;
  // Runtime map provider control. Secrets remain in deployment environment.
  mapRuntimeConfigurationEnabled: boolean;
  mapPrimaryProvider: string;
  mapTileProvider: string;
  mapSearchProvider: string;
  mapReverseProvider: string;
  mapDirectionsProvider: string;
  mapProviderFallbackEnabled: boolean;
  mapSearchFallbackProvider: string;
  mapReverseFallbackProvider: string;
  mapDirectionsFallbackProvider: string;
  // Runtime communication provider control. Credentials remain in deployment environment.
  communicationRuntimeConfigurationEnabled: boolean;
  emailProvider: string;
  pushProvider: string;
};

export function generateId(): string {
  return crypto.randomUUID();
}

export const DEFAULT_PLATFORM_SETTINGS: PlatformSettings = {
  commissionRate: 10,
  defaultCommissionLimit: 5000,
  commissionLimitSchedule: [],
  platformName: "Athoo",
  supportPhone: "+92 339 0051068",
  supportEmail: "support@athoo.pk",
  invoiceBusiness: EMPTY_INVOICE_BUSINESS,
  maintenanceMode: false,
  defaultVisitCharge: 200,
  maxBookingsPerDay: 10,
  appVersion: "2.0.0",
  minBookingNoticeHours: 1,
  bookingBeforeBufferMinutes: 60,
  bookingAfterBufferMinutes: 30,
  bookingMaxAdvanceDays: 90,
  bookingSameDayEnabled: true,
  allowGuestBrowsing: true,
  providerAutoApprove: false,
  bookingCancellationWindowHours: 1,
  // Keep broadcasts open long enough for background push delivery and the
  // configured expansion pass. This must stay aligned with the admin/mobile
  // defaults; the former 3-minute API fallback expired requests before the
  // default 5-minute expansion job could ever run.
  broadcastTTLMinutes: 30,
  broadcastInitialRadiusKm: 30,
  broadcastExpansionRadiusKm: 50,
  broadcastExpandAfterMinutes: 5,
  maxNegotiationRounds: 3,
  premiumCommissionDiscountPercent: 0,
  premiumPriorityBoost: true,
  premiumProfileBadgeEnabled: true,
  defaultServiceRadiusKm: 25,
  customerCancellationFee: 0,
  providerCancellationPenalty: 0,
  inactivityLifecycleEnabled: true,
  inactivityWarningDays: 60,
  inactivityRestrictionDays: 90,
  inactivityReviewDays: 180,
  mapRuntimeConfigurationEnabled: false,
  mapPrimaryProvider: "environment",
  mapTileProvider: "environment",
  mapSearchProvider: "environment",
  mapReverseProvider: "environment",
  mapDirectionsProvider: "environment",
  mapProviderFallbackEnabled: false,
  mapSearchFallbackProvider: "environment",
  mapReverseFallbackProvider: "environment",
  mapDirectionsFallbackProvider: "environment",
  communicationRuntimeConfigurationEnabled: false,
  emailProvider: "environment",
  pushProvider: "environment",
};

export async function getPlatformSettings({ fresh = false, reader = db }: {
  fresh?: boolean;
  reader?: Pick<typeof db, "query">;
} = {}): Promise<PlatformSettings> {
  // Transactions and fresh financial-policy reads must NEVER take or populate
  // the process-global cache. A transaction may roll back or see a different
  // snapshot, and an older in-flight read must not overwrite a saved setting.
  if (fresh || reader !== db) return loadPlatformSettings(reader);
  return (await platformSettingsCache.read(isInProcessCacheEnabled())).value;
}

async function loadPlatformSettings(reader: Pick<typeof db, "query">): Promise<PlatformSettings> {
  const row = await reader.query.appSettingsTable.findFirst({
    where: eq(appSettingsTable.key, SETTINGS_KEY),
  });

  if (!row || typeof row.value !== "object" || row.value === null) {
    if (reader === db) await db.insert(appSettingsTable).values({
      key: SETTINGS_KEY,
      value: DEFAULT_PLATFORM_SETTINGS,
      updatedAt: new Date(),
    }).onConflictDoNothing();
    return DEFAULT_PLATFORM_SETTINGS;
  }

  const v = row.value as Record<string, unknown>;

  function num(key: string, def: number): number {
    const n = Number(v[key]);
    return Number.isFinite(n) ? n : def;
  }
  function bool(key: string, def: boolean): boolean {
    return v[key] !== undefined ? Boolean(v[key]) : def;
  }
  function str(key: string, def: string): string {
    return String(v[key] || def);
  }

  const computed: PlatformSettings = {
    commissionRate: num("commissionRate", DEFAULT_PLATFORM_SETTINGS.commissionRate),
    defaultCommissionLimit: num("defaultCommissionLimit", DEFAULT_PLATFORM_SETTINGS.defaultCommissionLimit),
    commissionLimitUpdatedAt: typeof v.commissionLimitUpdatedAt === "string" ? v.commissionLimitUpdatedAt : undefined,
    commissionLimitSchedule: Array.isArray(v.commissionLimitSchedule) ? v.commissionLimitSchedule as CommissionLimitChange[] : [],
    platformName: str("platformName", DEFAULT_PLATFORM_SETTINGS.platformName),
    supportPhone: str("supportPhone", DEFAULT_PLATFORM_SETTINGS.supportPhone),
    supportEmail: str("supportEmail", DEFAULT_PLATFORM_SETTINGS.supportEmail),
    invoiceBusiness: parseInvoiceBusiness(v.invoiceBusiness) ?? EMPTY_INVOICE_BUSINESS,
    maintenanceMode: bool("maintenanceMode", DEFAULT_PLATFORM_SETTINGS.maintenanceMode),
    defaultVisitCharge: num("defaultVisitCharge", DEFAULT_PLATFORM_SETTINGS.defaultVisitCharge),
    maxBookingsPerDay: num("maxBookingsPerDay", DEFAULT_PLATFORM_SETTINGS.maxBookingsPerDay),
    appVersion: str("appVersion", DEFAULT_PLATFORM_SETTINGS.appVersion),
    minBookingNoticeHours: num("minBookingNoticeHours", DEFAULT_PLATFORM_SETTINGS.minBookingNoticeHours),
    bookingBeforeBufferMinutes: num("bookingBeforeBufferMinutes", DEFAULT_PLATFORM_SETTINGS.bookingBeforeBufferMinutes),
    bookingAfterBufferMinutes: num("bookingAfterBufferMinutes", DEFAULT_PLATFORM_SETTINGS.bookingAfterBufferMinutes),
    bookingMaxAdvanceDays: num("bookingMaxAdvanceDays", DEFAULT_PLATFORM_SETTINGS.bookingMaxAdvanceDays),
    bookingSameDayEnabled: bool("bookingSameDayEnabled", DEFAULT_PLATFORM_SETTINGS.bookingSameDayEnabled),
    allowGuestBrowsing: bool("allowGuestBrowsing", DEFAULT_PLATFORM_SETTINGS.allowGuestBrowsing),
    providerAutoApprove: bool("providerAutoApprove", DEFAULT_PLATFORM_SETTINGS.providerAutoApprove),
    bookingCancellationWindowHours: num("bookingCancellationWindowHours", DEFAULT_PLATFORM_SETTINGS.bookingCancellationWindowHours),
    broadcastTTLMinutes: num("broadcastTTLMinutes", DEFAULT_PLATFORM_SETTINGS.broadcastTTLMinutes),
    broadcastInitialRadiusKm: num("broadcastInitialRadiusKm", DEFAULT_PLATFORM_SETTINGS.broadcastInitialRadiusKm),
    broadcastExpansionRadiusKm: num("broadcastExpansionRadiusKm", DEFAULT_PLATFORM_SETTINGS.broadcastExpansionRadiusKm),
    broadcastExpandAfterMinutes: num("broadcastExpandAfterMinutes", DEFAULT_PLATFORM_SETTINGS.broadcastExpandAfterMinutes),
    maxNegotiationRounds: num("maxNegotiationRounds", DEFAULT_PLATFORM_SETTINGS.maxNegotiationRounds),
    premiumCommissionDiscountPercent: num("premiumCommissionDiscountPercent", DEFAULT_PLATFORM_SETTINGS.premiumCommissionDiscountPercent),
    premiumPriorityBoost: bool("premiumPriorityBoost", DEFAULT_PLATFORM_SETTINGS.premiumPriorityBoost),
    premiumProfileBadgeEnabled: bool("premiumProfileBadgeEnabled", DEFAULT_PLATFORM_SETTINGS.premiumProfileBadgeEnabled),
    defaultServiceRadiusKm: num("defaultServiceRadiusKm", DEFAULT_PLATFORM_SETTINGS.defaultServiceRadiusKm),
    customerCancellationFee: num("customerCancellationFee", DEFAULT_PLATFORM_SETTINGS.customerCancellationFee),
    providerCancellationPenalty: num("providerCancellationPenalty", DEFAULT_PLATFORM_SETTINGS.providerCancellationPenalty),
    inactivityLifecycleEnabled: bool("inactivityLifecycleEnabled", DEFAULT_PLATFORM_SETTINGS.inactivityLifecycleEnabled),
    inactivityWarningDays: num("inactivityWarningDays", DEFAULT_PLATFORM_SETTINGS.inactivityWarningDays),
    inactivityRestrictionDays: num("inactivityRestrictionDays", DEFAULT_PLATFORM_SETTINGS.inactivityRestrictionDays),
    inactivityReviewDays: num("inactivityReviewDays", DEFAULT_PLATFORM_SETTINGS.inactivityReviewDays),
    mapRuntimeConfigurationEnabled: bool("mapRuntimeConfigurationEnabled", DEFAULT_PLATFORM_SETTINGS.mapRuntimeConfigurationEnabled),
    mapPrimaryProvider: str("mapPrimaryProvider", DEFAULT_PLATFORM_SETTINGS.mapPrimaryProvider),
    mapTileProvider: str("mapTileProvider", DEFAULT_PLATFORM_SETTINGS.mapTileProvider),
    mapSearchProvider: str("mapSearchProvider", DEFAULT_PLATFORM_SETTINGS.mapSearchProvider),
    mapReverseProvider: str("mapReverseProvider", DEFAULT_PLATFORM_SETTINGS.mapReverseProvider),
    mapDirectionsProvider: str("mapDirectionsProvider", DEFAULT_PLATFORM_SETTINGS.mapDirectionsProvider),
    mapProviderFallbackEnabled: bool("mapProviderFallbackEnabled", DEFAULT_PLATFORM_SETTINGS.mapProviderFallbackEnabled),
    mapSearchFallbackProvider: str("mapSearchFallbackProvider", DEFAULT_PLATFORM_SETTINGS.mapSearchFallbackProvider),
    mapReverseFallbackProvider: str("mapReverseFallbackProvider", DEFAULT_PLATFORM_SETTINGS.mapReverseFallbackProvider),
    mapDirectionsFallbackProvider: str("mapDirectionsFallbackProvider", DEFAULT_PLATFORM_SETTINGS.mapDirectionsFallbackProvider),
    communicationRuntimeConfigurationEnabled: bool("communicationRuntimeConfigurationEnabled", DEFAULT_PLATFORM_SETTINGS.communicationRuntimeConfigurationEnabled),
    emailProvider: str("emailProvider", DEFAULT_PLATFORM_SETTINGS.emailProvider),
    pushProvider: str("pushProvider", DEFAULT_PLATFORM_SETTINGS.pushProvider),
  };

  // Older production rows may contain the historical API fallback
  // broadcastTTLMinutes=3 together with broadcastExpandAfterMinutes=5. That
  // combination makes expansion impossible because the request is already
  // expired when the queue job runs. Normalize any invalid persisted pair at
  // read time so deployment is safe even before an administrator opens and
  // resaves the settings page. The companion migration persists the repair.
  if (computed.broadcastExpandAfterMinutes >= computed.broadcastTTLMinutes) {
    computed.broadcastTTLMinutes = DEFAULT_PLATFORM_SETTINGS.broadcastTTLMinutes;
    if (computed.broadcastExpandAfterMinutes >= computed.broadcastTTLMinutes) {
      computed.broadcastExpandAfterMinutes = DEFAULT_PLATFORM_SETTINGS.broadcastExpandAfterMinutes;
    }
  }
  return computed;
}


export class PlatformSettingsValidationError extends Error {}

function assertRange(name: string, value: number, min: number, max: number): void {
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new PlatformSettingsValidationError(`${name} must be between ${min} and ${max}`);
  }
}

function assertChoice(name: string, value: string, allowed: readonly string[]): void {
  const normalizedValue = String(value || "").trim().toLowerCase();
  if (!allowed.includes(normalizedValue)) {
    throw new PlatformSettingsValidationError(`${name} must be one of: ${allowed.join(", ")}`);
  }
}

function validatePlatformSettings(settings: PlatformSettings): void {
  assertRange("commissionRate", settings.commissionRate, 0, 50);
  assertRange("defaultCommissionLimit", settings.defaultCommissionLimit, 100, 10_000_000);
  assertRange("defaultVisitCharge", settings.defaultVisitCharge, 0, 100_000);
  assertRange("maxBookingsPerDay", settings.maxBookingsPerDay, 1, 100);
  assertRange("minBookingNoticeHours", settings.minBookingNoticeHours, 0, 168);
  assertRange("bookingBeforeBufferMinutes", settings.bookingBeforeBufferMinutes, 0, 1440);
  if (!Number.isInteger(settings.bookingBeforeBufferMinutes)) throw new PlatformSettingsValidationError("bookingBeforeBufferMinutes must be a whole number");
  assertRange("bookingAfterBufferMinutes", settings.bookingAfterBufferMinutes, 0, 1440);
  if (!Number.isInteger(settings.bookingAfterBufferMinutes)) throw new PlatformSettingsValidationError("bookingAfterBufferMinutes must be a whole number");
  assertRange("bookingMaxAdvanceDays", settings.bookingMaxAdvanceDays, 1, 365);
  if (!Number.isInteger(settings.bookingMaxAdvanceDays)) throw new PlatformSettingsValidationError("bookingMaxAdvanceDays must be a whole number");

  assertRange("bookingCancellationWindowHours", settings.bookingCancellationWindowHours, 0, 168);
  assertRange("broadcastTTLMinutes", settings.broadcastTTLMinutes, 1, 60);
  assertRange("broadcastInitialRadiusKm", settings.broadcastInitialRadiusKm, 1, 100);
  assertRange("broadcastExpansionRadiusKm", settings.broadcastExpansionRadiusKm, 1, 200);
  if (settings.broadcastExpansionRadiusKm < settings.broadcastInitialRadiusKm) {
    throw new PlatformSettingsValidationError("broadcastExpansionRadiusKm cannot be smaller than broadcastInitialRadiusKm");
  }
  assertRange("broadcastExpandAfterMinutes", settings.broadcastExpandAfterMinutes, 1, 59);
  if (settings.broadcastExpandAfterMinutes >= settings.broadcastTTLMinutes) {
    throw new PlatformSettingsValidationError("broadcastExpandAfterMinutes must be smaller than broadcastTTLMinutes");
  }
  assertRange("maxNegotiationRounds", settings.maxNegotiationRounds, 1, 10);
  assertRange("premiumCommissionDiscountPercent", settings.premiumCommissionDiscountPercent, 0, 100);
  assertRange("defaultServiceRadiusKm", settings.defaultServiceRadiusKm, 1, 100);
  assertRange("customerCancellationFee", settings.customerCancellationFee, 0, 100_000);
  assertRange("providerCancellationPenalty", settings.providerCancellationPenalty, 0, 100_000);
  assertRange("inactivityWarningDays", settings.inactivityWarningDays, 7, 3650);
  assertRange("inactivityRestrictionDays", settings.inactivityRestrictionDays, 14, 3650);
  assertRange("inactivityReviewDays", settings.inactivityReviewDays, 30, 3650);
  if (settings.inactivityRestrictionDays <= settings.inactivityWarningDays) {
    throw new PlatformSettingsValidationError("inactivityRestrictionDays must be greater than inactivityWarningDays");
  }
  if (settings.inactivityReviewDays <= settings.inactivityRestrictionDays) {
    throw new PlatformSettingsValidationError("inactivityReviewDays must be greater than inactivityRestrictionDays");
  }
  if (!settings.platformName.trim() || settings.platformName.length > 80) throw new PlatformSettingsValidationError("platformName must be 1-80 characters");
  if (!/^\S+@\S+\.\S+$/.test(settings.supportEmail)) throw new PlatformSettingsValidationError("supportEmail must be valid");
  if (settings.supportPhone.length > 30) throw new PlatformSettingsValidationError("supportPhone is too long");
  if (!/^\d+\.\d+\.\d+([+-][A-Za-z0-9.-]+)?$/.test(settings.appVersion)) throw new PlatformSettingsValidationError("appVersion must be a semantic version such as 1.0.0");

  assertChoice("mapPrimaryProvider", settings.mapPrimaryProvider, ["environment", "open", "openstreetmap", "osm", "tomtom", "mapbox", "custom", "disabled"]);
  assertChoice("mapTileProvider", settings.mapTileProvider, ["environment", "custom", "mapbox", "tomtom", "openstreetmap", "disabled"]);
  assertChoice("mapSearchProvider", settings.mapSearchProvider, ["environment", "photon", "nominatim", "mapbox", "tomtom", "custom", "disabled"]);
  assertChoice("mapReverseProvider", settings.mapReverseProvider, ["environment", "photon", "nominatim", "mapbox", "tomtom", "custom", "disabled"]);
  assertChoice("mapDirectionsProvider", settings.mapDirectionsProvider, ["environment", "osrm", "mapbox", "tomtom", "custom", "disabled"]);
  assertChoice("mapSearchFallbackProvider", settings.mapSearchFallbackProvider, ["environment", "photon", "nominatim", "mapbox", "tomtom", "custom", "disabled"]);
  assertChoice("mapReverseFallbackProvider", settings.mapReverseFallbackProvider, ["environment", "photon", "nominatim", "mapbox", "tomtom", "custom", "disabled"]);
  assertChoice("mapDirectionsFallbackProvider", settings.mapDirectionsFallbackProvider, ["environment", "osrm", "mapbox", "tomtom", "custom", "disabled"]);
  assertChoice("emailProvider", settings.emailProvider, ["environment", "smtp", "http_json", "disabled"]);
  assertChoice("pushProvider", settings.pushProvider, ["environment", "expo", "http_json", "disabled"]);
}

export async function savePlatformSettings(input: Partial<PlatformSettings>): Promise<PlatformSettings> {
  const current = await getPlatformSettings({ fresh: true });

  function takeNum(key: keyof PlatformSettings): number {
    const v = input[key];
    const n = Number(v);
    return v !== undefined && Number.isFinite(n) ? n : (current[key] as number);
  }
  function takeBool(key: keyof PlatformSettings): boolean {
    return input[key] !== undefined ? Boolean(input[key]) : (current[key] as boolean);
  }
  function takeStr(key: keyof PlatformSettings): string {
    return input[key] !== undefined ? String(input[key]) : (current[key] as string);
  }

  const requestedLimit = input.defaultCommissionLimit === undefined ? null : Number(input.defaultCommissionLimit);
  const limitChanged = requestedLimit !== null && requestedLimit !== currentCommissionLimit(current);
  let schedule = current.commissionLimitSchedule;
  if (input.commissionLimitSchedule !== undefined) {
    if (!Array.isArray(input.commissionLimitSchedule) || input.commissionLimitSchedule.length > 50) {
      throw new PlatformSettingsValidationError("Enter up to 50 scheduled commission limit changes");
    }
    schedule = input.commissionLimitSchedule.map(entry => {
      if (!entry || typeof entry.effectiveAt !== "string" || !/(Z|[+-]\d{2}:\d{2})$/.test(entry.effectiveAt) ||
          !Number.isFinite(Date.parse(entry.effectiveAt)) || !Number.isInteger(entry.limit)) {
        throw new PlatformSettingsValidationError("Enter a valid commission limit and effective time with a time zone");
      }
      assertRange("scheduled commission limit", entry.limit, 100, 10_000_000);
      return { effectiveAt: new Date(entry.effectiveAt).toISOString(), limit: entry.limit };
    }).sort((a, b) => a.effectiveAt.localeCompare(b.effectiveAt));
    if (new Set(schedule.map(entry => entry.effectiveAt)).size !== schedule.length) {
      throw new PlatformSettingsValidationError("Only one commission limit change can take effect at a given time");
    }
  }

  const invoiceBusiness = input.invoiceBusiness === undefined
    ? current.invoiceBusiness
    : parseInvoiceBusiness(input.invoiceBusiness, current.invoiceBusiness);
  if (!invoiceBusiness) throw new PlatformSettingsValidationError("Enter valid invoice details and HTTPS links for the selected website or social network.");

  const next: PlatformSettings = {
    commissionRate: takeNum("commissionRate"),
    defaultCommissionLimit: limitChanged ? requestedLimit! : current.defaultCommissionLimit,
    commissionLimitUpdatedAt: limitChanged ? new Date().toISOString() : current.commissionLimitUpdatedAt,
    commissionLimitSchedule: schedule,
    platformName: takeStr("platformName"),
    supportPhone: takeStr("supportPhone"),
    supportEmail: takeStr("supportEmail"),
    invoiceBusiness,
    maintenanceMode: takeBool("maintenanceMode"),
    defaultVisitCharge: takeNum("defaultVisitCharge"),
    maxBookingsPerDay: takeNum("maxBookingsPerDay"),
    appVersion: takeStr("appVersion"),
    minBookingNoticeHours: takeNum("minBookingNoticeHours"),
    bookingBeforeBufferMinutes: takeNum("bookingBeforeBufferMinutes"),
    bookingAfterBufferMinutes: takeNum("bookingAfterBufferMinutes"),
    bookingMaxAdvanceDays: takeNum("bookingMaxAdvanceDays"),
    bookingSameDayEnabled: takeBool("bookingSameDayEnabled"),
    allowGuestBrowsing: takeBool("allowGuestBrowsing"),
    providerAutoApprove: takeBool("providerAutoApprove"),
    bookingCancellationWindowHours: takeNum("bookingCancellationWindowHours"),
    broadcastTTLMinutes: takeNum("broadcastTTLMinutes"),
    broadcastInitialRadiusKm: takeNum("broadcastInitialRadiusKm"),
    broadcastExpansionRadiusKm: takeNum("broadcastExpansionRadiusKm"),
    broadcastExpandAfterMinutes: takeNum("broadcastExpandAfterMinutes"),
    maxNegotiationRounds: takeNum("maxNegotiationRounds"),
    premiumCommissionDiscountPercent: takeNum("premiumCommissionDiscountPercent"),
    premiumPriorityBoost: takeBool("premiumPriorityBoost"),
    premiumProfileBadgeEnabled: takeBool("premiumProfileBadgeEnabled"),
    defaultServiceRadiusKm: takeNum("defaultServiceRadiusKm"),
    customerCancellationFee: takeNum("customerCancellationFee"),
    providerCancellationPenalty: takeNum("providerCancellationPenalty"),
    inactivityLifecycleEnabled: takeBool("inactivityLifecycleEnabled"),
    inactivityWarningDays: takeNum("inactivityWarningDays"),
    inactivityRestrictionDays: takeNum("inactivityRestrictionDays"),
    inactivityReviewDays: takeNum("inactivityReviewDays"),
    mapRuntimeConfigurationEnabled: takeBool("mapRuntimeConfigurationEnabled"),
    mapPrimaryProvider: takeStr("mapPrimaryProvider").trim().toLowerCase(),
    mapTileProvider: takeStr("mapTileProvider").trim().toLowerCase(),
    mapSearchProvider: takeStr("mapSearchProvider").trim().toLowerCase(),
    mapReverseProvider: takeStr("mapReverseProvider").trim().toLowerCase(),
    mapDirectionsProvider: takeStr("mapDirectionsProvider").trim().toLowerCase(),
    mapProviderFallbackEnabled: takeBool("mapProviderFallbackEnabled"),
    mapSearchFallbackProvider: takeStr("mapSearchFallbackProvider").trim().toLowerCase(),
    mapReverseFallbackProvider: takeStr("mapReverseFallbackProvider").trim().toLowerCase(),
    mapDirectionsFallbackProvider: takeStr("mapDirectionsFallbackProvider").trim().toLowerCase(),
    communicationRuntimeConfigurationEnabled: takeBool("communicationRuntimeConfigurationEnabled"),
    emailProvider: takeStr("emailProvider").trim().toLowerCase(),
    pushProvider: takeStr("pushProvider").trim().toLowerCase(),
  };

  validatePlatformSettings(next);

  await db.insert(appSettingsTable).values({
    key: SETTINGS_KEY,
    value: next,
    updatedAt: new Date(),
  }).onConflictDoUpdate({
    target: appSettingsTable.key,
    set: { value: next, updatedAt: new Date() },
  });

  // Invalidate only after the write commits; older reads cannot repopulate it.
  bustSettingsCache();
  return next;
}

export function toPublicProvider(user: User | null | undefined) {
  if (!user) return null;
  // IMPORTANT: Financial fields (pendingCommission, totalCommission, commissionLimit)
  // and block status must NOT be exposed to customers or other providers —
  // only the provider themselves and admins should see them.
  return {
    id: user.id,
    publicId: user.publicId,
    name: user.name,
    role: user.role,
    profileImage: user.profileImage,
    profileColor: user.profileColor,
    bio: user.bio,
    experience: user.experience,
    services: user.services,
    location: user.location,
    isVerified: user.isVerified,
    isAvailable: user.isAvailable,
    rating: user.rating,
    ratingCount: user.ratingCount,
    totalJobs: user.totalJobs,
    ratePerHour: user.ratePerHour,
    joinedAt: user.joinedAt,
  };
}

export function safeUserAllowlist<T extends Record<string, any>>(user: T | null | undefined) {
  if (!user) return null;
  const { password, expoPushToken, adminFailedLoginCount, adminLockedUntil, adminTotpLastStep, phone, email, cnicNumber, fatherName, location, birthDate, idDocument, idDocumentFront, idDocumentBack, resetCode, otpCode, ...safeUser } = user;
  return safeUser;
}

