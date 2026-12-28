export const MAX_REPORT_DAYS = 1827;
const DAY = 86_400_000;
const date = (value: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
  const time = Date.parse(value + "T00:00:00.000Z");
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value ? time : NaN;
};
export function validateReportRange(from: string, to: string) {
  const start = date(from), end = date(to);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) return "Choose a valid start and end date.";
  if ((end - start) / DAY + 1 > MAX_REPORT_DAYS) return "Choose a date range of up to five years.";
  return null;
}
const iso = (time: number) => new Date(time).toISOString().slice(0, 10);
export function splitReportRange(from: string, to: string, maxDays = 365): { from: string; to: string }[] {
  const error = validateReportRange(from, to);
  if (error) throw new Error(error);
  if (!Number.isSafeInteger(maxDays) || maxDays < 1 || maxDays > 366) throw new Error("Invalid chunk size");
  const chunks: { from: string; to: string }[] = [];
  const end = date(to);
  for (let cursor = date(from); cursor <= end; cursor += maxDays * DAY) chunks.push({ from: iso(cursor), to: iso(Math.min(end, cursor + (maxDays - 1) * DAY)) });
  return chunks;
}
export function aggregateRows<T>(rows: readonly T[], key: keyof T, fields: readonly (keyof T)[], keyTransform: (value: string) => string = value => value): T[] {
  const result = new Map<string, T>();
  for (const row of rows) {
    const value = keyTransform(String(row[key]));
    let item = result.get(value);
    if (!item) {
      item = { ...row, [key]: value };
      for (const field of fields) item[field] = 0 as T[typeof field];
      result.set(value, item);
    }
    for (const field of fields) item[field] = (Number(item[field]) + Number(row[field] || 0)) as T[typeof field];
  }
  return Array.from(result.values()).sort((a, b) => String(a[key]).localeCompare(String(b[key])));
}
