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

export function commissionBlockCleared(user: ProviderCommissionAccount, remaining: number, limit: number): boolean {
  if (!isCommissionRestricted(user)) return false;
  return remaining === 0 || (user.blockedReason === COMMISSION_LIMIT_REASON && remaining < limit);
}
