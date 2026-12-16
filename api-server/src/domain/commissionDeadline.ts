export const COMMISSION_LIMIT_REASON = "Commission due limit reached. Please clear your Athoo dues.";
export const COMMISSION_OVERDUE_REASON = "Your Athoo commission is overdue. Please clear your balance.";
export const COMMISSION_WARNING_DAYS = [7, 10] as const;
export const COMMISSION_BLOCK_DAY = 15;
export const COMMISSION_PROOF_NAME = /^commission-payment-receipt\.(?:png|jpg|jpeg)$/i;

type ProviderCommissionAccount = {
  role?: string | null;
  isBlocked?: boolean | null;
  blockedReason?: string | null;
  pendingCommission?: number | null;
};

export function isCommissionRestricted(user: ProviderCommissionAccount | null | undefined): boolean {
  return Boolean(user?.role === "provider" && user.isBlocked && Number(user.pendingCommission) > 0 &&
    (user.blockedReason === COMMISSION_LIMIT_REASON || user.blockedReason === COMMISSION_OVERDUE_REASON));
}

export function commissionBlockCleared(user: ProviderCommissionAccount, remaining: number): boolean {
  return remaining === 0 && isCommissionRestricted(user);
}

export type CommissionLimitChange = { effectiveAt: string; limit: number };

export function currentCommissionLimit(policy: {
  defaultCommissionLimit: number;
  commissionLimitUpdatedAt?: string;
  commissionLimitSchedule?: CommissionLimitChange[];
}, now = Date.now()): number {
  let limit = policy.defaultCommissionLimit;
  let currentFrom = Date.parse(policy.commissionLimitUpdatedAt || "") || 0;
  for (const entry of policy.commissionLimitSchedule ?? []) {
    const time = Date.parse(entry.effectiveAt);
    if (time > currentFrom && time <= now) {
      currentFrom = time;
      limit = entry.limit;
    }
  }
  return limit;
}

export const COMMISSION_LIMIT_THRESHOLDS = [50, 75, 90, 100] as const;

export function commissionThresholdMask(balance: number, limit: number): number {
  if (!(limit > 0)) return 0;
  return COMMISSION_LIMIT_THRESHOLDS.reduce((mask, percent, index) =>
    balance * 100 >= limit * percent ? mask | (1 << index) : mask, 0);
}

export function providerCommissionLimit(
  provider: { commissionLimit?: number | null },
  policy: Parameters<typeof currentCommissionLimit>[0],
  now = Date.now(),
): number {
  return provider.commissionLimit != null && provider.commissionLimit > 0
    ? provider.commissionLimit : currentCommissionLimit(policy, now);
}
