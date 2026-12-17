const DEFAULT_TIME_ZONE = "Asia/Karachi";

type DateTimeParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
};

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  const cached = formatterCache.get(timeZone);
  if (cached) return cached;
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  // Force validation now so an invalid deployment value fails predictably.
  formatter.format(new Date(0));
  formatterCache.set(timeZone, formatter);
  return formatter;
}

function zonedParts(value: Date, timeZone: string): DateTimeParts | null {
  const parts = formatterFor(timeZone).formatToParts(value);
  const read = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((part) => part.type === type)?.value);
  const result = {
    year: read("year"),
    month: read("month"),
    day: read("day"),
    hour: read("hour"),
    minute: read("minute"),
    second: read("second"),
  };
  return Object.values(result).every(Number.isFinite) ? result : null;
}

function sameMinute(left: DateTimeParts, right: DateTimeParts): boolean {
  return left.year === right.year
    && left.month === right.month
    && left.day === right.day
    && left.hour === right.hour
    && left.minute === right.minute;
}

export function getBookingTimeZone(environment: NodeJS.ProcessEnv = process.env): string {
  const timeZone = String(environment.BOOKING_TIME_ZONE || DEFAULT_TIME_ZONE).trim();
  formatterFor(timeZone);
  return timeZone;
}

export function parseScheduledDateTime(
  dateValue: unknown,
  timeValue: unknown,
  timeZone = getBookingTimeZone(),
): Date | null {
  const date = String(dateValue || "").trim();
  const time = String(timeValue || "").trim();
  const dateMatch = date.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const timeMatch = time.match(/^(\d{1,2}):(\d{2})(?:\s*(AM|PM))?$/i);
  if (!dateMatch || !timeMatch) return null;

  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  let hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);
  const meridiem = String(timeMatch[3] || "").toUpperCase();

  if (meridiem) {
    if (hour < 1 || hour > 12) return null;
    if (meridiem === "PM" && hour < 12) hour += 12;
    if (meridiem === "AM" && hour === 12) hour = 0;
  }
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return null;
  }

  const localParts = { year, month, day, hour, minute, second: 0 };
  const calendarCheck = new Date(Date.UTC(year, month - 1, day, hour, minute, 0));
  if (calendarCheck.getUTCFullYear() !== year
    || calendarCheck.getUTCMonth() + 1 !== month
    || calendarCheck.getUTCDate() !== day) {
    return null;
  }

  // Convert an IANA-zone wall-clock time into an absolute instant. Repeating
  // the offset calculation handles zones whose offset changes near the target.
  const localAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0);
  let instantMs = localAsUtc;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const atInstant = zonedParts(new Date(instantMs), timeZone);
    if (!atInstant) return null;
    const representedAsUtc = Date.UTC(
      atInstant.year,
      atInstant.month - 1,
      atInstant.day,
      atInstant.hour,
      atInstant.minute,
      atInstant.second,
    );
    const offsetMs = representedAsUtc - instantMs;
    const corrected = localAsUtc - offsetMs;
    if (corrected === instantMs) break;
    instantMs = corrected;
  }

  const instant = new Date(instantMs);
  const verified = zonedParts(instant, timeZone);
  return verified && sameMinute(verified, localParts) ? instant : null;
}

export function getNoShowEligibleAt(input: {
  scheduledDate: unknown;
  scheduledTime: unknown;
  acceptedOrLastActivityAt?: Date | string | null;
  graceMs: number;
  timeZone?: string;
}): Date | null {
  if (!Number.isFinite(input.graceMs) || input.graceMs < 0) return null;
  const scheduledAt = parseScheduledDateTime(
    input.scheduledDate,
    input.scheduledTime,
    input.timeZone || getBookingTimeZone(),
  );
  if (!scheduledAt) return null;

  const activityAt = input.acceptedOrLastActivityAt
    ? new Date(input.acceptedOrLastActivityAt)
    : null;
  const activityMs = activityAt && Number.isFinite(activityAt.getTime())
    ? activityAt.getTime()
    : scheduledAt.getTime();
  return new Date(Math.max(scheduledAt.getTime(), activityMs) + input.graceMs);
}

export type BookingSlot = { scheduledDate: string; scheduledTime: string };

export function bookingWindowError(slot: BookingSlot, policy: {
  minBookingNoticeHours: number;
  bookingMaxAdvanceDays: number;
  bookingSameDayEnabled: boolean;
}, now = new Date()): string | null {
  const zone = getBookingTimeZone();
  const start = parseScheduledDateTime(slot.scheduledDate, slot.scheduledTime, zone);
  if (!start) return "Please choose a valid booking date and time.";
  const leadTime = start.getTime() - now.getTime();
  if (leadTime <= 0 || leadTime < policy.minBookingNoticeHours * 3_600_000) {
    return `Choose a future time with at least ${policy.minBookingNoticeHours} hours’ notice.`;
  }
  if (leadTime > policy.bookingMaxAdvanceDays * 86_400_000) {
    return `Book up to ${policy.bookingMaxAdvanceDays} days in advance.`;
  }
  const today = zonedParts(now, zone);
  const bookingDay = zonedParts(start, zone);
  if (!policy.bookingSameDayEnabled && today && bookingDay &&
      today.year === bookingDay.year && today.month === bookingDay.month && today.day === bookingDay.day) {
    return "Same-day bookings are currently unavailable.";
  }
  return null;
}

export function bookingBlocksTime(
  booking: BookingSlot & { status: string },
  requestedAt: number,
  policy: { bookingBeforeBufferMinutes: number; bookingAfterBufferMinutes: number },
  now = Date.now(),
): boolean {
  const start = parseScheduledDateTime(booking.scheduledDate, booking.scheduledTime)?.getTime();
  if (start === undefined) return true;
  if ((booking.status === "started" || booking.status === "in_progress") && requestedAt <= now) return true;
  return requestedAt >= start - policy.bookingBeforeBufferMinutes * 60_000 &&
    requestedAt <= start + policy.bookingAfterBufferMinutes * 60_000;
}

export function bookingMonthBounds(now: Date): { start: Date; end: Date } {
  const zone = getBookingTimeZone();
  const parts = zonedParts(now, zone);
  if (!parts) throw new Error("Unable to resolve the booking month");
  const yearMonth = (year: number, month: number) =>
    `${year}-${String(month).padStart(2, "0")}-01`;
  const start = parseScheduledDateTime(yearMonth(parts.year, parts.month), "00:00", zone);
  const end = parseScheduledDateTime(yearMonth(parts.year + Number(parts.month === 12), parts.month % 12 + 1), "00:00", zone);
  if (!start || !end) throw new Error("Unable to resolve billing month boundaries");
  return { start, end };
}
