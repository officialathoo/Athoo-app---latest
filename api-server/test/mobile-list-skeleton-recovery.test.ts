import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
const read = (file: string) => fs.readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");
test("finance and support initial loads use accessible, bounded skeletons without changing mutations", () => {
  const skeleton = read("athoo-app/components/design/ScreenListSkeleton.tsx");
  assert.match(skeleton, /accessibilityRole="progressbar"/);
  assert.match(skeleton, /Math\.min\(count, 4\)/);
  const refunds = read("athoo-app/app/(customer)/refund-requests.tsx");
  assert.match(refunds, /ScreenListSkeleton label=\{tr\("Loading refunds/);
  assert.match(refunds, /eligibleBookingsError \?/);
  assert.match(refunds, /refund-eligible-bookings-retry/);
  assert.match(refunds, /eligibleBookingsInFlight\.current\) return/);
  assert.match(refunds, /api\.getRefundEligibleBookings/);
  assert.match(refunds, /api\.requestRefund/);
  const withdrawals = read("athoo-app/app/(provider)/withdrawal-requests.tsx");
  assert.match(withdrawals, /ScreenListSkeleton label=\{tr\("Loading withdrawals/);
  assert.match(withdrawals, /api\.requestWithdrawal/);
  assert.match(withdrawals, /clientRequestId: requestIdRef\.current/);
});
test("late support replies cannot populate a different selected ticket", () => {
  const tickets = read("athoo-app/components/screens/SupportTicketsScreen.tsx");
  assert.match(tickets, /detailRequestRef\.current = request/);
  assert.match(tickets, /detailRequestRef\.current === request\) setReplies/);
  assert.match(tickets, /detailRequestRef\.current === request\) setDetailLoading/);
  assert.match(tickets, /detailRequestRef\.current = null; setSelected\(null\)/);
  assert.match(tickets, /ScreenListSkeleton label=\{tr\("Loading replies/);
  assert.match(tickets, /loadDetail\(selected\)/);
  assert.match(tickets, /api\.getSupportTicketDetail\(ticket\.id\)/);
});
test("availability cannot save default business hours after a failed read", () => {
  const screen = read("athoo-app/app/(provider)/availability.tsx");
  assert.match(screen, /scheduleLoaded\.current = false/);
  assert.match(screen, /scheduleLoaded\.current = true/);
  assert.match(screen, /if \(!scheduleLoaded\.current \|\| loading \|\| saving \|\| loadError\) return/);
  assert.match(screen, /availability-load-retry/);
  assert.match(screen, /ScreenListSkeleton label="Loading availability schedule"/);
  assert.match(screen, /await api\.updateSchedule\(schedule\)/);
});
test("addresses, verification and broadcast screens distinguish initial loads and errors", () => {
  const addresses = read("athoo-app/app/(customer)/addresses.tsx");
  assert.match(addresses, /loadedRef\.current && addresses\.length === 0 && !adding && !loadError/);
  assert.match(addresses, /ScreenListSkeleton label=\{tr\("Loading saved addresses/);
  const docs = read("athoo-app/app/(provider)/verification-documents.tsx");
  assert.match(docs, /ScreenListSkeleton label="Loading verification documents/);
  const broadcast = read("athoo-app/app/(customer)/broadcast-status.tsx");
  assert.match(broadcast, /if \(!requestId\) \{\s*setLoading\(false\)/);
  assert.match(broadcast, /ScreenListSkeleton label="Loading responses/);
});
