export type BillingPromotion = {
  discountType: string | null | undefined;
  discountValue: number | null | undefined;
  minBookingValue?: number | null;
  maxDiscountAmount?: number | null;
};

export function calculateBillingDiscount(promo: BillingPromotion, bill: number): number {
  const gross = Math.max(0, Math.round(bill));
  if (!Number.isFinite(gross) || gross <= 0 || gross < (promo.minBookingValue ?? 0)) return 0;
  const value = promo.discountValue ?? 0;
  if (!Number.isFinite(value) || value <= 0) return 0;
  const discount = promo.discountType === "fixed" ? value
    : promo.discountType === "percentage" ? gross * Math.min(value, 100) / 100 : 0;
  return Math.round(Math.min(gross, promo.maxDiscountAmount ?? gross, discount));
}

export type IncentiveRule = {
  id: string;
  name: string;
  isActive: boolean;
  audience: string;
  providerIds: string[];
  discountPercent: number;
  completedJobsRequired: number;
  minimumJobValue: number;
  monthlyJobValueRequired: number;
};

export function chooseCommissionIncentive(
  rules: IncentiveRule[],
  input: { providerId: string; previousJobs: number; previousJobValue: number; jobValue: number; commission: number },
) {
  let best: { rule: IncentiveRule; discount: number } | null = null;
  for (const rule of rules) {
    if (!rule.isActive || (rule.audience !== "all" && !rule.providerIds.includes(input.providerId))) continue;
    if (input.previousJobs < rule.completedJobsRequired || input.previousJobValue < rule.monthlyJobValueRequired ||
        input.jobValue < rule.minimumJobValue) continue;
    const discount = calculateBillingDiscount({ discountType: "percentage", discountValue: rule.discountPercent }, input.commission);
    if (discount > 0 && (!best || discount > best.discount ||
        (discount === best.discount && rule.id < best.rule.id))) best = { rule, discount };
  }
  return best;
}
