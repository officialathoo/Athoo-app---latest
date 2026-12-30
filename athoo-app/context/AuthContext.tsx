import { appLogger } from "@/lib/logger";
import AsyncStorage from "@react-native-async-storage/async-storage";
import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import { useQueryClient } from "@tanstack/react-query";
import { api, replaceSessionCredentials, clearToken, getToken, getRefreshToken, restoreAccessToken, realtime, setUnauthorizedHandler, getSessionGeneration, isSessionCurrent, assertSessionCurrent, replaceRoleAccess, rememberCurrentCredentials, readSessionProfile, writeSessionProfile, clearSessionProfile, withSessionStorage } from "@/services/api";
import { notificationService } from "@/services/NotificationService";
import {
  authenticateWithBiometric,
  disableBiometric,
  enableBiometric,
  getBiometricPhone,
  getBiometricRole,
  isBiometricAvailable,
  isBiometricEnabled,
} from "@/services/biometric";
import { fetchTextWithinDeadline } from "@/services/requestDeadline";
import { apiErrorToMessage } from "@/lib/apiError";
import { resolveSignInProfile } from "@/lib/signInProfile";
import { getDeviceId } from "@/services/deviceIdentity";
import { getFastForegroundLocation } from "@/services/location";
import { runtimeConfig } from "@/config/runtime";

export type UserRole = "customer" | "provider" | "admin";
export type AppUserRole = "customer" | "provider";

export interface User {
  id: string;
  publicId?: string;
  name: string;
  phone: string;
  role: AppUserRole;
  email?: string;
  emailVerified?: boolean;
  profileImage?: string;
  profileColor?: string;
  location?: string;
  rating?: number;
  ratingCount?: number;
  totalJobs?: number;
  services?: string[];
  isVerified?: boolean;
  verificationStatus?: "pending" | "in_process" | "approved" | "rejected";
  verificationNote?: string | null;
  isAvailable?: boolean;
  maxTravelDistanceKm?: number | null;
  latitude?: string | number | null;
  longitude?: string | number | null;
  biometricEnabled?: boolean;
  bio?: string;
  experience?: string;
  joinedAt?: string;
  savedProviders?: string[];
  referralCode?: string | null;
  referralCount?: number;
  referredBy?: string | null;
  ratePerHour?: number | null;
  pendingCommission?: number;
  totalCommission?: number;
  commissionLimit?: number;
  isBlocked?: boolean;
  commissionRestricted?: boolean;
  commissionOutstandingSince?: string | null;
  blockedReason?: string;
  legalVersion?: string | null;
  termsAcceptedAt?: string | null;
  privacyAcceptedAt?: string | null;
  cnicExpiry?: string | null;
  cnicLifetime?: boolean;
  documentComplianceStatus?: "active" | "action_required" | "warning" | "grace" | "renewal_pending" | "suspended";
  documentComplianceReason?: string | null;
  documentGraceEndsAt?: string | null;
  documentSuspendedAt?: string | null;
}

export interface RegisterData {
  name: string;
  phone: string;
  email?: string;
  role: AppUserRole;
  services?: string[];
  fatherName?: string;
  cnicNumber?: string;
  cnicExpiry?: string;
  cnicLifetime?: boolean;
  policeIssuedAt?: string;
  policeExpiresAt?: string;
  experience?: string;
  location?: string;
  ratePerHour?: number;
  password?: string;
  termsAccepted?: boolean;
  privacyAccepted?: boolean;
  legalVersion?: string;
  registrationToken: string;
}

interface AuthContextType {
  user: User | null;
  isLoading: boolean;
  requiresBiometric: boolean;
  sendOtp: (phone: string, purpose: "login" | "registration", role: AppUserRole, email?: string) => Promise<{ success: boolean; code?: string; message?: string; error?: string; expiresInSeconds?: number; resendAfterSeconds?: number }>;
  verifyOtpAndLogin: (phone: string, code: string, remember: boolean, purpose: "login" | "registration", role: AppUserRole) => Promise<{ success: boolean; isNewUser: boolean; user?: User | null; registrationToken?: string; error?: string }>;
  sendEmailOtp: (email: string, role: AppUserRole) => Promise<{ success: boolean; code?: string; message?: string; maskedEmail?: string; expiresInSeconds?: number; resendAfterSeconds?: number; error?: string; errorCode?: string }>;
  verifyEmailOtpAndLogin: (email: string, code: string, remember: boolean, role: AppUserRole) => Promise<{ success: boolean; user?: User | null; error?: string }>;
  loginWithPassword: (identifier: string, password: string, role: AppUserRole, remember?: boolean) => Promise<{ success: boolean; user?: User | null; error?: string }>;
  register: (data: RegisterData) => Promise<{
    success: boolean;
    user?: User | null;
    error?: string;
    errorCode?: string;
    emailVerificationRequired?: boolean;
    emailVerificationSent?: boolean;
    emailVerificationExpiresInSeconds?: number;
    emailVerificationResendAfterSeconds?: number;
    emailVerificationCode?: string;
  }>;
  logout: () => Promise<void>;
  updateUser: (data: Partial<User>) => Promise<void>;
  toggleSaved: (providerId: string) => Promise<void>;
  completeBiometricLogin: () => Promise<{ success: boolean; user?: User | null; error?: string }>;
  promptBiometricSetup: (phone: string, role?: AppUserRole) => Promise<void>;
  configureBiometricLogin: (enabled: boolean, password?: string) => Promise<{ success: boolean; error?: string }>;
  switchRole: (targetRole?: AppUserRole) => Promise<void>;
  refreshUser: () => Promise<boolean>;
  acceptCurrentLegal: () => Promise<{ success: boolean; error?: string }>;
}

const AuthContext = createContext<AuthContextType | null>(null);

const SAVED_KEY = "athoo_saved_providers";
const REMEMBER_KEY = "athoo_remember_me";
const BIOMETRIC_RELOCK_MS = Math.max(60, Number(process.env.EXPO_PUBLIC_BIOMETRIC_RELOCK_SECONDS || 300)) * 1000;
const QUICK_FOREGROUND_RESUME_MS = 15_000;
const FOREGROUND_PROFILE_REFRESH_COOLDOWN_MS = 60_000;

function toAppRole(role?: string): AppUserRole {
  return role === "provider" ? "provider" : "customer";
}

function sanitizeUser(raw: any): User {
  return { ...raw, role: toAppRole(raw?.role) };
}

function isUnauthorizedError(error: unknown): boolean {
  const message = String((error as any)?.message || error || "").toLowerCase();
  return (
    message.includes("401") ||
    message.includes("unauthorized") ||
    message.includes("jwt") ||
    message.includes("token expired") ||
    message.includes("invalid token")
  );
}

function isTransientNetworkError(error: unknown): boolean {
  const code = String((error as any)?.code || "");
  if (code === "SESSION_REFRESH_UNAVAILABLE") return true;
  const message = String((error as any)?.message || error || "").toLowerCase();
  return (
    message.includes("network request failed") ||
    message.includes("failed to fetch") ||
    message.includes("timeout") ||
    message.includes("aborted") ||
    message.includes("load failed") ||
    message.includes("network error")
  );
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [sessionUser, setSessionUser] = useState<{ scope: number; user: User | null }>(() => ({ scope: getSessionGeneration(), user: null }));
  const user = isSessionCurrent(sessionUser.scope) ? sessionUser.user : null;
  const setScopedUser = useCallback((scope: number, next: React.SetStateAction<User | null>) => {
    if (!isSessionCurrent(scope)) return;
    setSessionUser(previous => {
      if (!isSessionCurrent(scope)) return previous;
      const old = previous.scope === scope ? previous.user : null;
      const value = typeof next === "function" ? next(old) : next;
      return previous.scope === scope && previous.user === value ? previous : { scope, user: value };
    });
  }, []);
  const [isLoading, setIsLoading] = useState(true);
  const [requiresBiometric, setRequiresBiometric] = useState(false);
  const queryClient = useQueryClient();
  const sessionClearPromiseRef = useRef<{ scope: number; promise: Promise<string | null> } | null>(null);
  const logoutPromiseRef = useRef<Promise<void> | null>(null);
  const credentialSubmissionRef = useRef(false);
  const backgroundedAtRef = useRef<number | null>(null);
  const lastProviderLocationSyncAtRef = useRef(0);
  const providerLocationSyncPromiseRef = useRef<{ scope: number; promise: Promise<void> } | null>(null);
  const foregroundSyncInFlightRef = useRef<number | null>(null);
  const lastForegroundProfileRefreshAtRef = useRef(0);

  const attachSavedProviders = useCallback(async (u: User | null, scope = getSessionGeneration()) => {
    assertSessionCurrent(scope);
    if (!u) return null;
    if (u.commissionRestricted) return u;
    const storageKey = `${SAVED_KEY}_${u.id}`;
    let cachedIds: string[] = [];
    try {
      const savedRaw = await AsyncStorage.getItem(storageKey);
      const parsed = savedRaw ? JSON.parse(savedRaw) : [];
      cachedIds = Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      cachedIds = [];
    }

    assertSessionCurrent(scope);
    void api.getSavedProviders()
      .then(async (response) => {
        const serverIds = Array.isArray(response?.ids) ? response.ids.map(String) : [];
        if (!isSessionCurrent(scope)) return;
        await AsyncStorage.setItem(storageKey, JSON.stringify(serverIds)).catch(() => undefined);
        setScopedUser(scope, (current) => {
          if (!current || current.id !== u.id) return current;
          const previous = Array.isArray(current.savedProviders) ? current.savedProviders : [];
          if (
            previous.length === serverIds.length &&
            previous.every((value, index) => value === serverIds[index])
          ) return current;
          return { ...current, savedProviders: serverIds };
        });
      })
      .catch(() => undefined);

    return { ...u, savedProviders: cachedIds };
  }, [setScopedUser]);

  const loadUser = useCallback(async () => {
    let scope = getSessionGeneration();
    try {
      let token = await getToken(scope);
      const refreshToken = token ? null : await getRefreshToken(scope);
      assertSessionCurrent(scope);
      if (!token && !refreshToken) {
        await clearSessionProfile(scope).catch(() => undefined);
        assertSessionCurrent(scope);
        setScopedUser(scope, null);
        setRequiresBiometric(false);
        return;
      }

      const remember = (await AsyncStorage.getItem(REMEMBER_KEY)) === "true";
      const biometricEnabled = await isBiometricEnabled();
      assertSessionCurrent(scope);
      if (remember && biometricEnabled) {
        const available = await isBiometricAvailable();
        assertSessionCurrent(scope);
        if (available) {
          // A remembered session stays encrypted on the device, but the app UI
          // remains locked until Face ID / Touch ID / Fingerprint succeeds.
          setScopedUser(scope, null);
          setRequiresBiometric(true);
          return;
        }
        await withSessionStorage(scope, disableBiometric);
        assertSessionCurrent(scope);
      }

      if (!token) {
        const restored = await restoreAccessToken(scope);
        assertSessionCurrent(scope);
        if (restored.status === "renewed" && restored.token) {
          token = restored.token;
        } else if (restored.status === "unavailable") {
          const cachedRaw = await readSessionProfile(scope);
          const cached = cachedRaw ? sanitizeUser(JSON.parse(cachedRaw)) : null;
          if (cached?.id && cached?.phone) setScopedUser(scope, cached);
          setRequiresBiometric(false);
          return;
        } else {
          const clearing = clearToken(scope, disableBiometric);
          scope = getSessionGeneration();
          await clearing;
          assertSessionCurrent(scope);
          setScopedUser(scope, null);
          setRequiresBiometric(false);
          return;
        }
      }

      assertSessionCurrent(scope);
      const res = await api.getMe();
      assertSessionCurrent(scope);
      const rawUser = (res?.user as any) || null;
      if (!rawUser) {
        const clearing = clearToken(scope, disableBiometric);
        scope = getSessionGeneration();
        await clearing;
        assertSessionCurrent(scope);
        setScopedUser(scope, null);
        setRequiresBiometric(false);
        return;
      }
      const hydrated = await attachSavedProviders(sanitizeUser(rawUser), scope);
      assertSessionCurrent(scope);
      setScopedUser(scope, hydrated);
      setRequiresBiometric(false);
    } catch (error) {
      if (!isSessionCurrent(scope)) return;
      // Temporary network failures must never destroy a valid remembered
      // session. Explicit server rejection is handled by the unauthorized
      // callback, which performs one idempotent local session clear.
      if (isUnauthorizedError(error)) {
        const clearing = clearToken(scope, disableBiometric);
        scope = getSessionGeneration();
        await clearing;
        if (!isSessionCurrent(scope)) return;
        setScopedUser(scope, null);
        setRequiresBiometric(false);
      } else if (isTransientNetworkError(error)) {
        try {
          const cachedRaw = await readSessionProfile(scope);
          const cached = cachedRaw ? sanitizeUser(JSON.parse(cachedRaw)) : null;
          if (cached?.id && cached?.phone) setScopedUser(scope, cached);
        } catch {
          // The offline banner remains visible; a later foreground activation
          // retries the authoritative server profile.
        }
      } else {
        appLogger.warn("auth", "Failed to load user profile:", error);
      }
    } finally {
      setIsLoading(false);
    }
  }, [attachSavedProviders, setScopedUser]);

  useEffect(() => { loadUser(); }, [loadUser]);

  useEffect(() => {
    if (!user || requiresBiometric) return;
    void writeSessionProfile(sessionUser.scope, JSON.stringify(user)).catch(() => undefined);
  }, [requiresBiometric, user, sessionUser.scope]);

  useEffect(() => {
    let mounted = true;
    (async () => {
      if (!user || requiresBiometric || user.commissionRestricted) {
        realtime.stop();
        return;
      }
      const token = await getToken(sessionUser.scope);
      if (!mounted || !token || !isSessionCurrent(sessionUser.scope)) return;
      realtime.start();
      void notificationService.syncPushToken(api.baseUrl, token);
    })();
    return () => { mounted = false; realtime.stop(); };
  }, [requiresBiometric, user?.id, user?.commissionRestricted, sessionUser.scope]);

  const refreshUser = useCallback(async (): Promise<boolean> => {
    const scope = sessionUser.scope;
    if (!isSessionCurrent(scope)) return false;
    // Returning false also prevents this foreground cycle from treating a dead
    // session as live: callers must bail out before any token-gated work runs.
    try {
      const res = await api.getMe();
      assertSessionCurrent(scope);
      const rawUser = (res?.user as any) || null;
      if (!rawUser) return false;
      const sanitized = sanitizeUser(rawUser);

      setScopedUser(scope, (current) => {
        const next: User = {
          ...sanitized,
          savedProviders: current?.id === sanitized.id
            ? current.savedProviders
            : sanitized.savedProviders,
        };
        if (!current || current.id !== next.id) return next;
        return JSON.stringify(current) === JSON.stringify(next) ? current : next;
      });
      return true;
    } catch (error) {
      if (!isUnauthorizedError(error) && !isTransientNetworkError(error)) {
        appLogger.warn("auth", "Failed to refresh user profile", error);
      }
      return false;
    }
  }, [setScopedUser, sessionUser.scope]);

  const syncProviderLocation = useCallback(async (force = false) => {
    if (!user?.id || user.role !== "provider" || user.commissionRestricted || requiresBiometric) return;
    const scope = sessionUser.scope;
    if (!isSessionCurrent(scope)) return;
    if (providerLocationSyncPromiseRef.current?.scope === scope) return providerLocationSyncPromiseRef.current.promise;
    const now = Date.now();
    if (!force && now - lastProviderLocationSyncAtRef.current < runtimeConfig.location.providerForegroundSyncIntervalMs) return;

    const task = (async () => {
      const result = await getFastForegroundLocation({
        timeoutMs: 12_000,
        maxCacheAgeMs: runtimeConfig.location.providerForegroundSyncIntervalMs,
        requiredAccuracy: 60,
        freshAccuracy: "highest",
        requestPermission: true,
        rationaleTitle: "Allow precise location",
        rationaleBody: "Athoo uses your current location while the app is open so nearby customers can send you suitable jobs.",
        preferFresh: force,
        requireFresh: true,
      });
      if (!isSessionCurrent(scope) || result.permission !== "granted" || !result.location) return;

      const response = await api.updateProviderLocation({
        latitude: result.location.latitude,
        longitude: result.location.longitude,
        accuracy: result.location.accuracy,
      });
      if (!isSessionCurrent(scope)) return;
      lastProviderLocationSyncAtRef.current = Date.now();
      if (response.user) {
        setScopedUser(scope, (current) => current?.id === response.user.id
          ? { ...current, ...sanitizeUser(response.user), savedProviders: current.savedProviders }
          : current);
      }
    })().catch((error) => {
      if (!isTransientNetworkError(error) && !isUnauthorizedError(error)) {
        appLogger.warn("location", "Provider foreground location sync failed", error);
      }
    }).finally(() => {
      if (providerLocationSyncPromiseRef.current?.scope === scope) providerLocationSyncPromiseRef.current = null;
    });

    providerLocationSyncPromiseRef.current = { scope, promise: task };
    return task;
  }, [requiresBiometric, user?.id, user?.role, user?.commissionRestricted, sessionUser.scope, setScopedUser]);

  useEffect(() => {
    if (user?.role === "provider" && user.isAvailable !== false && !requiresBiometric) {
      void syncProviderLocation(true);
    }
  }, [requiresBiometric, syncProviderLocation, user?.id, user?.isAvailable, user?.role]);

  useEffect(() => {
    if (user?.role !== "provider" || user.isAvailable === false || requiresBiometric) return;
    const timer = setInterval(() => {
      if (AppState.currentState === "active") void syncProviderLocation(false);
    }, runtimeConfig.location.providerForegroundSyncIntervalMs);
    return () => clearInterval(timer);
  }, [requiresBiometric, syncProviderLocation, user?.id, user?.isAvailable, user?.role]);

  useEffect(() => {
    if (!user?.id || requiresBiometric) return;
    const timer = setInterval(() => {
      if (AppState.currentState !== "active") return;
      void (async () => {
        const token = await getToken(sessionUser.scope);
        if (!token || !isSessionCurrent(sessionUser.scope)) return;
        void notificationService.syncPushToken(api.baseUrl, token, { force: true });
      })();
    }, runtimeConfig.notifications.pushTokenSyncIntervalMs);
    return () => clearInterval(timer);
  }, [requiresBiometric, user?.id, sessionUser.scope]);

  useEffect(() => {
    if (!user) return;
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "background" || state === "inactive") {
        if (backgroundedAtRef.current === null) backgroundedAtRef.current = Date.now();
        return;
      }
      if (state !== "active") return;

      const backgroundedAt = backgroundedAtRef.current;
      backgroundedAtRef.current = null;
      const now = Date.now();

      void (async () => {
        if (!isSessionCurrent(sessionUser.scope)) return;
        if (
          backgroundedAt &&
          now - backgroundedAt >= BIOMETRIC_RELOCK_MS &&
          await isBiometricEnabled() &&
          await isBiometricAvailable()
        ) {
          if (isSessionCurrent(sessionUser.scope)) setRequiresBiometric(true);
          return;
        }

        if (!isSessionCurrent(sessionUser.scope)) return;
        if (backgroundedAt && now - backgroundedAt < QUICK_FOREGROUND_RESUME_MS) return;
        if (
          foregroundSyncInFlightRef.current === sessionUser.scope ||
          now - lastForegroundProfileRefreshAtRef.current <
            FOREGROUND_PROFILE_REFRESH_COOLDOWN_MS
        ) return;

        foregroundSyncInFlightRef.current = sessionUser.scope;
        lastForegroundProfileRefreshAtRef.current = now;
        try {
          const sessionValid = await refreshUser();
          if (!sessionValid || !isSessionCurrent(sessionUser.scope)) return;
          const token = await getToken(sessionUser.scope);
          if (!isSessionCurrent(sessionUser.scope)) return;
          if (token) void notificationService.syncPushToken(api.baseUrl, token, { force: true });
          if (user.role === "provider" && user.isAvailable !== false) {
            void syncProviderLocation(false);
          }
        } finally {
          if (foregroundSyncInFlightRef.current === sessionUser.scope) foregroundSyncInFlightRef.current = null;
        }
      })();
    });
    return () => subscription.remove();
  }, [refreshUser, syncProviderLocation, user?.id, user?.isAvailable, user?.role, sessionUser.scope]);

  const sendOtp = useCallback(async (
    phone: string,
    purpose: "login" | "registration",
    role: AppUserRole,
    email?: string,
  ) => {
    try {
      const res = await api.sendOtp(phone.trim(), purpose, role, email?.trim() || undefined);
      if (!res.success) return { success: false, error: res.message || "Failed to send OTP" };
      return {
        success: true,
        code: res.code,
        message: res.message,
        expiresInSeconds: res.expiresInSeconds,
        resendAfterSeconds: res.resendAfterSeconds,
      };
    } catch (e: unknown) {
      return { success: false, error: apiErrorToMessage(e, "We could not send the verification code. Please try again.") };
    }
  }, []);

  const installSession = useCallback(async (scope: number, token: string, refreshToken: string | null, remember: boolean) => {
    assertSessionCurrent(scope);
    const installing = replaceSessionCredentials(scope, token, refreshToken, remember);
    const next = getSessionGeneration();
    realtime.stop();
    notificationService.resetSyncedToken();
    queryClient.clear();
    lastForegroundProfileRefreshAtRef.current = 0;
    lastProviderLocationSyncAtRef.current = 0;
    backgroundedAtRef.current = null;
    setScopedUser(next, null);
    setRequiresBiometric(false);
    return installing;
  }, [queryClient, setScopedUser]);

  const verifyOtpAndLogin = useCallback(async (
    phone: string,
    code: string,
    remember: boolean,
    purpose: "login" | "registration",
    role: AppUserRole,
  ) => {
    if (credentialSubmissionRef.current) return { success: false, isNewUser: false, error: "A sign-in or registration is already in progress. Please wait." };
    credentialSubmissionRef.current = true;
    let scope = getSessionGeneration();
    try {
      await logoutPromiseRef.current;
      assertSessionCurrent(scope);
      const res = await api.verifyOtp(phone.trim(), code.trim(), purpose, role);
      if (!res.success) return { success: false, isNewUser: false, error: "Invalid OTP" };
      if (purpose === "registration") {
        if (!res.registrationToken) {
          return { success: false, isNewUser: true, error: "Phone verification could not be completed. Please request a new code." };
        }
        return { success: true, isNewUser: true, user: null, registrationToken: res.registrationToken };
      }
      if (!res.token) return { success: false, isNewUser: false, error: "Login token not received from server" };
      scope = await installSession(scope, res.token, res.refreshToken || null, remember);
      const savedToken = await getToken(scope);
      assertSessionCurrent(scope);
      if (!savedToken) return { success: false, isNewUser: false, error: "Token was not saved on device" };
      const rawUser = await resolveSignInProfile(res.user, role, api.getMe);
      if (!rawUser) return { success: false, isNewUser: false, error: "User profile could not be loaded" };
      const hydrated = await attachSavedProviders(sanitizeUser(rawUser), scope);
      await writeSessionProfile(scope, JSON.stringify(hydrated)).catch(() => undefined);
      assertSessionCurrent(scope);
      setScopedUser(scope, hydrated);
      setRequiresBiometric(false);
      return { success: true, isNewUser: false, user: hydrated };
    } catch (e: unknown) {
      return { success: false, isNewUser: false, error: apiErrorToMessage(e, "Verification failed. Please request a new code and try again.") };
    } finally {
      credentialSubmissionRef.current = false;
    }
  }, [attachSavedProviders, installSession, setScopedUser]);

  const sendEmailOtp = useCallback(async (email: string, role: AppUserRole) => {
    try {
      const res = await api.sendEmailOtp(email.trim().toLowerCase(), role);
      return {
        success: res.success === true,
        code: res.code,
        message: res.message,
        maskedEmail: res.maskedEmail,
        expiresInSeconds: res.expiresInSeconds,
        resendAfterSeconds: res.resendAfterSeconds,
      };
    } catch (error: unknown) {
      const errorCode =
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        typeof (error as { code?: unknown }).code === "string"
          ? (error as { code: string }).code
          : undefined;

      return {
        success: false,
        error: apiErrorToMessage(
          error,
          "We could not send the email sign-in code. Please try another login method.",
        ),
        errorCode,
      };
    }
  }, []);

  const verifyEmailOtpAndLogin = useCallback(async (email: string, code: string, remember: boolean, role: AppUserRole) => {
    if (credentialSubmissionRef.current) return { success: false, error: "A sign-in or registration is already in progress. Please wait." };
    credentialSubmissionRef.current = true;
    let scope = getSessionGeneration();
    try {
      await logoutPromiseRef.current;
      assertSessionCurrent(scope);
      const res = await api.verifyEmailOtp(email.trim().toLowerCase(), code.trim(), role);
      if (!res.token) return { success: false, error: "Login token not received from server" };
      scope = await installSession(scope, res.token, res.refreshToken || null, remember);
      const savedToken = await getToken(scope);
      assertSessionCurrent(scope);
      if (!savedToken) return { success: false, error: "Token was not saved on device" };
      const rawUser = await resolveSignInProfile(res.user, role, api.getMe);
      if (!rawUser) return { success: false, error: "User profile could not be loaded" };
      const hydrated = await attachSavedProviders(sanitizeUser(rawUser), scope);
      await writeSessionProfile(scope, JSON.stringify(hydrated)).catch(() => undefined);
      assertSessionCurrent(scope);
      setScopedUser(scope, hydrated);
      setRequiresBiometric(false);
      return { success: true, user: hydrated };
    } catch (error: unknown) {
      return { success: false, error: apiErrorToMessage(error, "Email verification failed. Request a new code and try again.") };
    } finally {
      credentialSubmissionRef.current = false;
    }
  }, [attachSavedProviders, installSession, setScopedUser]);

  const loginWithPassword = useCallback(async (identifier: string, password: string, role: AppUserRole, remember = true) => {
    if (credentialSubmissionRef.current) return { success: false, error: "A sign-in or registration is already in progress. Please wait." };
    credentialSubmissionRef.current = true;
    let scope = getSessionGeneration();
    try {
      await logoutPromiseRef.current;
      assertSessionCurrent(scope);
      const res = await api.loginWithPassword({ identifier: identifier.trim(), password, role });
      if (!res.token) return { success: false, error: "Login token not received from server" };
      scope = await installSession(scope, res.token, res.refreshToken || null, remember);
      const savedToken = await getToken(scope);
      assertSessionCurrent(scope);
      if (!savedToken) return { success: false, error: "Token was not saved on device" };
      const rawUser = await resolveSignInProfile(res.user, role, api.getMe);
      if (!rawUser) return { success: false, error: "User profile could not be loaded" };
      const hydrated = await attachSavedProviders(sanitizeUser(rawUser), scope);
      await writeSessionProfile(scope, JSON.stringify(hydrated)).catch(() => undefined);
      assertSessionCurrent(scope);
      setScopedUser(scope, hydrated);
      setRequiresBiometric(false);
      return { success: true, user: hydrated };
    } catch (e: unknown) {
      return { success: false, error: apiErrorToMessage(e, "Login failed. Please check your details and try again.") };
    } finally {
      credentialSubmissionRef.current = false;
    }
  }, [attachSavedProviders, installSession, setScopedUser]);

  const register = useCallback(async (data: RegisterData) => {
    if (credentialSubmissionRef.current) return { success: false, error: "A sign-in or registration is already in progress. Please wait." };
    credentialSubmissionRef.current = true;
    let scope = getSessionGeneration();
    try {
      await logoutPromiseRef.current;
      assertSessionCurrent(scope);
      const res = await api.register({
        name: data.name,
        phone: data.phone.trim(),
        email: data.email,
        role: data.role,
        services: data.services || [],
        fatherName: data.fatherName,
        cnicNumber: data.cnicNumber,
        cnicExpiry: data.cnicExpiry,
        cnicLifetime: data.cnicLifetime,
        policeIssuedAt: data.policeIssuedAt,
        policeExpiresAt: data.policeExpiresAt,
        experience: data.experience,
        location: data.location,
        ratePerHour: data.ratePerHour,
        password: data.password,
        termsAccepted: data.termsAccepted,
        privacyAccepted: data.privacyAccepted,
        legalVersion: data.legalVersion,
        registrationToken: data.registrationToken,
      });
      if (!res.token) return { success: false, error: "Registration token not received from server" };
      scope = await installSession(scope, res.token, res.refreshToken || null, true);
      const savedToken = await getToken(scope);
      assertSessionCurrent(scope);
      if (!savedToken) return { success: false, error: "Token was not saved on device" };
      // A transient profile refresh must not turn a committed registration
      // with valid tokens and a server-projected user into a reported failure.
      const me = await api.getMe().catch((error: unknown) => {
        const status = (error as { status?: number } | null)?.status;
        if (status === 401 || status === 403) throw error;
        return null;
      });
      const rawUser = (me?.user as any) || (res.user as any) || null;
      if (!rawUser) return { success: false, error: "User profile could not be loaded" };
      const hydrated = await attachSavedProviders(sanitizeUser({ ...rawUser, savedProviders: [] }), scope);
      await writeSessionProfile(scope, JSON.stringify(hydrated)).catch(() => undefined);
      assertSessionCurrent(scope);
      setScopedUser(scope, hydrated);
      setRequiresBiometric(false);
      return {
        success: true,
        user: hydrated,
        emailVerificationRequired: res.emailVerificationRequired,
        emailVerificationSent: res.emailVerificationSent,
        emailVerificationExpiresInSeconds: res.emailVerificationExpiresInSeconds,
        emailVerificationResendAfterSeconds: res.emailVerificationResendAfterSeconds,
        emailVerificationCode: res.emailVerificationCode,
      };
    } catch (e: unknown) {
      return { success: false, error: apiErrorToMessage(e, "Registration could not be completed. Please try again."), errorCode: typeof (e as { code?: unknown } | null)?.code === "string" ? (e as { code: string }).code : undefined };
    } finally {
      credentialSubmissionRef.current = false;
    }
  }, [attachSavedProviders, installSession, setScopedUser]);

  useEffect(() => {
    if (user?.id) {
      notificationService.init().catch(() => {});
    }
  }, [user?.id]);

  const clearLocalSession = useCallback((disableQuickLogin = true, scope = getSessionGeneration()): Promise<string | null> => {
    if (!isSessionCurrent(scope)) return Promise.resolve(null);
    if (sessionClearPromiseRef.current?.scope === scope) return sessionClearPromiseRef.current.promise;

    // Invalidate the owner before any device or native storage await.
    const cleared = clearToken(scope, disableQuickLogin ? disableBiometric : undefined);
    const clearedScope = getSessionGeneration();
    realtime.stop();
    notificationService.resetSyncedToken();
    queryClient.clear();
    setScopedUser(clearedScope, null);
    setRequiresBiometric(false);
    const task = cleared.catch(() => null).finally(() => {
      if (sessionClearPromiseRef.current?.scope === clearedScope) sessionClearPromiseRef.current = null;
    });
    sessionClearPromiseRef.current = { scope: clearedScope, promise: task };
    return task;
  }, [queryClient, setScopedUser]);

  const expireSession = useCallback(async () => {
    await clearLocalSession(true);
  }, [clearLocalSession]);

  const logout = useCallback((): Promise<void> => {
    const scope = sessionUser.scope;
    if (!isSessionCurrent(scope)) return Promise.resolve();
    if (logoutPromiseRef.current) return logoutPromiseRef.current;

    const task = (async () => {
      // Capture the old credential during the ordered clear, rather than
      // waiting for device lookup before invalidating the current session.
      const [token, deviceId] = await Promise.all([
        clearLocalSession(true, scope),
        getDeviceId().catch(() => ""),
      ]);

      if (!token) return;
      const baseUrl = String(api.baseUrl || "").replace(/\/$/, "");
      if (!baseUrl) return;

      await fetchTextWithinDeadline(`${baseUrl}/api/auth/logout`, {
        method: "POST",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${token}`,
          ...(deviceId ? { "X-Athoo-Device-Id": deviceId } : {}),
        },
      }, 4000).catch(() => undefined);
    })().finally(() => {
      logoutPromiseRef.current = null;
    });

    logoutPromiseRef.current = task;
    return task;
  }, [clearLocalSession, sessionUser.scope]);

  useEffect(() => {
    setUnauthorizedHandler(() => { void expireSession(); });
    return () => { setUnauthorizedHandler(null); };
  }, [expireSession]);

  const updateUser = useCallback(async (data: Partial<User>) => {
    if (!user) return;
    const scope = sessionUser.scope;
    assertSessionCurrent(scope);
    try {
      const { savedProviders, id, role, phone, joinedAt, ...apiData } = data;
      if (Object.keys(apiData).length > 0) {
        const res = await api.updateMe(apiData as Parameters<typeof api.updateMe>[0]);
        const updated = { ...user, ...sanitizeUser(res.user as any), savedProviders: user.savedProviders };
        if (data.savedProviders !== undefined) updated.savedProviders = data.savedProviders;
        setScopedUser(scope, updated);
      } else if (data.savedProviders !== undefined) {
        setScopedUser(scope, { ...user, savedProviders: data.savedProviders });
      }
    } catch (err) {
      if (!isSessionCurrent(scope)) throw err;
      const { profileImage, profileColor, ...localSafeData } = data;
      if (Object.keys(localSafeData).length > 0) setScopedUser(scope, { ...user, ...localSafeData });
      if (profileImage !== undefined || profileColor !== undefined) throw err;
    }
  }, [user, setScopedUser, sessionUser.scope]);

  const toggleSaved = useCallback(async (providerId: string) => {
    if (!user || !providerId) return;
    const scope = sessionUser.scope;
    assertSessionCurrent(scope);
    const saved = Array.isArray(user.savedProviders) ? user.savedProviders : [];
    const exists = saved.includes(providerId);
    const newSaved = exists ? saved.filter((id) => id !== providerId) : [...saved, providerId];
    const storageKey = `${SAVED_KEY}_${user.id}`;

    setScopedUser(scope, (current) => current ? { ...current, savedProviders: newSaved } : current);
    await AsyncStorage.setItem(storageKey, JSON.stringify(newSaved));

    try {
      assertSessionCurrent(scope);
      if (exists) await api.removeSavedProvider(providerId);
      else await api.saveProvider(providerId);
    } catch (error) {
      setScopedUser(scope, (current) => current ? { ...current, savedProviders: saved } : current);
      if (isSessionCurrent(scope)) await AsyncStorage.setItem(storageKey, JSON.stringify(saved));
      throw error;
    }
  }, [user, setScopedUser, sessionUser.scope]);

  const switchRole = useCallback(async (targetRole?: AppUserRole) => {
    if (!user) return;
    const scope = sessionUser.scope;
    assertSessionCurrent(scope);
    const res = await api.switchRole(targetRole);
    if (!res?.token || !res?.user) throw new Error("Invalid response from server");
    await replaceRoleAccess(scope, res.token);
    const updatedUser = await attachSavedProviders(sanitizeUser(res.user as any), scope);
    assertSessionCurrent(scope);
    setScopedUser(scope, updatedUser);
    setRequiresBiometric(false);
    if (await isBiometricEnabled() && isSessionCurrent(scope) && updatedUser?.phone) {
      await withSessionStorage(scope, () => enableBiometric(updatedUser.phone, updatedUser.role));
    }
    // The root session route guard owns role transitions, preventing duplicate
    // navigation and startup/login flicker.
  }, [user, attachSavedProviders, setScopedUser, sessionUser.scope]);

  const completeBiometricLogin = useCallback(async () => {
    const scope = getSessionGeneration();
    try {
      if (!(await isBiometricEnabled())) {
        return { success: false, error: "Device authentication login is not enabled" };
      }
      const available = await isBiometricAvailable();
      if (!available) {
        await withSessionStorage(scope, disableBiometric);
        return { success: false, error: "No supported Face ID, Touch ID, fingerprint, face unlock, or iris method is enrolled on this device. Please sign in with your Athoo password or OTP." };
      }
      const result = await authenticateWithBiometric("Sign in to Athoo");
      if (!result.success) return { success: false, error: result.error || "Authentication cancelled or failed" };

      assertSessionCurrent(scope);
      let token = await getToken(scope);
      assertSessionCurrent(scope);
      if (!token) {
        const restored = await restoreAccessToken(scope);
        if (restored.status === "renewed" && restored.token) {
          token = restored.token;
        } else if (restored.status === "unavailable") {
          return { success: false, error: "Your session is saved, but Athoo cannot reconnect yet. Please try again." };
        } else {
          await clearLocalSession(true, scope);
          return { success: false, error: "Session expired. Please login again." };
        }
      }
      assertSessionCurrent(scope);
      const res = await api.getMe();
      assertSessionCurrent(scope);
      const rawUser = (res?.user as any) || null;
      if (!rawUser) {
        await clearLocalSession(true, scope);
        return { success: false, error: "Session expired. Please login again." };
      }
      if (rawUser.biometricEnabled !== true) {
        await withSessionStorage(scope, disableBiometric);
        setRequiresBiometric(false);
        return { success: false, error: "Device authentication must be enabled again from Athoo Security settings." };
      }
      const hydrated = await attachSavedProviders(sanitizeUser(rawUser), scope);
      assertSessionCurrent(scope);
      setScopedUser(scope, hydrated);
      setRequiresBiometric(false);
      return { success: true, user: hydrated };
    } catch (error: unknown) {
      if (isSessionCurrent(scope) && isUnauthorizedError(error)) {
        await clearLocalSession(true, scope);
        return { success: false, error: "Session expired. Please login again." };
      }
      return { success: false, error: apiErrorToMessage(error, "Device authentication failed. Please try again or use password/OTP.") };
    }
  }, [attachSavedProviders, clearLocalSession, setScopedUser]);

  const promptBiometricSetup = useCallback(async (phone: string, role?: AppUserRole) => {
    const scope = getSessionGeneration();
    try {
      // Biometric login is enabled only from the explicit Security setting,
      // where password and device biometric verification are both completed.
      if (!(await isBiometricEnabled())) return;
      const normalizedRole = role || "customer";
      const [savedPhone, savedRole] = await Promise.all([
        getBiometricPhone(),
        getBiometricRole(),
      ]);
      if (savedPhone !== phone || savedRole !== normalizedRole) {
        await withSessionStorage(scope, disableBiometric);
      }
    } catch {}
  }, []);

  const configureBiometricLogin = useCallback(async (enabled: boolean, password?: string) => {
    if (!user?.id || !user.phone) {
      return { success: false, error: "A signed-in account is required." };
    }

    const scope = sessionUser.scope;
    try {
      assertSessionCurrent(scope);
      if (!enabled) {
        const response = await api.setBiometricPreference({ enabled: false });
        assertSessionCurrent(scope);
        await withSessionStorage(scope, disableBiometric);
        assertSessionCurrent(scope);
        setScopedUser(scope, (current) => current ? {
          ...current,
          ...sanitizeUser(response.user as any),
          savedProviders: current.savedProviders,
        } : current);
        setRequiresBiometric(false);
        return { success: true };
      }

      if (!(await isBiometricAvailable())) {
        return { success: false, error: "Set up Face ID, Touch ID, fingerprint, face unlock, or iris authentication in your phone security settings first. Your device passcode can remain the native fallback." };
      }

      const verification = await authenticateWithBiometric("Confirm biometric login for Athoo");
      if (!verification.success) {
        return { success: false, error: verification.error || "Device authentication failed." };
      }

      assertSessionCurrent(scope);
      const response = await api.setBiometricPreference({
        enabled: true,
        password: String(password || ""),
      });

      assertSessionCurrent(scope);
      try {
        if (!await rememberCurrentCredentials(scope)) {
          throw new Error("Your session cannot be remembered securely. Sign in again and retry.");
        }
        assertSessionCurrent(scope);
        await withSessionStorage(scope, () => enableBiometric(user.phone, user.role));

        const [localEnabled, savedPhone, savedRole] = await Promise.all([
          isBiometricEnabled(),
          getBiometricPhone(),
          getBiometricRole(),
        ]);
        const expectedRole = user.role === "provider" ? "provider" : "customer";

        if (
          response.user?.biometricEnabled !== true ||
          !localEnabled ||
          savedPhone !== user.phone ||
          savedRole !== expectedRole
        ) {
          throw new Error("Athoo could not securely save the biometric login setting on this device.");
        }
      } catch (storageError) {
        if (isSessionCurrent(scope)) {
          await api.setBiometricPreference({ enabled: false }).catch(() => undefined);
          if (isSessionCurrent(scope)) await withSessionStorage(scope, disableBiometric).catch(() => undefined);
        }
        throw storageError;
      }

      assertSessionCurrent(scope);
      setScopedUser(scope, (current) => current ? {
        ...current,
        ...sanitizeUser(response.user as any),
        savedProviders: current.savedProviders,
      } : current);
      setRequiresBiometric(false);
      return { success: true };
    } catch (error: unknown) {
      return {
        success: false,
        error: apiErrorToMessage(error, enabled
          ? "Device authentication could not be enabled. Check your password and try again."
          : "Device authentication could not be disabled. Please try again."),
      };
    }
  }, [user?.id, user?.phone, user?.role, setScopedUser, sessionUser.scope]);


  const acceptCurrentLegal = useCallback(async () => {
    const scope = sessionUser.scope;
    try {
      assertSessionCurrent(scope);
      const res = await api.acceptCurrentLegal();
      assertSessionCurrent(scope);
      const rawUser = res?.user ?? null;
      if (rawUser) {
        const hydrated = await attachSavedProviders(sanitizeUser(rawUser), scope);
        assertSessionCurrent(scope);
        setScopedUser(scope, hydrated);
      } else if (user) {
        setScopedUser(scope, { ...user, legalVersion: res?.legalVersion ?? user.legalVersion });
      }
      return { success: true };
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : "Failed to accept the latest Terms";
      return { success: false, error: msg };
    }
  }, [attachSavedProviders, user, setScopedUser, sessionUser.scope]);

  return <AuthContext.Provider value={{ user, isLoading, requiresBiometric, sendOtp, verifyOtpAndLogin, sendEmailOtp, verifyEmailOtpAndLogin, loginWithPassword, register, logout, updateUser, toggleSaved, completeBiometricLogin, promptBiometricSetup, configureBiometricLogin, switchRole, refreshUser, acceptCurrentLegal }}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}
