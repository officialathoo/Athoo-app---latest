import assert from "node:assert/strict";
import test from "node:test";
import { bookingBlocksTime, bookingWindowError, parseScheduledDateTime } from "../src/domain/booking-schedule.ts";
import { formatBookingElapsed } from "../../athoo-app/services/bookingClock.ts";

const day = "2027-01-04";
const otherDay = "2027-01-05";
const booking = { status: "accepted", scheduledDate: day, scheduledTime: "5:00 PM" };
const buffers = { bookingBeforeBufferMinutes: 60, bookingAfterBufferMinutes: 30 };
const at = (date: string, time: string) => parseScheduledDateTime(date, time)!.getTime();

test("booking buffers are inclusive and apply only around the booked time", () => {
  assert.equal(bookingBlocksTime(booking, at(day, "3:59 PM"), buffers), false);
  assert.equal(bookingBlocksTime(booking, at(day, "4:00 PM"), buffers), true);
  assert.equal(bookingBlocksTime(booking, at(day, "5:30 PM"), buffers), true);
  assert.equal(bookingBlocksTime(booking, at(day, "5:31 PM"), buffers), false);
  assert.equal(bookingBlocksTime(booking, at(otherDay, "5:00 PM"), buffers), false);
  assert.equal(bookingBlocksTime(booking, at(day, "4:05 PM"), {
    bookingBeforeBufferMinutes: 45, bookingAfterBufferMinutes: 60,
  }), false);
  assert.equal(bookingBlocksTime({ ...booking, scheduledTime: "12:15 AM", scheduledDate: otherDay },
    at(day, "11:45 PM"), buffers), true);
});

test("admin notice, advance and same-day rules use the booking time zone", () => {
  const now = new Date(at(day, "3:00 PM"));
  const policy = { minBookingNoticeHours: 1, bookingMaxAdvanceDays: 1, bookingSameDayEnabled: true };
  const sameDay = { scheduledDate: day, scheduledTime: "4:00 PM" };
  assert.equal(bookingWindowError(sameDay, policy, now), null);
  assert.ok(bookingWindowError(sameDay, { ...policy, bookingSameDayEnabled: false }, now));
  assert.ok(bookingWindowError({ ...sameDay, scheduledTime: "3:59 PM" }, policy, now));
  assert.equal(bookingWindowError({ scheduledDate: otherDay, scheduledTime: "3:00 PM" }, policy, now), null);
  assert.ok(bookingWindowError({ scheduledDate: otherDay, scheduledTime: "3:01 PM" }, policy, now));
});

test("provider and customer use the same elapsed display given the same server time", () => {
  const startedAt = "2027-01-04T08:00:00.000Z";
  const serverTime = Date.parse(startedAt) + 61_700;
  assert.equal(formatBookingElapsed(startedAt, serverTime), "00:01:01");
  assert.equal(formatBookingElapsed(startedAt, serverTime - 62_000), "00:00:00");
});
