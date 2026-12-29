export interface ReportData {
  bookingsByStatus: { status: string; count: number }[];
  bookingsByService: { service: string; count: number; jobValue: number; commission: number }[];
  revenueByDay: { day: string; completedBookings: number; jobValue: number; commission: number; providerEarnings: number }[];
  newUsersByDay: { day: string; customers: number; providers: number }[];
  topProviders: { id: string; name: string; totalJobs: number; rating: number; ratingCount: number; pendingCommission: number; totalCommission: number }[];
  topServices: { service: string; count: number }[];
  cashMovements: { entryType: string; amount: number; count: number }[];
  ledgerByDay: { day: string; commissions: number; withdrawals: number; refunds: number; subscriptions: number; promoReimbursements?: number }[];
  capabilities?: { finance: boolean; providers: boolean };
  granularity?: "day" | "month";
  providerRankingScope?: "period" | "lifetime";
  legacyPartialRankings?: boolean;
  period: { from: string; to: string };
}

export type ReportScope = { finance: boolean; providers: boolean };

// Also protects the legacy API fallback UI/cache while the backend rollout is
// pending. The server independently enforces the same restrictions.
export function scopedReport(report: ReportData, access: ReportScope): ReportData {
  const finance = access.finance && report.capabilities?.finance !== false;
  const providers = access.providers && report.capabilities?.providers !== false;
  return {
    bookingsByStatus: report.bookingsByStatus,
    newUsersByDay: report.newUsersByDay,
    topServices: report.topServices,
    period: report.period,
    granularity: report.granularity,
    providerRankingScope: report.providerRankingScope,
    legacyPartialRankings: report.legacyPartialRankings,
    capabilities: { finance, providers },
    revenueByDay: report.revenueByDay.map(row => finance ? row : {
      day: row.day, completedBookings: row.completedBookings, jobValue: 0, commission: 0, providerEarnings: 0,
    }),
    bookingsByService: report.bookingsByService.map(row => finance ? row : {
      service: row.service, count: row.count, jobValue: 0, commission: 0,
    }),
    topProviders: providers ? report.topProviders.map(row => finance ? row : {
      id: row.id, name: row.name, totalJobs: row.totalJobs, rating: row.rating, ratingCount: row.ratingCount,
      pendingCommission: 0, totalCommission: 0,
    }) : [],
    cashMovements: finance ? report.cashMovements : [],
    ledgerByDay: finance ? report.ledgerByDay : [],
  };
}

// Cohort is bookings created during the selected period, grouped by their
// current status. It is deliberately distinct from jobs completed in period.
export function bookingCohort(rows: readonly { status: string; count: number }[]) {
  const total = rows.reduce((sum, row) => sum + row.count, 0);
  const completed = rows.filter(row => row.status === "completed").reduce((sum, row) => sum + row.count, 0);
  const cancelled = rows.filter(row => row.status === "cancelled").reduce((sum, row) => sum + row.count, 0);
  return { total, completed, cancelled, completedPercent: total ? completed / total * 100 : null, cancelledPercent: total ? cancelled / total * 100 : null };
}
