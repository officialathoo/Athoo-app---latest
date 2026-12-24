export const MAX_HOURLY_OFFER_PKR = 10_000_000;
export const MAX_TRAVEL_CHARGE_PKR = 1_000_000;

export function boundedWholeAmount(value: unknown, { min, max }: { min: number; max: number }): number | null {
  const amount = typeof value === "number"
    ? value
    : typeof value === "string" && /^\d{1,9}$/.test(value.trim())
      ? Number(value.trim())
      : NaN;

  return Number.isSafeInteger(amount) && amount >= min && amount <= max ? amount : null;
}
