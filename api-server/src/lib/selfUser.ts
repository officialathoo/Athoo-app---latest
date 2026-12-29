import { isCommissionRestricted } from "../domain/commissionDeadline.ts";

// Explicit self-profile contract. New database columns must be reviewed before
// being returned. Keep the customer's/provider's own contact, identity, legal,
// availability and financial state, but never staff notes or auth internals.
const SELF_USER_FIELDS = [
  "id", "publicId", "name", "phone", "role", "email", "emailVerified",
  "profileImage", "profileColor", "bio", "experience", "services", "location",
  "isVerified", "isAvailable", "rating", "ratingCount", "totalJobs", "ratePerHour",
  "isDeactivated", "isBlocked", "blockedReason", "verificationStatus", "verificationNote",
  "pendingCommission", "totalCommission", "commissionLimit", "commissionOutstandingSince", "lastCommissionPaymentAt",
  "fatherName", "cnicNumber", "cnicExpiry", "cnicLifetime", "dob",
  "accountStatus", "deletionScheduledAt", "referralCode", "referredBy", "referralCount",
  "maxTravelDistanceKm", "language", "biometricEnabled", "isPremium", "premiumPlanId", "premiumExpiresAt",
  "noShowCount", "cooldownUntil", "latitude", "longitude",
  "termsAcceptedAt", "privacyAcceptedAt", "legalVersion", "lastActiveAt", "inactivityState",
  "inactivityWarningSentAt", "inactivityRestrictedAt", "inactivityReviewAt",
  "availabilityUpdatedAt", "locationAccuracy", "locationUpdatedAt",
  "documentComplianceStatus", "documentComplianceReason", "documentGraceEndsAt", "documentSuspendedAt",
  "joinedAt", "updatedAt",
] as const;

export function toSelfUser<T extends Record<string, any>>(user: T | null | undefined) {
  if (!user) return null;
  const profile = Object.fromEntries(SELF_USER_FIELDS.filter(key => Object.hasOwn(user, key)).map(key => [key, user[key]]));
  return {
    ...profile,
    commissionRestricted: isCommissionRestricted(user),
    ...(user.role === "admin" ? { adminRole: user.adminRole, adminPermissions: user.adminPermissions } : {}),
  };
}
