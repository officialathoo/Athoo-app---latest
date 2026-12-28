export const MAX_REPORT_DAYS = 1827;
export function parseAdminReportRange(from: unknown, to: unknown, now = new Date()) {
  const parse = (value: unknown, fallback: Date) => {
    if (value === undefined || value === "") return fallback;
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
    const parsed = new Date(value + "T00:00:00.000Z");
    return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value ? parsed : null;
  };
  const today = new Date(now.toISOString().slice(0, 10) + "T00:00:00.000Z");
  const start = parse(from, new Date(today.getTime() - 29 * 86400000));
  const finish = parse(to, today);
  if (!start || !finish || start > finish) return null;
  const days = Math.round((finish.getTime() - start.getTime()) / 86400000) + 1;
  if (days > MAX_REPORT_DAYS) return null;
  return { from: start, to: new Date(finish.getTime() + 86_400_000 - 1), days, granularity: days > 366 ? "month" as const : "day" as const };
}
