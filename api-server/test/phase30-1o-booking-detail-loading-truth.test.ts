import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "../..");

const read = (relative: string) =>
  fs.readFileSync(path.join(root, relative), "utf8").replace(/\r\n?/g, "\n");

test("Phase 30.1O makes booking-detail loading and unavailable states truthful", () => {
  const screen = read("athoo-app/app/(customer)/booking-detail.tsx");

  assert.match(screen, /isLoading: bookingsLoading/);
  assert.match(screen, /const \[bookingLoadAttempted, setBookingLoadAttempted\] = useState\(false\)/);
  assert.match(screen, /const \[bookingRetrying, setBookingRetrying\] = useState\(false\)/);
  assert.match(screen, /const stillLoading = bookingsLoading \|\| !bookingLoadAttempted/);
  assert.match(screen, /Loading booking\.\.\./);
  assert.match(screen, /Booking unavailable/);
  assert.match(screen, /customer-booking-detail-retry/);
  assert.doesNotMatch(screen, /<Text>Loading\.\.\.<\/Text>/);
});

test("Phase 30.1O preserves conservative detail polling and delegates overlap protection to BookingContext", () => {
  const screen = read("athoo-app/app/(customer)/booking-detail.tsx");
  const context = read("athoo-app/context/BookingContext.tsx");

  assert.match(screen, /setInterval\(tick, 30_000\)/);
  assert.match(screen, /AppState\.addEventListener/);
  assert.match(screen, /void refreshBooking\("background"\)/);
  assert.match(screen, /void refreshBooking\("retry"\)/);
  assert.match(context, /if \(pending\?\.userId === currentUser\.id\) return pending\.promise/);
  assert.match(context, /loadInFlightRef\.current = \{ userId: currentUser\.id, promise \}/);
  assert.match(context, /if \(loadInFlightRef\.current\?\.promise === promise\)/);
  assert.match(context, /if \(currentUserIdRef\.current !== currentUser\.id\) return/);
});

test("Phase 30.1O preserves booking actions, realtime location, chat and calls", () => {
  const screen = read("athoo-app/app/(customer)/booking-detail.tsx");

  assert.match(screen, /api\.markBookingPaid/);
  assert.match(screen, /api\.updateCustomerLocation/);
  assert.match(screen, /realtime\.on/);
  assert.match(screen, /booking:location/);
  assert.match(screen, /getOrCreateChat/);
  assert.match(screen, /startOutgoingCall/);
  assert.match(screen, /rateBooking/);
  assert.match(screen, /updateBookingStatus/);
});

test("booking lists separate an initial failure from a genuine empty result and keep pagination retryable", () => {
  const customer = read("athoo-app/app/(customer)/(tabs)/bookings.tsx");
  const provider = read("athoo-app/app/(provider)/(tabs)/jobs.tsx");
  for (const screen of [customer, provider]) {
    assert.match(screen, /bookingLoadFailed && allBookings\.length === 0/);
    assert.match(screen, /onRetry=\{\(\) => void loadBookings\(\)\}/);
    assert.match(screen, /olderBookingsLoadFailed && hasMore/);
    assert.match(screen, /onPress=\{\(\) => void loadMoreBookings\(\)\}/);
  }
});

test("provider job detail distinguishes loading, unavailable and cached data without losing navigation", () => {
  const screen = read("athoo-app/app/(provider)/job-detail.tsx");
  assert.match(screen, /storedBooking\?\.id === bookingId && storedBooking\.providerId === user\?\.id/);
  assert.match(screen, /bookingRequestRef\.current\?\.key === requestKey\) return/);
  assert.match(screen, /bookingRequestRef\.current === request && activeRequestKey\.current === requestKey/);
  assert.match(screen, /\[401, 403, 404\]\.includes\(status\)/);
  assert.match(screen, /setBooking\(null\)/);
  assert.match(screen, /apiErrorToMessage\(error,/);
  assert.match(screen, /<Skeleton height=\{116\}/);
  assert.match(screen, /Job unavailable/);
  assert.match(screen, /provider-job-detail-retry/);
  assert.match(screen, /router\.back\(\)/);
  assert.doesNotMatch(screen, /<Text style=\{styles\.loadingText\}>Loading\.\.\.<\/Text>/);
  for (const action of ["handleAccept", "handleVerifyArriveOtp", "handleVerifyCompleteOtp", "handleCall", "handleChat", "markProviderArrived"]) {
    assert.ok(screen.includes(action), `${action} remains wired`);
  }
});
