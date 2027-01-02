import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { scopedReport, bookingCohort, type ReportData } from "../../admin-panel/src/lib/reportAccess.ts";
import { hasAdminPermission, ADMIN_ROLES } from "../src/lib/adminPermissions.ts";
import { hasAdminUiPermission } from "../../admin-panel/src/lib/permissions.ts";

const report: ReportData = {
  bookingsByStatus: [{status:"completed",count:3},{status:"cancelled",count:2},{status:"pending",count:5}],
  bookingsByService: [{service:"Fixture",count:3,jobValue:99999,commission:9876}],
  revenueByDay: [{day:"2026-01-01",completedBookings:4,jobValue:99999,commission:9876,providerEarnings:90123}],
  newUsersByDay: [{day:"2026-01-01",customers:3,providers:1}],
  topProviders: [{id:"private-provider",name:"Private Name",totalJobs:3,rating:48,ratingCount:2,pendingCommission:9876,totalCommission:9876}],
  topServices: [{service:"Fixture",count:3}],
  cashMovements: [{entryType:"commission_received",amount:9876,count:1}],
  ledgerByDay: [{day:"2026-01-01",commissions:9876,withdrawals:2345,refunds:0,subscriptions:0}],
  period: {from:"2026-01-01",to:"2026-01-01"},
};

test("report scope keeps aggregates, removes financial fields and named providers for restricted roles", () => {
  for (const role of ADMIN_ROLES) for (const grants of [[],["finance.read"],["users.read"],["finance.read","users.read"]]) {
    const admin = {id:"fixture",name:"Fixture",phone:"",role:"admin",adminRole:role,adminPermissions:grants};
    const finance = hasAdminPermission(admin,"finance.read");
    const providers = hasAdminPermission(admin,"users.read");
    assert.equal(finance,hasAdminUiPermission(admin,"finance.read"));
    assert.equal(providers,hasAdminUiPermission(admin,"users.read"));
    const projected = scopedReport(report,{finance,providers});
    assert.equal(projected.revenueByDay[0].completedBookings,4);
    assert.deepEqual(projected.bookingsByStatus,report.bookingsByStatus);
    assert.equal(projected.topProviders.length,providers?1:0);
    assert.equal(projected.cashMovements.length,finance?1:0);
    if (!finance) assert.doesNotMatch(JSON.stringify(projected),/99999|9876|90123|2345/);
    if (!providers) assert.doesNotMatch(JSON.stringify(projected),/Private Name|private-provider/);
  }
  const denied = scopedReport({...report,capabilities:{finance:false,providers:false}},{finance:true,providers:true});
  assert.equal(denied.cashMovements.length,0);
  assert.equal(denied.topProviders.length,0);
  assert.equal(report.revenueByDay[0].jobValue,99999,"projection does not mutate cached source");
});

test("booking cohort and completion-date totals have separate denominators", () => {
  assert.deepEqual(bookingCohort(report.bookingsByStatus),{total:10,completed:3,cancelled:2,completedPercent:30,cancelledPercent:20});
  assert.deepEqual(bookingCohort([]),{total:0,completed:0,cancelled:0,completedPercent:null,cancelledPercent:null});
});

test("admin report and dashboard routes gate queries and exact fields on the server", () => {
  const src=readFileSync(new URL("../src/routes/admin.ts",import.meta.url),"utf8");
  const report=src.slice(src.indexOf('router.get("/reports"'),src.indexOf('// ─── CSV Export'));
  assert.match(report,/hasAdminPermission\(req.user!, "finance.read"\)/);
  assert.match(report,/canProviders \? tx.select/);
  assert.match(report,/canFinance \? tx.select\(\{ entryType/);
  assert.match(report,/CASE WHEN \$\{canFinance\} THEN coalesce\(sum/);
  const dashboard=src.slice(src.indexOf('router.get("/dashboard"'),src.indexOf('function adminWorkText'));
  assert.match(dashboard,/canBookings \? db.execute/);
  assert.match(dashboard,/can\("settings.read"\) \? getPlatformSettings/);
  assert.match(dashboard,/totalRevenue: scopedNumber\(can\("finance.read"\)/);
});
