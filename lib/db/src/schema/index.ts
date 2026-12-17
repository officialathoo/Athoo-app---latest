import {
  pgTable,
  text,
  integer,
  boolean,
  timestamp,
  jsonb,
  real,
  index,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createInsertSchema } from "drizzle-zod";

export const usersTable = pgTable("users", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  phone: text("phone").notNull().unique(),
  role: text("role").notNull(),
  email: text("email"),
  profileImage: text("profile_image"),
  profileColor: text("profile_color").default("#1A6EE0"),
  bio: text("bio"),
  experience: text("experience"),
  services: text("services").array().default([]),
  location: text("location"),
  password: text("password"),
  isVerified: boolean("is_verified").default(false),
  isAvailable: boolean("is_available").default(true),
  rating: integer("rating").default(0),
  ratingCount: integer("rating_count").default(0),
  totalJobs: integer("total_jobs").default(0),
  ratePerHour: integer("rate_per_hour"),
  isDeactivated: boolean("is_deactivated").default(false),
  pendingCommission: integer("pending_commission").default(0),
  commissionOutstandingSince: timestamp("commission_outstanding_since"),
  commissionReminderStage: integer("commission_reminder_stage").notNull().default(0),
  totalCommission: integer("total_commission").default(0),
  commissionLimit: integer("commission_limit"),
  commissionThresholdMask: integer("commission_threshold_mask").notNull().default(0),
  isBlocked: boolean("is_blocked").default(false),
  blockedReason: text("blocked_reason"),
  adminNotes: text("admin_notes"),
  verificationStatus: text("verification_status").default("pending"), // pending | in_process | approved | rejected
  verificationNote: text("verification_note"),
  expoPushToken: text("expo_push_token"),
  lastCommissionPaymentAt: timestamp("last_commission_payment_at"),
  adminRole: text("admin_role"),
  adminPermissions: jsonb("admin_permissions").$type<string[]>().default([]),
  adminFailedLoginCount: integer("admin_failed_login_count").default(0),
  adminLockedUntil: timestamp("admin_locked_until"),
  adminTotpLastStep: integer("admin_totp_last_step"),
  // Identity / KYC
  fatherName: text("father_name"),
  cnicNumber: text("cnic_number"),
  cnicExpiry: text("cnic_expiry"),
  dob: text("dob"),
  // Account lifecycle
  accountStatus: text("account_status").default("active"), // active | deactivated | pending_deletion | deleted
  deletionScheduledAt: timestamp("deletion_scheduled_at"),
  // Referral
  referralCode: text("referral_code"),
  referredBy: text("referred_by"),
  referralCount: integer("referral_count").default(0),
  // Service radius
  maxTravelDistanceKm: integer("max_travel_distance_km"),
  // Preferences
  language: text("language").default("en"), // en | ur
  biometricEnabled: boolean("biometric_enabled").default(false),
  // Premium
  isPremium: boolean("is_premium").default(false),
  premiumPlanId: text("premium_plan_id"),
  premiumExpiresAt: timestamp("premium_expires_at"),
  premiumReminderSentAt: timestamp("premium_reminder_sent_at"),
  // Reliability / cooldown — incremented on every auto-cancel sweep, used to
  // de-rank chronic no-shows and to enforce a temporary cooldown.
  noShowCount: integer("no_show_count").default(0),
  cooldownUntil: timestamp("cooldown_until"),
  // Email verification & contact preferences
  emailVerified: boolean("email_verified").default(false),
  // Geo (used for nearest-provider matching, no paid Maps API needed)
  latitude: text("latitude"),
  longitude: text("longitude"),
  // Legal acceptance (v4.4) — captured at registration
  termsAcceptedAt: timestamp("terms_accepted_at"),
  privacyAcceptedAt: timestamp("privacy_accepted_at"),
  legalVersion: text("legal_version"),
  // Inactivity lifecycle — activity is tracked independently from manual
  // suspension/deactivation so returning users can recover safely.
  lastActiveAt: timestamp("last_active_at").defaultNow(),
  inactivityState: text("inactivity_state").default("active"), // active | warning | restricted | review
  inactivityWarningSentAt: timestamp("inactivity_warning_sent_at"),
  inactivityRestrictedAt: timestamp("inactivity_restricted_at"),
  inactivityReviewAt: timestamp("inactivity_review_at"),
  publicId: text("public_id").notNull(),
  availabilityUpdatedAt: timestamp("availability_updated_at", { withTimezone: true }),
  availabilityOverrideReason: text("availability_override_reason"),
  locationAccuracy: real("location_accuracy"),
  locationUpdatedAt: timestamp("location_updated_at"),
  cnicLifetime: boolean("cnic_lifetime").default(false),
  documentComplianceStatus: text("document_compliance_status").default("active"),
  documentComplianceReason: text("document_compliance_reason"),
  documentGraceEndsAt: timestamp("document_grace_ends_at"),
  documentSuspendedAt: timestamp("document_suspended_at"),
  documentActionRequiredNotifiedAt: timestamp("document_action_required_notified_at"),
  joinedAt: timestamp("joined_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (t) => [
  index("users_role_idx").on(t.role),
  index("users_phone_idx").on(t.phone),
  index("users_verification_status_idx").on(t.verificationStatus),
  index("users_is_available_idx").on(t.isAvailable),
  index("users_is_blocked_idx").on(t.isBlocked),
  index("users_referral_code_idx").on(t.referralCode),
  index("users_email_idx").on(t.email),
  uniqueIndex("users_verified_email_lower_uidx")
    .on(sql`lower(trim(${t.email}))`)
    .where(sql`${t.email} is not null and ${t.emailVerified} = true`),
  uniqueIndex("users_expo_push_token_uidx")
    .on(t.expoPushToken)
    .where(sql`${t.expoPushToken} is not null`),
  uniqueIndex("users_cnic_number_uidx").on(t.cnicNumber),
  index("users_account_status_idx").on(t.accountStatus),
  index("users_last_active_at_idx").on(t.lastActiveAt),
  index("users_inactivity_state_idx").on(t.inactivityState),
  index("users_inactivity_review_queue_idx").on(t.inactivityState, t.inactivityReviewAt),
  index("users_updated_at_idx").on(t.updatedAt),
  index("users_joined_at_idx").on(t.joinedAt),
  index("users_provider_geo_idx").on(t.role, t.latitude, t.longitude).where(sql`${t.role} = 'provider'`),
  index("users_provider_location_freshness_idx").on(t.locationUpdatedAt).where(sql`${t.role} = 'provider' and ${t.isAvailable} = true`),
  index("users_provider_verification_queue_idx").on(t.role, t.verificationStatus, t.joinedAt),
  index("users_document_compliance_status_idx").on(t.documentComplianceStatus),
  index("users_document_grace_ends_at_idx").on(t.documentGraceEndsAt),
  index("users_document_suspended_at_idx").on(t.documentSuspendedAt).where(sql`${t.documentSuspendedAt} is not null`),
  uniqueIndex("users_public_id_uidx").on(t.publicId),
]);

// Service categories — admin-managed list shown to customers
export const serviceCategoriesTable = pgTable("service_categories", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  nameUr: text("name_ur"),
  slug: text("slug").notNull().unique(),
  icon: text("icon").default("tool"),
  color: text("color").default("#1A6EE0"),
  visitCharge: integer("visit_charge").default(0), // base/visiting fee in PKR
  description: text("description"),
  searchKeywords: text("search_keywords").default(""),
  isFeatured: boolean("is_featured").default(false),
  commissionPct: real("commission_pct").default(10), // provider commission %
  platformFeePct: real("platform_fee_pct").default(5), // customer platform fee %
  sortOrder: integer("sort_order").default(0),
  minHourlyRate: integer("min_hourly_rate"), // min allowed hourly rate PKR
  maxHourlyRate: integer("max_hourly_rate"), // max allowed hourly rate PKR
  estimatedDurationHrs: real("estimated_duration_hrs"),
  isActive: boolean("is_active").default(true),
  createdBy: text("created_by"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (t) => [
  index("service_categories_sort_order_idx").on(t.sortOrder),
  index("service_categories_is_active_idx").on(t.isActive),
]);

// Bank/JazzCash/Easypaisa accounts the platform receives commission payments at
export const paymentAccountsTable = pgTable("payment_accounts", {
  id: text("id").primaryKey(),
  label: text("label").notNull(), // e.g. "HBL Main", "JazzCash Business"
  bankName: text("bank_name"),
  accountTitle: text("account_title").notNull(),
  accountNumber: text("account_number").notNull(),
  iban: text("iban"),
  instructions: text("instructions"),
  isActive: boolean("is_active").default(true),
  sortOrder: integer("sort_order").default(0),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
  qrCodeUrl: text("qr_code_url"),
});

// Commission payments providers send in (with screenshot proof)
export const commissionPaymentsTable = pgTable("commission_payments", {
  id: text("id").primaryKey(),
  providerId: text("provider_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  amount: integer("amount").notNull(),
  accountId: text("account_id"), // payment_accounts.id (nullable in case account was deleted)
  reference: text("reference"), // bank reference / TID
  screenshotUrl: text("screenshot_url"),
  note: text("note"),
  clientRequestId: text("client_request_id"),
  status: text("status").notNull().default("pending"), // pending | approved | rejected
  reviewedBy: text("reviewed_by"),
  reviewedAt: timestamp("reviewed_at"),
  rejectionNote: text("rejection_note"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (t) => [
  index("commission_payments_provider_id_idx").on(t.providerId),
  index("commission_payments_created_at_idx").on(t.createdAt),
  index("commission_payments_status_idx").on(t.status),
  index("commission_payments_status_created_idx").on(t.status, t.createdAt),
  uniqueIndex("commission_payments_provider_request_uidx").on(t.providerId, t.clientRequestId),
]);

// Provider requests to add a new service to their profile
export const serviceAddRequestsTable = pgTable("service_add_requests", {
  id: text("id").primaryKey(),
  providerId: text("provider_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  serviceCategoryId: text("service_category_id"),
  serviceName: text("service_name").notNull(),
  documents: jsonb("documents").$type<{ type: string; url: string; label?: string }[]>().default([]),
  note: text("note"),
  status: text("status").notNull().default("pending"), // pending | approved | rejected
  reviewedBy: text("reviewed_by"),
  reviewedAt: timestamp("reviewed_at"),
  rejectionNote: text("rejection_note"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (t) => [
  index("service_add_requests_status_created_idx").on(t.status, t.createdAt),
]);

// Premium subscription plans (admin-managed)
export const subscriptionPlansTable = pgTable("subscription_plans", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  description: text("description"),
  audience: text("audience").notNull().default("provider"), // provider | customer | both
  priceMonthly: integer("price_monthly").default(0),
  priceYearly: integer("price_yearly").default(0),
  features: jsonb("features").$type<string[]>().default([]),
  isActive: boolean("is_active").default(true),
  sortOrder: integer("sort_order").default(0),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// User subscriptions (provider or customer) — payment tracking
export const userSubscriptionsTable = pgTable("user_subscriptions", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  planId: text("plan_id").notNull().references(() => subscriptionPlansTable.id),
  billingPeriod: text("billing_period").notNull().default("monthly"), // monthly | yearly
  status: text("status").notNull().default("pending"), // pending | active | expired | cancelled | rejected | cancellation_scheduled
  amount: integer("amount").notNull(),
  paymentReference: text("payment_reference"),
  screenshotUrl: text("screenshot_url"),
  clientRequestId: text("client_request_id"),
  startedAt: timestamp("started_at"),
  expiresAt: timestamp("expires_at"),
  reviewedBy: text("reviewed_by"),
  reviewedAt: timestamp("reviewed_at"),
  rejectionNote: text("rejection_note"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (t) => [
  index("user_subscriptions_user_id_idx").on(t.userId),
  index("user_subscriptions_status_idx").on(t.status),
  index("user_subscriptions_status_created_idx").on(t.status, t.createdAt),
  uniqueIndex("user_subscriptions_user_request_uidx").on(t.userId, t.clientRequestId),
]);

// Account deletion requests — 7-day grace period before permanent removal
export const accountDeletionRequestsTable = pgTable("account_deletion_requests", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  reason: text("reason"),
  requestedAt: timestamp("requested_at").defaultNow(),
  scheduledDeleteAt: timestamp("scheduled_delete_at").notNull(),
  status: text("status").notNull().default("pending"), // pending | cancelled | completed
  cancelledAt: timestamp("cancelled_at"),
  completedAt: timestamp("completed_at"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (t) => [
  index("account_deletion_requests_status_created_idx").on(t.status, t.createdAt),
  index("account_deletion_user_status_idx").on(t.userId, t.status),
  uniqueIndex("account_deletion_one_pending_uidx")
    .on(t.userId)
    .where(sql`${t.status} = 'pending'`),
]);

// Email change requests — verified via OTP to the new email
export const emailChangeRequestsTable = pgTable("email_change_requests", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  newEmail: text("new_email").notNull(),
  otpCode: text("otp_code").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  verified: boolean("verified").default(false),
  createdAt: timestamp("created_at").defaultNow(),
});

// Phone change requests — verified via OTP to the new phone
export const phoneChangeRequestsTable = pgTable("phone_change_requests", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  newPhone: text("new_phone").notNull(),
  otpCode: text("otp_code").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  verified: boolean("verified").default(false),
  attempts: integer("attempts").notNull().default(0),
  maxAttempts: integer("max_attempts").notNull().default(3),
  createdAt: timestamp("created_at").defaultNow(),
});

export const otpsTable = pgTable("otps", {
  id: text("id").primaryKey(),
  phone: text("phone").notNull(),
  code: text("code").notNull(),
  purpose: text("purpose").notNull().default("login"),
  role: text("role"),
  attempts: integer("attempts").notNull().default(0),
  maxAttempts: integer("max_attempts").notNull().default(5),
  deliveryChannel: text("delivery_channel"),
  deliveredAt: timestamp("delivered_at"),
  invalidatedReason: text("invalidated_reason"),
  expiresAt: timestamp("expires_at").notNull(),
  used: boolean("used").default(false),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => [
  index("otps_phone_idx").on(t.phone),
  index("otps_used_expires_idx").on(t.used, t.expiresAt),
  index("otps_phone_purpose_created_idx").on(t.phone, t.purpose, t.createdAt),
  index("otps_phone_purpose_used_expires_idx").on(t.phone, t.purpose, t.used, t.expiresAt),
  uniqueIndex("otps_one_open_purpose_role_uidx")
    .on(t.phone, t.purpose, sql`coalesce(${t.role}, '')`)
    .where(sql`${t.used} = false`),
]);

export const bookingsTable = pgTable("bookings", {
  id: text("id").primaryKey(),
  publicId: text("public_id").unique(),
  clientRequestId: text("client_request_id"),
  customerId: text("customer_id").notNull().references(() => usersTable.id),
  customerName: text("customer_name").notNull(),
  customerPhone: text("customer_phone").notNull(),
  providerId: text("provider_id").notNull().references(() => usersTable.id),
  providerName: text("provider_name").notNull(),
  providerPhone: text("provider_phone").notNull(),
  service: text("service").notNull(),
  serviceIcon: text("service_icon").notNull().default("tool"),
  description: text("description"),
  attachment: text("attachment"),
  videoUrl: text("video_url"),
  address: text("address").notNull(),
  locationCity: text("location_city"),
  locationArea: text("location_area"),
  locationProvince: text("location_province"),
  locationCountryCode: text("location_country_code"),
  locationSource: text("location_source"),
  locationAccuracy: real("location_accuracy"),
  locationConfirmedAt: timestamp("location_confirmed_at"),
  locationVerifiedAt: timestamp("location_verified_at"),
  scheduledDate: text("scheduled_date").notNull(),
  scheduledTime: text("scheduled_time").notNull(),
  status: text("status").notNull().default("pending"),
  price: integer("price"),
  commissionAmount: integer("commission_amount").default(0),
  providerAmount: integer("provider_amount").default(0),
  commissionRate: integer("commission_rate").default(0),
  pickedLat: real("picked_lat"),
  pickedLng: real("picked_lng"),
  customerLat: real("customer_lat"),
  customerLng: real("customer_lng"),
  providerLat: real("provider_lat"),
  providerLng: real("provider_lng"),
  providerAccuracy: real("provider_accuracy"),
  providerUpdatedAt: timestamp("provider_updated_at"),
  providerArrivedAt: timestamp("provider_arrived_at"),
  startPin: text("start_pin"),
  startPinExpiresAt: timestamp("start_pin_expires_at"),
  completePin: text("complete_pin"),
  completePinExpiresAt: timestamp("complete_pin_expires_at"),
  // Set once the customer has been auto-prompted to rate the completed job;
  // prevents the sweeper from re-pinging on every tick.
  ratingReminderSentAt: timestamp("rating_reminder_sent_at"),
  scheduledDayReminderSentAt: timestamp("scheduled_day_reminder_sent_at"),
  preJobReminderSentAt: timestamp("pre_job_reminder_sent_at"),
  jobStartedAt: timestamp("job_started_at"),
  jobCompletedAt: timestamp("job_completed_at"),
  ratePerHour: integer("rate_per_hour"),
  visitCharge: integer("visit_charge").default(0),
  categorySlug: text("category_slug"),
  // Promotion snapshot is stored on the booking so later admin edits cannot
  // silently change an already-agreed discount.
  promotionId: text("promotion_id"),
  promoCode: text("promo_code"),
  promoDiscountType: text("promo_discount_type"),
  promoDiscountValue: integer("promo_discount_value"),
  customerDiscountAmount: integer("customer_discount_amount").notNull().default(0),
  promoMinBookingValue: integer("promo_min_booking_value"),
  promoMaxDiscountAmount: integer("promo_max_discount_amount"),
  providerIncentiveId: text("provider_incentive_id"),
  commissionDiscountAmount: integer("commission_discount_amount").notNull().default(0),
  promoUsageReservedAt: timestamp("promo_usage_reserved_at"),
  promoUsageReleasedAt: timestamp("promo_usage_released_at"),
  // Cash payment confirmation: pending → paid (customer) → received (provider)
  paymentStatus: text("payment_status").notNull().default("pending"),
  paidAt: timestamp("paid_at"),
  receivedAt: timestamp("received_at"),
  rating: integer("rating"),
  review: text("review"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (t) => [
  index("bookings_customer_id_idx").on(t.customerId),
  index("bookings_provider_id_idx").on(t.providerId),
  index("bookings_status_idx").on(t.status),
  index("bookings_created_at_idx").on(t.createdAt),
  index("bookings_customer_updated_cursor_idx").on(t.customerId, t.updatedAt, t.id),
  index("bookings_provider_updated_cursor_idx").on(t.providerId, t.updatedAt, t.id),
  index("bookings_public_id_idx").on(t.publicId),
  index("bookings_promotion_id_idx").on(t.promotionId),
  index("bookings_customer_refund_eligibility_idx")
    .on(t.customerId, t.createdAt)
    .where(sql`${t.status} in ('completed', 'cancelled') and ${t.paymentStatus} in ('paid', 'received')`),
  uniqueIndex("bookings_customer_request_uidx").on(t.customerId, t.clientRequestId),
]);

export const bookingOperationsTable = pgTable("booking_operations", {
  id: text("id").primaryKey(),
  bookingId: text("booking_id").notNull().references(() => bookingsTable.id, { onDelete: "cascade" }),
  adminId: text("admin_id").notNull().references(() => usersTable.id),
  adminName: text("admin_name").notNull(),
  action: text("action").notNull(), // cancelled | reassigned
  reason: text("reason").notNull(),
  fromProviderId: text("from_provider_id").references(() => usersTable.id),
  toProviderId: text("to_provider_id").references(() => usersTable.id),
  previousStatus: text("previous_status"),
  nextStatus: text("next_status"),
  metadata: jsonb("metadata").$type<Record<string, unknown>>().default({}),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => [
  index("booking_operations_booking_created_idx").on(t.bookingId, t.createdAt),
  index("booking_operations_admin_created_idx").on(t.adminId, t.createdAt),
]);

export const negotiationsTable = pgTable("negotiations", {
  id: text("id").primaryKey(),
  customerId: text("customer_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  clientRequestId: text("client_request_id"),
  customerName: text("customer_name").notNull(),
  providerId: text("provider_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  providerName: text("provider_name").notNull(),
  service: text("service").notNull(),
  customerOffer: integer("customer_offer").notNull(),
  customerTravellingCharge: integer("customer_travelling_charge").notNull().default(0),
  providerCounter: integer("provider_counter"),
  providerTravellingCharge: integer("provider_travelling_charge"),
  finalPrice: integer("final_price"),
  finalTravellingCharge: integer("final_travelling_charge").notNull().default(0),
  status: text("status").notNull().default("customer_offer"),
  // Location and scheduling fields set by customer when creating offer
  address: text("address"),
  latitude: real("latitude"),
  longitude: real("longitude"),
  locationCity: text("location_city"),
  locationArea: text("location_area"),
  locationProvince: text("location_province"),
  locationCountryCode: text("location_country_code"),
  locationSource: text("location_source"),
  locationAccuracy: real("location_accuracy"),
  locationConfirmedAt: timestamp("location_confirmed_at"),
  locationVerifiedAt: timestamp("location_verified_at"),
  scheduledDate: text("scheduled_date"),
  scheduledTime: text("scheduled_time"),
  // Booking created automatically when accepted
  bookingId: text("booking_id").references(() => bookingsTable.id, { onDelete: "set null" }),
  // Auto-expire deadline for the side currently expected to respond. When
  // the deadline passes, lazy reads / a sweep mark the negotiation as
  // `rejected` so neither side can accept a stale offer.
  expiresAt: timestamp("expires_at"),
  messages: jsonb("messages").$type<NegotiationMessage[]>().default([]),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (t) => [
  index("negotiations_created_at_idx").on(t.createdAt),
  index("negotiations_status_expires_idx").on(t.status, t.expiresAt),
  index("negotiations_customer_updated_cursor_idx").on(t.customerId, t.updatedAt, t.id),
  index("negotiations_provider_updated_cursor_idx").on(t.providerId, t.updatedAt, t.id),
  uniqueIndex("negotiations_customer_request_uidx").on(t.customerId, t.clientRequestId),
]);

export const chatsTable = pgTable("chats", {
  id: text("id").primaryKey(),
  participant1Id: text("participant1_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  participant2Id: text("participant2_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  participant1Name: text("participant1_name").notNull(),
  participant2Name: text("participant2_name").notNull(),
  bookingId: text("booking_id").references(() => bookingsTable.id, { onDelete: "set null" }),
  service: text("service"),
  participant1HiddenAt: timestamp("participant1_hidden_at"),
  participant2HiddenAt: timestamp("participant2_hidden_at"),
  isLocked: boolean("is_locked").notNull().default(false),
  lockedReason: text("locked_reason"),
  lockedBy: text("locked_by"),
  lockedAt: timestamp("locked_at"),
  lastMessage: text("last_message"),
  lastMessageAt: timestamp("last_message_at"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
  pairKey: text("pair_key").notNull(),
}, (t) => [
  index("chats_last_message_at_idx").on(t.lastMessageAt),
  uniqueIndex("chats_pair_key_uidx").on(t.pairKey),
  index("chats_participant1_updated_idx").on(t.participant1Id, t.updatedAt),
  index("chats_participant2_updated_idx").on(t.participant2Id, t.updatedAt),
]);

export const messagesTable = pgTable("messages", {
  id: text("id").primaryKey(),
  chatId: text("chat_id").notNull().references(() => chatsTable.id, { onDelete: "cascade" }),
  senderId: text("sender_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  senderName: text("sender_name").notNull(),
  text: text("text").notNull(),
  mediaUrl: text("media_url"),
  mediaType: text("media_type"),
  fileName: text("file_name"),
  deliveryStatus: text("delivery_status").notNull().default("sent"),
  clientMessageId: text("client_message_id"),
  isRead: boolean("is_read").default(false),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => [
  index("messages_chat_id_idx").on(t.chatId),
  index("messages_sender_id_idx").on(t.senderId),
  uniqueIndex("messages_sender_client_uidx").on(t.chatId, t.senderId, t.clientMessageId),
]);

// Every user-supplied object is quarantined logically until the API verifies
// its bytes and (in production) an independent malware scanner reports clean.
// Application routes and object serving consult this record instead of
// trusting a filename, a client Content-Type header, or storage metadata.
export const uploadSecurityRecordsTable = pgTable("upload_security_records", {
  objectPath: text("object_path").primaryKey(),
  quarantinePath: text("quarantine_path").notNull(),
  scanPath: text("scan_path").notNull(),
  ownerId: text("owner_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  scope: text("scope").notNull(),
  originalName: text("original_name").notNull(),
  declaredContentType: text("declared_content_type").notNull(),
  detectedContentType: text("detected_content_type"),
  declaredSize: integer("declared_size").notNull(),
  actualSize: integer("actual_size"),
  sha256: text("sha256"),
  scanStatus: text("scan_status").notNull().default("pending"),
  scanner: text("scanner"),
  rejectionReason: text("rejection_reason"),
  scanStartedAt: timestamp("scan_started_at"),
  scannedAt: timestamp("scanned_at"),
  expiresAt: timestamp("expires_at").notNull(),
  quarantineDeletedAt: timestamp("quarantine_deleted_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (t) => [
  uniqueIndex("upload_security_quarantine_path_uidx").on(t.quarantinePath),
  uniqueIndex("upload_security_scan_path_uidx").on(t.scanPath),
  index("upload_security_owner_status_idx").on(t.ownerId, t.scanStatus),
  index("upload_security_status_expiry_idx").on(t.scanStatus, t.expiresAt),
  index("upload_security_sha256_idx").on(t.sha256),
]);

export const callsTable = pgTable("calls", {
  id: text("id").primaryKey(),
  callerId: text("caller_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  callerName: text("caller_name").notNull(),
  receiverId: text("receiver_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  callerInitials: text("caller_initials").notNull().default("??"),
  callerColor: text("caller_color").default("#1A6EE0"),
  service: text("service"),
  status: text("status").notNull().default("ringing"),
  offer: text("offer"),
  answer: text("answer"),
  callerCandidates: text("caller_candidates").default("[]"),
  calleeCandidates: text("callee_candidates").default("[]"),
  startedAt: timestamp("started_at"),
  endedAt: timestamp("ended_at"),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => [
  // Critical: the incoming-call poll runs every 2s for every logged-in user.
  // Without this compound index the DB does a full table scan each time.
  index("calls_receiver_status_idx").on(t.receiverId, t.status),
  index("calls_caller_status_idx").on(t.callerId, t.status),
]);

export const appSettingsTable = pgTable("app_settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const policyDocumentsTable = pgTable("policy_documents", {
  id: text("id").primaryKey(),
  slug: text("slug").notNull().unique(),
  title: text("title").notNull(),
  titleUr: text("title_ur"),
  summary: text("summary"),
  summaryUr: text("summary_ur"),
  bodyEn: text("body_en").notNull(),
  bodyUr: text("body_ur"),
  version: text("version").notNull().default("1.0"),
  audience: text("audience").notNull().default("all"), // all | customer | provider
  requiresAcceptance: boolean("requires_acceptance").default(false),
  isPublished: boolean("is_published").default(false),
  publishedAt: timestamp("published_at"),
  updatedBy: text("updated_by"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (t) => [
  index("policy_documents_audience_idx").on(t.audience),
  index("policy_documents_published_idx").on(t.isPublished, t.audience),
]);

export const adminBroadcastsTable = pgTable("admin_broadcasts", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  message: text("message").notNull(),
  audience: text("audience").notNull().default("all"),
  createdBy: text("created_by").notNull(),
  createdByName: text("created_by_name"),
  sentCount: integer("sent_count").default(0),
  createdAt: timestamp("created_at").defaultNow(),
});

export const savedAddressesTable = pgTable("saved_addresses", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => usersTable.id),
  label: text("label").notNull(),
  address: text("address").notNull(),
  icon: text("icon").notNull().default("map-pin"),
  isDefault: boolean("is_default").default(false),
  latitude: real("latitude"),
  longitude: real("longitude"),
  locationCity: text("location_city"),
  locationArea: text("location_area"),
  locationProvince: text("location_province"),
  locationCountryCode: text("location_country_code"),
  locationSource: text("location_source"),
  locationAccuracy: real("location_accuracy"),
  locationConfirmedAt: timestamp("location_confirmed_at"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const supportTicketsTable = pgTable("support_tickets", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => usersTable.id),
  userName: text("user_name").notNull(),
  userPhone: text("user_phone").notNull(),
  userRole: text("user_role").notNull(),
  subject: text("subject").notNull(),
  message: text("message").notNull(),
  bookingId: text("booking_id"),
  mediaUrls: jsonb("media_urls").$type<string[]>().default([]),
  status: text("status").notNull().default("open"),
  priority: text("priority").notNull().default("normal"),
  adminNotes: text("admin_notes"),
  resolutionNote: text("resolution_note"),
  assignedTo: text("assigned_to"),
  resolvedBy: text("resolved_by"),
  resolvedAt: timestamp("resolved_at"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (t) => [
  index("support_tickets_user_id_idx").on(t.userId),
  index("support_tickets_status_idx").on(t.status),
  index("support_tickets_created_at_idx").on(t.createdAt),
  index("support_tickets_status_priority_created_idx").on(t.status, t.priority, t.createdAt),
]);

// Audit log — every admin action
export const auditLogTable = pgTable("audit_log", {
  id: text("id").primaryKey(),
  adminId: text("admin_id").notNull(),
  adminName: text("admin_name").notNull(),
  adminRole: text("admin_role"),
  action: text("action").notNull(),
  target: text("target"),
  targetId: text("target_id"),
  details: jsonb("details"),
  ip: text("ip"),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => [
  index("audit_log_admin_id_idx").on(t.adminId),
  index("audit_log_created_at_idx").on(t.createdAt),
  index("audit_log_target_created_idx").on(t.target, t.targetId, t.createdAt),
]);

// Internal admin notifications
export const adminNotificationsTable = pgTable("admin_notifications", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  message: text("message").notNull(),
  type: text("type").notNull().default("info"),
  link: text("link"),
  targetAdminId: text("target_admin_id"),
  readByAdminIds: jsonb("read_by_admin_ids").$type<string[]>().default([]),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => [
  index("admin_notifications_created_at_idx").on(t.createdAt),
  index("admin_notifications_target_created_idx").on(t.targetAdminId, t.createdAt),
]);

export const adminWorkItemViewsTable = pgTable("admin_work_item_views", {
  id: text("id").primaryKey(),
  adminId: text("admin_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  resourceType: text("resource_type").notNull(),
  resourceId: text("resource_id").notNull(),
  seenAt: timestamp("seen_at").notNull().defaultNow(),
}, (t) => [
  uniqueIndex("admin_work_item_views_admin_resource_uidx").on(t.adminId, t.resourceType, t.resourceId),
  index("admin_work_item_views_admin_seen_idx").on(t.adminId, t.seenAt),
]);

// Ticket notes — admin internal notes on support tickets
export const ticketNotesTable = pgTable("ticket_notes", {
  id: text("id").primaryKey(),
  ticketId: text("ticket_id").notNull().references(() => supportTicketsTable.id),
  adminId: text("admin_id").notNull(),
  adminName: text("admin_name").notNull(),
  note: text("note").notNull(),
  isInternal: boolean("is_internal").default(true),
  createdAt: timestamp("created_at").defaultNow(),
});

// Provider verification documents (CNIC front/back, license, etc.)
export const providerDocumentsTable = pgTable("provider_documents", {
  id: text("id").primaryKey(),
  providerId: text("provider_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  type: text("type").notNull(), // cnic_front | cnic_back | police | license | selfie | other
  label: text("label"),
  url: text("url").notNull(),
  status: text("status").notNull().default("pending"), // pending | approved | rejected
  rejectionNote: text("rejection_note"),
  reviewedBy: text("reviewed_by"),
  reviewedAt: timestamp("reviewed_at"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
  issuedAt: timestamp("issued_at"),
  expiresAt: timestamp("expires_at"),
  expiryNotApplicable: boolean("expiry_not_applicable").notNull().default(false),
  expiryReminder30SentAt: timestamp("expiry_reminder_30_sent_at"),
  expiryReminder7SentAt: timestamp("expiry_reminder_7_sent_at"),
  expiryReminder1SentAt: timestamp("expiry_reminder_1_sent_at"),
  expiryNoticeSentAt: timestamp("expiry_notice_sent_at"),
}, (t) => [
  index("provider_documents_provider_id_idx").on(t.providerId),
  uniqueIndex("provider_documents_provider_type_uidx").on(t.providerId, t.type),
  index("provider_documents_expiry_idx").on(t.expiresAt).where(sql`${t.status} = 'approved' and ${t.expiryNotApplicable} = false`),
]);

export const providerDocumentUpdateRequestsTable = pgTable("provider_document_update_requests", {
  id: text("id").primaryKey(),
  providerId: text("provider_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  documentType: text("document_type").notNull(),
  label: text("label"),
  url: text("url").notNull(),
  issuedAt: timestamp("issued_at"),
  expiresAt: timestamp("expires_at"),
  expiryNotApplicable: boolean("expiry_not_applicable").notNull().default(false),
  status: text("status").notNull().default("pending"),
  rejectionNote: text("rejection_note"),
  reviewedBy: text("reviewed_by").references(() => usersTable.id, { onDelete: "set null" }),
  reviewedAt: timestamp("reviewed_at"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (t) => [
  uniqueIndex("provider_document_updates_one_pending_uidx").on(t.providerId, t.documentType).where(sql`${t.status} = 'pending'`),
  index("provider_document_updates_provider_idx").on(t.providerId, t.createdAt),
  index("provider_document_updates_status_idx").on(t.status, t.createdAt),
]);

// Customer favorites — saved providers
export const savedProvidersTable = pgTable("saved_providers", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  providerId: text("provider_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => [
  uniqueIndex("saved_providers_user_provider_uq").on(t.userId, t.providerId),
  index("saved_providers_user_created_idx").on(t.userId, t.createdAt),
]);

// In-app notifications for customers and providers (broadcast targets, system events)
export const notificationsTable = pgTable("notifications", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  body: text("body").notNull(),
  type: text("type").notNull().default("info"), // info | broadcast | booking | system | promotion
  link: text("link"),
  data: jsonb("data"),
  isRead: boolean("is_read").default(false),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => [
  index("notifications_user_id_idx").on(t.userId),
  index("notifications_is_read_idx").on(t.isRead),
  index("notifications_created_at_idx").on(t.createdAt),
]);

// Promotions / discount codes
export const promotionsTable = pgTable("promotions", {
  id: text("id").primaryKey(),
  code: text("code").notNull().unique(),
  description: text("description"),
  discountType: text("discount_type").notNull().default("percentage"),
  discountValue: integer("discount_value").notNull(),
  maxUses: integer("max_uses"),
  audience: text("audience").notNull().default("both"),
  oneUsePerUser: boolean("one_use_per_user").notNull().default(false),
  usedCount: integer("used_count").default(0),
  minBookingValue: integer("min_booking_value"),
  maxDiscountAmount: integer("max_discount_amount"),
  validFrom: timestamp("valid_from"),
  validUntil: timestamp("valid_until"),
  isActive: boolean("is_active").default(true),
  createdBy: text("created_by").notNull(),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// Customer-initiated refund / dispute requests on completed bookings.
export const refundRequestsTable = pgTable("refund_requests", {
  id: text("id").primaryKey(),
  bookingId: text("booking_id").notNull().references(() => bookingsTable.id, { onDelete: "cascade" }),
  bookingPublicId: text("booking_public_id"),
  customerId: text("customer_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  providerId: text("provider_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  reason: text("reason").notNull(),
  amountRequested: integer("amount_requested").notNull(),
  evidenceUrl: text("evidence_url"),
  clientRequestId: text("client_request_id"),
  status: text("status").notNull().default("pending"), // pending | approved | rejected | paid
  resolutionNote: text("resolution_note"),
  resolvedBy: text("resolved_by"),
  resolvedAt: timestamp("resolved_at"),
  paidAt: timestamp("paid_at"),
  paymentReference: text("payment_reference"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (t) => [
  index("refund_requests_created_at_idx").on(t.createdAt),
  index("refund_requests_customer_id_idx").on(t.customerId),
  index("refund_requests_provider_id_idx").on(t.providerId),
  index("refund_requests_status_created_idx").on(t.status, t.createdAt),
  index("refund_requests_booking_status_idx").on(t.bookingId, t.status),
  uniqueIndex("refund_requests_unresolved_booking_uidx")
    .on(t.bookingId)
    .where(sql`${t.status} in ('pending', 'approved')`),
  uniqueIndex("refund_requests_customer_request_uidx").on(t.customerId, t.clientRequestId),
]);

// Provider payout / withdrawal requests against accumulated earnings.
export const withdrawalRequestsTable = pgTable("withdrawal_requests", {
  id: text("id").primaryKey(),
  providerId: text("provider_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  amount: integer("amount").notNull(),
  bankName: text("bank_name"),
  accountTitle: text("account_title").notNull(),
  accountNumber: text("account_number").notNull(),
  iban: text("iban"),
  note: text("note"),
  clientRequestId: text("client_request_id"),
  status: text("status").notNull().default("pending"), // pending | approved | rejected | paid
  reviewedBy: text("reviewed_by"),
  reviewedAt: timestamp("reviewed_at"),
  rejectionNote: text("rejection_note"),
  paidAt: timestamp("paid_at"),
  paymentReference: text("payment_reference"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (t) => [
  index("withdrawal_requests_created_at_idx").on(t.createdAt),
  index("withdrawal_requests_provider_id_idx").on(t.providerId),
  index("withdrawal_requests_status_created_idx").on(t.status, t.createdAt),
  uniqueIndex("withdrawal_requests_provider_request_uidx").on(t.providerId, t.clientRequestId),
]);

export const financeLedgerTable = pgTable("finance_ledger", {
  id: text("id").primaryKey(),
  entryType: text("entry_type").notNull(), // commission_received | provider_withdrawal | customer_refund | subscription_received
  referenceType: text("reference_type").notNull(),
  referenceId: text("reference_id").notNull(),
  bookingId: text("booking_id").references(() => bookingsTable.id, { onDelete: "set null" }),
  providerId: text("provider_id").references(() => usersTable.id, { onDelete: "set null" }),
  customerId: text("customer_id").references(() => usersTable.id, { onDelete: "set null" }),
  amount: integer("amount").notNull(),
  paymentReference: text("payment_reference"),
  note: text("note"),
  createdBy: text("created_by").references(() => usersTable.id, { onDelete: "set null" }),
  occurredAt: timestamp("occurred_at").notNull().defaultNow(),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => [
  uniqueIndex("finance_ledger_reference_uidx").on(t.referenceType, t.referenceId),
  index("finance_ledger_type_occurred_idx").on(t.entryType, t.occurredAt),
  index("finance_ledger_provider_occurred_idx").on(t.providerId, t.occurredAt),
  index("finance_ledger_customer_occurred_idx").on(t.customerId, t.occurredAt),
]);

export type RefundRequest = typeof refundRequestsTable.$inferSelect;
export type WithdrawalRequest = typeof withdrawalRequestsTable.$inferSelect;
export type FinanceLedgerEntry = typeof financeLedgerTable.$inferSelect;

export interface NegotiationMessage {
  id: string;
  senderId: string;
  senderName: string;
  text: string;
  offerAmount?: number;
  travellingCharge?: number;
  mediaUrls?: string[];
  timestamp: string;
}

export const insertUserSchema = createInsertSchema(usersTable).omit({
  joinedAt: true,
  updatedAt: true,
});

export const insertBookingSchema = createInsertSchema(bookingsTable).omit({
  createdAt: true,
  updatedAt: true,
});

export const insertNegotiationSchema = createInsertSchema(negotiationsTable).omit({
  createdAt: true,
  updatedAt: true,
});

export type User = typeof usersTable.$inferSelect;
export type Booking = typeof bookingsTable.$inferSelect;
export type Negotiation = typeof negotiationsTable.$inferSelect;
export type BookingOperation = typeof bookingOperationsTable.$inferSelect;
export type Chat = typeof chatsTable.$inferSelect;
export type Message = typeof messagesTable.$inferSelect;
export type UploadSecurityRecord = typeof uploadSecurityRecordsTable.$inferSelect;
export type Call = typeof callsTable.$inferSelect;
export type AppSettings = typeof appSettingsTable.$inferSelect;
export type AdminBroadcast = typeof adminBroadcastsTable.$inferSelect;
export type SupportTicket = typeof supportTicketsTable.$inferSelect;
export type SavedAddress = typeof savedAddressesTable.$inferSelect;
export type AuditLog = typeof auditLogTable.$inferSelect;
export type AdminNotification = typeof adminNotificationsTable.$inferSelect;
export type TicketNote = typeof ticketNotesTable.$inferSelect;
export type Promotion = typeof promotionsTable.$inferSelect;
export type ProviderDocument = typeof providerDocumentsTable.$inferSelect;
export type ProviderDocumentUpdateRequest = typeof providerDocumentUpdateRequestsTable.$inferSelect;
export type SavedProvider = typeof savedProvidersTable.$inferSelect;
export type Notification = typeof notificationsTable.$inferSelect;
export type ServiceCategory = typeof serviceCategoriesTable.$inferSelect;
export type PaymentAccount = typeof paymentAccountsTable.$inferSelect;
export type CommissionPayment = typeof commissionPaymentsTable.$inferSelect;
export type ServiceAddRequest = typeof serviceAddRequestsTable.$inferSelect;
export type SubscriptionPlan = typeof subscriptionPlansTable.$inferSelect;
export type UserSubscription = typeof userSubscriptionsTable.$inferSelect;
export type AccountDeletionRequest = typeof accountDeletionRequestsTable.$inferSelect;
export type EmailChangeRequest = typeof emailChangeRequestsTable.$inferSelect;
export type PhoneChangeRequest = typeof phoneChangeRequestsTable.$inferSelect;
export type InsertUser = any;
export type InsertBooking = any;
export type InsertNegotiation = any;

// ─── InDrive-style Broadcast Requests ────────────────────────────────────────
// Customer posts a job to ALL nearby providers in a category simultaneously.
// Providers respond with accept-at-offered-price or a counter price.
// Customer then picks any one response to convert into a formal booking.

export const broadcastRequestsTable = pgTable("broadcast_requests", {
  id: text("id").primaryKey(),
  customerId: text("customer_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  clientRequestId: text("client_request_id"),
  customerName: text("customer_name").notNull(),
  // service category slug/id (e.g. "plumber", "electrician")
  service: text("service").notNull(),
  serviceLabel: text("service_label").notNull(),
  serviceIcon: text("service_icon").default("tool"),
  description: text("description"),
  // Video clip URL (≤30 s, stored as base64 or object-storage URL)
  videoUrl: text("video_url"),
  address: text("address").notNull(),
  latitude: real("latitude"),
  longitude: real("longitude"),
  locationCity: text("location_city"),
  locationArea: text("location_area"),
  locationProvince: text("location_province"),
  locationCountryCode: text("location_country_code"),
  locationSource: text("location_source"),
  locationAccuracy: real("location_accuracy"),
  locationConfirmedAt: timestamp("location_confirmed_at"),
  locationVerifiedAt: timestamp("location_verified_at"),
  scheduledDate: text("scheduled_date").notNull(),
  scheduledTime: text("scheduled_time").notNull(),
  // Customer's opening offer; null = "name your price"
  customerOffer: integer("customer_offer"),
  // Customer-agreed travelling/call-out charge stored at broadcast time
  travellingCharge: integer("travelling_charge").default(0),
  // open | accepted | cancelled | expired
  status: text("status").notNull().default("open"),
  // Winning response chosen by the customer or accepted directly by provider
  acceptedResponseId: text("accepted_response_id"),
  // The booking created once a provider response is selected
  bookingId: text("booking_id").references(() => bookingsTable.id, { onDelete: "set null" }),
  // Broadcast expires after 30 min if no provider is selected
  expiresAt: timestamp("expires_at").notNull(),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (t) => [
  index("broadcast_requests_status_idx").on(t.status),
  index("broadcast_requests_customer_id_idx").on(t.customerId),
  uniqueIndex("broadcast_requests_customer_request_uidx").on(t.customerId, t.clientRequestId),
  uniqueIndex("broadcast_requests_booking_uidx").on(t.bookingId).where(sql`${t.bookingId} is not null`),
  index("broadcast_requests_expires_at_idx").on(t.expiresAt),
]);

export const broadcastResponsesTable = pgTable("broadcast_responses", {
  id: text("id").primaryKey(),
  requestId: text("request_id").notNull().references(() => broadcastRequestsTable.id, { onDelete: "cascade" }),
  providerId: text("provider_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  providerName: text("provider_name").notNull(),
  // null = provider accepts customer's offered price; set = provider counter
  providerOffer: integer("provider_offer"),
  providerTravellingCharge: integer("provider_travelling_charge").notNull().default(0),
  responseType: text("response_type").notNull().default("counter"), // accept | counter
  clientRequestId: text("client_request_id"),
  revision: integer("revision").notNull().default(1),
  message: text("message"),
  // pending | accepted_by_customer | rejected_by_customer | not_selected | withdrawn
  status: text("status").notNull().default("pending"),
  rejectedAt: timestamp("rejected_at"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (t) => [
  uniqueIndex("broadcast_responses_request_provider_uidx").on(t.requestId, t.providerId),
  uniqueIndex("broadcast_responses_provider_request_id_uidx")
    .on(t.providerId, t.clientRequestId)
    .where(sql`${t.clientRequestId} is not null`),
  index("broadcast_responses_request_status_idx").on(t.requestId, t.status),
]);

export const broadcastOfferEventsTable = pgTable("broadcast_offer_events", {
  id: text("id").primaryKey(),
  requestId: text("request_id").notNull().references(() => broadcastRequestsTable.id, { onDelete: "cascade" }),
  responseId: text("response_id").references(() => broadcastResponsesTable.id, { onDelete: "set null" }),
  bookingId: text("booking_id").references(() => bookingsTable.id, { onDelete: "set null" }),
  actorId: text("actor_id").references(() => usersTable.id, { onDelete: "set null" }),
  actorRole: text("actor_role").notNull(),
  eventType: text("event_type").notNull(),
  revision: integer("revision"),
  amount: integer("amount"),
  travellingCharge: integer("travelling_charge"),
  metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [
  index("broadcast_offer_events_request_created_idx").on(t.requestId, t.createdAt),
  index("broadcast_offer_events_response_created_idx").on(t.responseId, t.createdAt),
  index("broadcast_offer_events_actor_created_idx").on(t.actorId, t.createdAt),
]);

export type BroadcastRequest = typeof broadcastRequestsTable.$inferSelect;
export type BroadcastResponse = typeof broadcastResponsesTable.$inferSelect;
export type BroadcastOfferEvent = typeof broadcastOfferEventsTable.$inferSelect;

// ─── Marketing Banners ────────────────────────────────────────────────────────
// Admin-managed promotional banners displayed on customer/provider home screens.
export const marketingBannersTable = pgTable("marketing_banners", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  subtitle: text("subtitle"),
  imageUrl: text("image_url"),
  bgColorFrom: text("bg_color_from").default("#1A6EE0"),
  bgColorTo: text("bg_color_to").default("#0D4BA0"),
  iconName: text("icon_name").default("star"),
  linkType: text("link_type").default("none"), // none | category | url | booking
  linkTarget: text("link_target"), // service slug or URL
  targetAudience: text("target_audience").default("all"), // all | customer | provider
  isActive: boolean("is_active").default(true),
  sortOrder: integer("sort_order").default(0),
  expiresAt: timestamp("expires_at"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// ─── App Announcements / Popups ───────────────────────────────────────────────
// Admin-controlled modal announcements shown on app open (once or always).
export const appAnnouncementsTable = pgTable("app_announcements", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  message: text("message").notNull(),
  buttonText: text("button_text").default("Got it"),
  buttonLink: text("button_link"),
  imageUrl: text("image_url"),
  targetAudience: text("target_audience").default("all"), // all | customer | provider
  isActive: boolean("is_active").default(true),
  showOnce: boolean("show_once").default(true),
  priority: integer("priority").default(0),
  expiresAt: timestamp("expires_at"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// ─── FAQ / Help Content ───────────────────────────────────────────────────────
// Admin-managed FAQ entries shown in the mobile app help screens.
export const faqsTable = pgTable("faqs", {
  id: text("id").primaryKey(),
  question: text("question").notNull(),
  answer: text("answer").notNull(),
  category: text("category").default("general"), // general | booking | payment | technical | safety
  targetAudience: text("target_audience").default("all"), // all | customer | provider
  sortOrder: integer("sort_order").default(0),
  isActive: boolean("is_active").default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// ─── Service Areas ────────────────────────────────────────────────────────────
// Admin-managed cities/areas where Athoo operates.
export const serviceAreasTable = pgTable("service_areas", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  province: text("province"),
  isActive: boolean("is_active").default(true),
  sortOrder: integer("sort_order").default(0),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (t) => [
  uniqueIndex("service_areas_name_province_uidx").on(t.name, t.province),
  index("service_areas_active_sort_idx").on(t.isActive, t.sortOrder),
]);

export type MarketingBanner = typeof marketingBannersTable.$inferSelect;
export type AppAnnouncement = typeof appAnnouncementsTable.$inferSelect;
export type Faq = typeof faqsTable.$inferSelect;
export type ServiceArea = typeof serviceAreasTable.$inferSelect;

// ─── Customer Home Configuration ─────────────────────────────────────────────
// Single-row operational configuration controlled from the admin marketing panel.
export const customerHomeSettingsTable = pgTable("customer_home_settings", {
  id: text("id").primaryKey().default("default"),
  locationLabel: text("location_label").default("Pakistan"),
  showBroadcastCta: boolean("show_broadcast_cta").default(true),
  showPlatformStats: boolean("show_platform_stats").default(true),
  showTopProviders: boolean("show_top_providers").default(true),
  showEmergencyContacts: boolean("show_emergency_contacts").default(true),
  maxCategories: integer("max_categories").default(12),
  maxProviders: integer("max_providers").default(4),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export type CustomerHomeSettings = typeof customerHomeSettingsTable.$inferSelect;

// ─── Reviews (standalone queryable rating records) ────────────────────────────
export const reviewsTable = pgTable("reviews", {
  id: text("id").primaryKey(),
  bookingId: text("booking_id").notNull().references(() => bookingsTable.id, { onDelete: "cascade" }),
  reviewerId: text("reviewer_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  reviewerName: text("reviewer_name").notNull(),
  reviewedId: text("reviewed_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  reviewedName: text("reviewed_name").notNull(),
  rating: integer("rating").notNull(), // 1–5
  review: text("review"),
  isDisputed: boolean("is_disputed").default(false),
  disputeNote: text("dispute_note"),
  disputeResolvedAt: timestamp("dispute_resolved_at"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (t) => [
  index("reviews_reviewed_id_idx").on(t.reviewedId),
  uniqueIndex("reviews_booking_id_uidx").on(t.bookingId),
]);

// ─── Invoices ─────────────────────────────────────────────────────────────────
export const invoicesTable = pgTable("invoices", {
  id: text("id").primaryKey(),
  invoiceNumber: text("invoice_number").notNull().unique(), // ATH-000001
  bookingId: text("booking_id").notNull().references(() => bookingsTable.id, { onDelete: "cascade" }),
  customerId: text("customer_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  providerId: text("provider_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  customerName: text("customer_name").notNull(),
  providerName: text("provider_name").notNull(),
  service: text("service").notNull(),
  address: text("address").notNull(),
  locationCity: text("location_city"),
  locationArea: text("location_area"),
  locationCountryCode: text("location_country_code"),
  scheduledDate: text("scheduled_date").notNull(),
  scheduledTime: text("scheduled_time").notNull(),
  subtotal: integer("subtotal").notNull(),
  visitCharge: integer("visit_charge").default(0),
  platformFee: integer("platform_fee").default(0),   // 5% from customer
  discountAmount: integer("discount_amount").default(0),
  athooPromoSubsidy: integer("athoo_promo_subsidy").notNull().default(0),
  totalAmount: integer("total_amount").notNull(),
  commissionDiscountAmount: integer("commission_discount_amount").notNull().default(0),
  commissionAmount: integer("commission_amount").default(0), // 10% from provider
  providerAmount: integer("provider_amount").notNull(),
  pdfUrl: text("pdf_url"),
  status: text("status").default("issued"), // issued | paid | disputed | cancelled
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
  publicId: text("public_id"),
  bookingPublicId: text("booking_public_id"),
  ratePerHour: integer("rate_per_hour"),
  durationMinutes: integer("duration_minutes"),
  jobStartedAt: timestamp("job_started_at"),
  jobCompletedAt: timestamp("job_completed_at"),
}, (t) => [
  index("invoices_booking_public_id_idx").on(t.bookingPublicId),
]);

// ─── Report Issues ────────────────────────────────────────────────────────────
export const reportIssuesTable = pgTable("report_issues", {
  id: text("id").primaryKey(),
  bookingId: text("booking_id").references(() => bookingsTable.id, { onDelete: "set null" }),
  reporterId: text("reporter_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  reporterName: text("reporter_name").notNull(),
  reporterRole: text("reporter_role").notNull(), // customer | provider
  reportedId: text("reported_id").references(() => usersTable.id, { onDelete: "set null" }),
  reportedName: text("reported_name"),
  category: text("category").notNull(), // fraud | behavior | quality | payment | other
  description: text("description").notNull(),
  status: text("status").default("open"), // open | under_review | resolved | dismissed
  adminNote: text("admin_note"),
  resolvedBy: text("resolved_by"),
  resolvedAt: timestamp("resolved_at"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (t) => [
  index("report_issues_status_created_idx").on(t.status, t.createdAt),
]);

// ─── Hourly Rate Change Requests ──────────────────────────────────────────────
export const hourlyRateRequestsTable = pgTable("hourly_rate_requests", {
  id: text("id").primaryKey(),
  providerId: text("provider_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  providerName: text("provider_name").notNull(),
  service: text("service").notNull(),
  currentRate: integer("current_rate"),
  requestedRate: integer("requested_rate").notNull(),
  reason: text("reason"),
  status: text("status").default("pending"), // pending | approved | rejected
  reviewedBy: text("reviewed_by"),
  reviewNote: text("review_note"),
  reviewedAt: timestamp("reviewed_at"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (t) => [
  index("hourly_rate_requests_status_created_idx").on(t.status, t.createdAt),
]);

// ─── Notification Templates ───────────────────────────────────────────────────
export const notificationTemplatesTable = pgTable("notification_templates", {
  id: text("id").primaryKey(),
  key: text("key").notNull().unique(), // booking_confirmed, job_completed, etc.
  name: text("name").notNull(),
  channel: text("channel").notNull(), // push | sms | email
  targetAudience: text("target_audience").default("all"), // all | customer | provider
  subject: text("subject"),
  body: text("body").notNull(), // template with {{placeholders}}
  isActive: boolean("is_active").default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});



// ─── Portable Email Delivery & Verification ──────────────────────────────────
// Provider credentials and vendor selection live in deployment configuration.
// These tables only persist provider-neutral delivery state, consent, and audit data.
export const emailVerificationChallengesTable = pgTable("email_verification_challenges", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  purpose: text("purpose").notNull(), // verify_email | login | email_change | account_deactivate | account_delete
  role: text("role"),
  codeHash: text("code_hash").notNull(),
  attempts: integer("attempts").notNull().default(0),
  maxAttempts: integer("max_attempts").notNull().default(5),
  expiresAt: timestamp("expires_at").notNull(),
  usedAt: timestamp("used_at"),
  invalidatedReason: text("invalidated_reason"),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => [
  index("email_challenges_user_purpose_created_idx").on(t.userId, t.purpose, t.createdAt),
  index("email_challenges_email_purpose_created_idx").on(t.email, t.purpose, t.createdAt),
  index("email_challenges_expires_at_idx").on(t.expiresAt),
  uniqueIndex("email_challenges_one_open_uidx")
    .on(t.userId, t.purpose)
    .where(sql`${t.usedAt} is null`),
]);

export const emailPreferencesTable = pgTable("email_preferences", {
  userId: text("user_id").primaryKey().references(() => usersTable.id, { onDelete: "cascade" }),
  bookingUpdates: boolean("booking_updates").notNull().default(true),
  accountUpdates: boolean("account_updates").notNull().default(true),
  productUpdates: boolean("product_updates").notNull().default(false),
  marketingEmails: boolean("marketing_emails").notNull().default(false),
  marketingConsentAt: timestamp("marketing_consent_at"),
  unsubscribedAt: timestamp("unsubscribed_at"),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const notificationPreferencesTable = pgTable("notification_preferences", {
  userId: text("user_id").primaryKey().references(() => usersTable.id, { onDelete: "cascade" }),
  jobsEnabled: boolean("jobs_enabled").notNull().default(true),
  messagesEnabled: boolean("messages_enabled").notNull().default(true),
  callsEnabled: boolean("calls_enabled").notNull().default(true),
  generalEnabled: boolean("general_enabled").notNull().default(true),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const pushTokensTable = pgTable("push_tokens", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  token: text("token").notNull(),
  deviceId: text("device_id"),
  platform: text("platform"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (t) => [
  uniqueIndex("push_tokens_token_key").on(t.token),
  index("push_tokens_user_idx").on(t.userId),
]);

export const emailCampaignsTable = pgTable("email_campaigns", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  subject: text("subject").notNull(),
  body: text("body").notNull(),
  audience: text("audience").notNull().default("all"), // all | customer | provider | premium
  category: text("category").notNull().default("marketing"), // marketing | product
  status: text("status").notNull().default("draft"), // draft | queued | sending | completed | cancelled | failed
  createdBy: text("created_by").references(() => usersTable.id, { onDelete: "set null" }),
  scheduledAt: timestamp("scheduled_at"),
  startedAt: timestamp("started_at"),
  completedAt: timestamp("completed_at"),
  recipientCount: integer("recipient_count").notNull().default(0),
  sentCount: integer("sent_count").notNull().default(0),
  failedCount: integer("failed_count").notNull().default(0),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (t) => [
  index("email_campaigns_status_scheduled_idx").on(t.status, t.scheduledAt),
  index("email_campaigns_created_at_idx").on(t.createdAt),
]);

export const emailDeliveriesTable = pgTable("email_deliveries", {
  id: text("id").primaryKey(),
  userId: text("user_id").references(() => usersTable.id, { onDelete: "set null" }),
  campaignId: text("campaign_id").references(() => emailCampaignsTable.id, { onDelete: "set null" }),
  toEmail: text("to_email").notNull(),
  templateKey: text("template_key").notNull(),
  category: text("category").notNull().default("transactional"), // security | transactional | booking | product | marketing
  subject: text("subject"),
  provider: text("provider"),
  providerMessageId: text("provider_message_id"),
  status: text("status").notNull().default("queued"), // queued | sending | sent | retrying | failed | suppressed
  attempts: integer("attempts").notNull().default(0),
  maxAttempts: integer("max_attempts").notNull().default(4),
  lastError: text("last_error"),
  dedupeKey: text("dedupe_key"),
  variables: jsonb("variables").$type<Record<string, string | number | boolean | null>>().default({}),
  metadata: jsonb("metadata").$type<Record<string, unknown>>().default({}),
  queuedAt: timestamp("queued_at").defaultNow(),
  sentAt: timestamp("sent_at"),
  failedAt: timestamp("failed_at"),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (t) => [
  index("email_deliveries_status_queued_idx").on(t.status, t.queuedAt),
  index("email_deliveries_user_created_idx").on(t.userId, t.queuedAt),
  index("email_deliveries_campaign_idx").on(t.campaignId),
  uniqueIndex("email_deliveries_dedupe_uidx").on(t.dedupeKey).where(sql`${t.dedupeKey} is not null`),
]);

// Database-backed login sessions. Refresh tokens are stored only as hashes.
export const authSessionsTable = pgTable("auth_sessions", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  refreshTokenHash: text("refresh_token_hash").notNull(),
  userAgent: text("user_agent"),
  ipAddress: text("ip_address"),
  deviceId: text("device_id"),
  expiresAt: timestamp("expires_at").notNull(),
  lastUsedAt: timestamp("last_used_at").defaultNow(),
  revokedAt: timestamp("revoked_at"),
  revokeReason: text("revoke_reason"),
  adminMfaVerifiedAt: timestamp("admin_mfa_verified_at"),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => [
  uniqueIndex("auth_sessions_refresh_hash_uq").on(t.refreshTokenHash),
  index("auth_sessions_user_id_idx").on(t.userId),
  index("auth_sessions_user_device_idx").on(t.userId, t.deviceId),
  uniqueIndex("auth_sessions_one_active_per_user_idx").on(t.userId).where(sql`${t.revokedAt} is null`),
  index("auth_sessions_expires_at_idx").on(t.expiresAt),
  index("auth_sessions_revoked_at_idx").on(t.revokedAt),
]);

// ─── Login History ────────────────────────────────────────────────────────────
export const loginHistoryTable = pgTable("login_history", {
  id: text("id").primaryKey(),
  userId: text("user_id").references(() => usersTable.id, { onDelete: "cascade" }),
  phone: text("phone"),
  email: text("email"),
  role: text("role"),
  method: text("method").notNull(), // otp | password | biometric
  success: boolean("success").notNull(),
  failReason: text("fail_reason"),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  deviceId: text("device_id"),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => [
  index("login_history_created_at_idx").on(t.createdAt),
  index("login_history_user_id_idx").on(t.userId),
  index("login_history_user_device_idx").on(t.userId, t.deviceId),
]);

// ─── User Blocks ──────────────────────────────────────────────────────────────
export const userBlocksTable = pgTable("user_blocks", {
  id: text("id").primaryKey(),
  blockerId: text("blocker_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  blockedId: text("blocked_id").notNull().references(() => usersTable.id, { onDelete: "cascade" }),
  reason: text("reason"),
  createdAt: timestamp("created_at").defaultNow(),
});

// ─── Admin Blacklist ──────────────────────────────────────────────────────────
export const adminBlacklistTable = pgTable("admin_blacklist", {
  id: text("id").primaryKey(),
  type: text("type").notNull(), // 'phone' | 'email'
  value: text("value").notNull(),
  reason: text("reason"),
  addedBy: text("added_by").references(() => usersTable.id, { onDelete: "set null" }),
  isActive: boolean("is_active").default(true),
  createdAt: timestamp("created_at").defaultNow(),
});

// ─── Emergency Contacts ───────────────────────────────────────────────────────
export const emergencyContactsTable = pgTable("emergency_contacts", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  number: text("number").notNull(),
  description: text("description"),
  icon: text("icon").default("phone-call"),
  sortOrder: integer("sort_order").default(0),
  isActive: boolean("is_active").default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export type Review = typeof reviewsTable.$inferSelect;
export type Invoice = typeof invoicesTable.$inferSelect;
export type ReportIssue = typeof reportIssuesTable.$inferSelect;
export type HourlyRateRequest = typeof hourlyRateRequestsTable.$inferSelect;
export type NotificationTemplate = typeof notificationTemplatesTable.$inferSelect;
export type NotificationPreference = typeof notificationPreferencesTable.$inferSelect;
export type PushToken = typeof pushTokensTable.$inferSelect;
export type EmailVerificationChallenge = typeof emailVerificationChallengesTable.$inferSelect;
export type EmailPreference = typeof emailPreferencesTable.$inferSelect;
export type EmailCampaign = typeof emailCampaignsTable.$inferSelect;
export type EmailDelivery = typeof emailDeliveriesTable.$inferSelect;
export type LoginHistory = typeof loginHistoryTable.$inferSelect;
export type AuthSession = typeof authSessionsTable.$inferSelect;
export type UserBlock = typeof userBlocksTable.$inferSelect;
export type AdminBlacklist = typeof adminBlacklistTable.$inferSelect;
export type EmergencyContact = typeof emergencyContactsTable.$inferSelect;

// ─── Leads / Waitlist ─────────────────────────────────────────────────────────
// Captures website form submissions: customer waitlist, provider applications,
// and general contact inquiries. Duplicate detection by phone/email.
// Status: new | contacted | converted | not_interested | duplicate | archived
export const leadsTable = pgTable("leads", {
  id: text("id").primaryKey(),
  type: text("type").notNull(), // "customer" | "provider" | "contact"
  name: text("name").notNull(),
  phone: text("phone").notNull(),
  email: text("email"),
  message: text("message"),
  service: text("service"),        // for provider leads: their main service
  city: text("city"),
  source: text("source").default("website"), // "website" | "app" | "manual"
  status: text("status").notNull().default("new"),
  contactedAt: timestamp("contacted_at"),
  notes: text("notes"),            // admin internal notes
  assignedTo: text("assigned_to").references(() => usersTable.id, { onDelete: "set null" }),
  isDuplicate: boolean("is_duplicate").default(false),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (t) => [
  index("leads_status_idx").on(t.status),
  index("leads_type_idx").on(t.type),
  index("leads_phone_idx").on(t.phone),
  index("leads_created_at_idx").on(t.createdAt),
]);

export type Lead = typeof leadsTable.$inferSelect;

export const providerCommissionIncentivesTable = pgTable("provider_commission_incentives", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  isActive: boolean("is_active").notNull().default(false),
  audience: text("audience").notNull().default("all"),
  providerIds: text("provider_ids").array().notNull().default(sql`ARRAY[]::text[]`),
  discountPercent: integer("discount_percent").notNull(),
  completedJobsRequired: integer("completed_jobs_required").notNull().default(0),
  minimumJobValue: integer("minimum_job_value").notNull().default(0),
  monthlyJobValueRequired: integer("monthly_job_value_required").notNull().default(0),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const broadcastPromotionIntentsTable = pgTable("broadcast_promotion_intents", {
  broadcastId: text("broadcast_id").primaryKey().references(() => broadcastRequestsTable.id, { onDelete: "cascade" }),
  promotionId: text("promotion_id").notNull(),
  promoCode: text("promo_code").notNull(),
  discountType: text("discount_type").notNull(),
  discountValue: integer("discount_value").notNull(),
  minBookingValue: integer("min_booking_value"),
  maxDiscountAmount: integer("max_discount_amount"),
});

export const bookingPromoReimbursementsTable = pgTable("booking_promo_reimbursements", {
  bookingId: text("booking_id").primaryKey().references(() => bookingsTable.id, { onDelete: "restrict" }),
  providerId: text("provider_id").notNull().references(() => usersTable.id, { onDelete: "restrict" }),
  amount: integer("amount").notNull(),
  status: text("status").notNull().default("awaiting_receipt"),
  availableAt: timestamp("available_at"),
  paymentReference: text("payment_reference").unique(),
  settledBy: text("settled_by").references(() => usersTable.id, { onDelete: "set null" }),
  settledAt: timestamp("settled_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (t) => [
  index("booking_promo_reimbursements_provider_idx").on(t.providerId, t.status),
  index("booking_promo_reimbursements_queue_idx").on(t.status, t.availableAt.desc()),
]);
