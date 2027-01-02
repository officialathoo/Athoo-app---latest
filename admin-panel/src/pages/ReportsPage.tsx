import { useState } from "react";
import { api, currency, downloadAdminExport } from "@/lib/api";
import { useQuery } from "@tanstack/react-query";
import {
  ComposedChart, Area, BarChart, Bar, PieChart, Pie, Cell,
  XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Legend
} from "recharts";
import { TrendingUp, Download, Calendar, Loader2, BarChart2, Users, Wallet, ArrowDownLeft, ArrowUpRight, RotateCcw, BadgeCheck } from "lucide-react";
import { validateReportRange, splitReportRange, aggregateRows } from "@/lib/reportRange";
import { usePermissions } from "@/hooks/usePermissions";

import { scopedReport, bookingCohort, type ReportData, type ReportScope } from "@/lib/reportAccess";

async function loadReport(from: string, to: string, signal: AbortSignal, scope: ReportScope): Promise<ReportData> {
  const range = splitReportRange(from, to);
  const fetchOne = (dates: { from: string; to: string }) => api<ReportData>("/api/admin/reports", { params: dates, signal }).then(report => scopedReport(report, scope));
  try {
    return await fetchOne({ from, to });
  } catch (error) {
    if (signal.aborted || range.length < 2 || (error as { status?: number }).status !== 400 || !/366 days/i.test(String((error as Error).message))) throw error;
  }
  // Sequential requests bound load on the current free API. All additive
  // totals are exact; top-N service rankings from individual years cannot
  // be merged exactly, so do not display a fabricated overall ranking.
  const parts: ReportData[] = [];
  for (const dates of range) {
    if (signal.aborted) throw signal.reason;
    parts.push(await fetchOne(dates));
  }
  const monthly = (day: string) => day.slice(0, 7);
  return scopedReport({
    bookingsByStatus: aggregateRows(parts.flatMap(p => p.bookingsByStatus), "status", ["count"]),
    bookingsByService: [],
    revenueByDay: aggregateRows(parts.flatMap(p => p.revenueByDay), "day", ["completedBookings", "jobValue", "commission", "providerEarnings"], monthly),
    newUsersByDay: aggregateRows(parts.flatMap(p => p.newUsersByDay), "day", ["customers", "providers"], monthly),
    topProviders: parts.at(-1)?.topProviders ?? [], topServices: [],
    cashMovements: aggregateRows(parts.flatMap(p => p.cashMovements), "entryType", ["amount", "count"]),
    ledgerByDay: aggregateRows(parts.flatMap(p => p.ledgerByDay), "day", ["commissions", "withdrawals", "refunds", "subscriptions", "promoReimbursements"], monthly),
    period: { from: parts[0].period.from, to: parts.at(-1)!.period.to },
    granularity: "month", providerRankingScope: "lifetime", legacyPartialRankings: true, capabilities: { finance: parts.every(p => p.capabilities?.finance), providers: parts.every(p => p.capabilities?.providers) },
  }, scope);
}

const REPORT_VIEWS = [
  { id: "overview", label: "Overview", tables: [] },
  { id: "bookings", label: "Bookings & services", tables: ["Bookings by Status", "Bookings by Service", "Top Services", "Completed Jobs by Period"] },
  { id: "finance", label: "Finance & cash flow", tables: ["Revenue", "Cash Movements", "Ledger by Day"] },
  { id: "growth", label: "Customer & provider growth", tables: ["New Users"] },
  { id: "providers", label: "Provider performance", tables: ["Top Providers"] },
] as const;
type ReportView = typeof REPORT_VIEWS[number]["id"];

const STATUS_COLORS: Record<string, string> = {
  completed: "#22c55e",
  pending: "#f59e0b",
  in_progress: "#3b82f6",
  cancelled: "#ef4444",
  accepted: "#8b5cf6",
};

const CHART_COLORS = ["#3b82f6", "#8b5cf6", "#22c55e", "#f59e0b", "#ef4444", "#06b6d4", "#ec4899", "#14b8a6"];

function toDate(d: Date) { return d.toISOString().split("T")[0]; }
function daysAgo(n: number) { const d = new Date(); d.setDate(d.getDate() - n); return d; }

type ReportTable = { name: string; header: string[]; rows: (string | number)[][] };

function reportTables(report: ReportData, view: ReportView = "overview"): ReportTable[] {
  const canFinance = report.capabilities?.finance === true;
  const canProviders = report.capabilities?.providers === true;
  const tables: ReportTable[] = [
    {
      name: canFinance ? "Revenue" : "Completed Jobs by Period",
      header: [report.granularity === "month" ? "Month" : "Day", "Completed Jobs", ...(canFinance ? ["Job Value", "Commission", "Provider Earnings"] : [])],
      rows: report.revenueByDay.map((r) => [r.day, r.completedBookings, ...(canFinance ? [r.jobValue, r.commission, r.providerEarnings] : [])]),
    },
    {
      name: "New Users",
      header: [report.granularity === "month" ? "Month" : "Day", "Customers", "Providers"],
      rows: report.newUsersByDay.map((r) => [r.day, r.customers, r.providers]),
    },
    {
      name: "Bookings by Status",
      header: ["Status", "Count"],
      rows: report.bookingsByStatus.map((r) => [r.status, r.count]),
    },
    {
      name: "Bookings by Service",
      header: ["Service", "Count", ...(canFinance ? ["Job Value", "Commission"] : [])],
      rows: report.bookingsByService.map((r) => [r.service, r.count, ...(canFinance ? [r.jobValue, r.commission] : [])]),
    },
    {
      name: "Top Providers",
      header: ["Provider", report.providerRankingScope === "period" ? "Period Jobs" : "Lifetime Jobs", "Current Rating", "Rating Count", ...(canFinance ? ["Current Pending Commission", report.providerRankingScope === "period" ? "Period Commission" : "Lifetime Commission"] : [])],
      rows: report.topProviders.map((r) => [
        r.name, r.totalJobs, r.ratingCount > 0 ? (r.rating / 10).toFixed(1) : "", r.ratingCount, ...(canFinance ? [r.pendingCommission, r.totalCommission] : []),
      ]),
    },
    {
      name: "Top Services",
      header: ["Service", "Count"],
      rows: report.topServices.map((r) => [r.service, r.count]),
    },
    {
      name: "Cash Movements",
      header: ["Entry Type", "Amount", "Count"],
      rows: report.cashMovements.map((r) => [r.entryType, r.amount, r.count]),
    },
    {
      name: "Ledger by Day",
      header: [report.granularity === "month" ? "Month" : "Day", "Commissions", "Withdrawals", "Refunds", "Subscriptions", "Promo Reimbursements"],
      rows: report.ledgerByDay.map((r) => [r.day, r.commissions, r.withdrawals, r.refunds, r.subscriptions, r.promoReimbursements ?? 0]),
    },
  ];
  const selected = REPORT_VIEWS.find(item => item.id === view);
  return tables.filter(table => (view === "overview" || (selected?.tables as readonly string[])?.includes(table.name) || (view === "bookings" && table.name === "Completed Jobs by Period")) &&
    (canFinance || !["Revenue", "Cash Movements", "Ledger by Day"].includes(table.name)) &&
    (canProviders || table.name !== "Top Providers") &&
    (!report.legacyPartialRankings || !["Bookings by Service", "Top Services"].includes(table.name)));
}

function xmlText(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function sanitizeSheetName(name: string): string {
  return name.replace(/[\\/?*[\]:]/g, " ").slice(0, 31);
}

function excelSheet(name: string, header: string[], rows: ReportTable["rows"]): string {
  const headerRow = `<Row>${header.map((h) => `<Cell ss:StyleID="Header"><Data ss:Type="String">${xmlText(h)}</Data></Cell>`).join("")}</Row>`;
  const body = rows
    .map((row) =>
      `<Row>${row
        .map((cell) =>
          typeof cell === "number" && Number.isFinite(cell)
            ? `<Cell><Data ss:Type="Number">${cell}</Data></Cell>`
            : `<Cell><Data ss:Type="String">${xmlText(cell)}</Data></Cell>`,
        )
        .join("")}</Row>`,
    )
    .join("");
  return `<Worksheet ss:Name="${xmlText(sanitizeSheetName(name))}"><Table>${headerRow}${body}</Table></Worksheet>`;
}

function buildExcel(report: ReportData, view: ReportView): string {
  const sheets = reportTables(report, view).map((t) => excelSheet(t.name, t.header, t.rows)).join("");
  return `<?xml version="1.0" encoding="UTF-8"?>
<?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"
 xmlns:o="urn:schemas-microsoft-com:office:office"
 xmlns:x="urn:schemas-microsoft-com:office:excel"
 xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"
 xmlns:html="http://www.w3.org/TR/REC-html40">
 <Styles><Style ss:ID="Header"><Font ss:Bold="1"/></Style></Styles>
 ${sheets}
</Workbook>`;
}

function buildReportHtml(report: ReportData, view: ReportView): string {
  const escape = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const totalRevenue = report.revenueByDay.reduce((a, d) => a + (d.jobValue || 0), 0);
  const totalCommission = report.revenueByDay.reduce((a, d) => a + (d.commission || 0), 0);
  const totalBookings = report.revenueByDay.reduce((a, d) => a + (d.completedBookings || 0), 0);
  const totalNewUsers = report.newUsersByDay.reduce((a, d) => a + (d.customers || 0) + (d.providers || 0), 0);
  const renderTable = ({ header, rows }: ReportTable) =>
    `<table><thead><tr>${header.map((h) => `<th>${escape(h)}</th>`).join("")}</tr></thead><tbody>${rows
      .map((row) => `<tr>${row.map((cell) => `<td>${escape(cell)}</td>`).join("")}</tr>`)
      .join("")}</tbody></table>`;
  const sections = reportTables(report, view)
    .map((t) => `<section><h2>${escape(t.name)}</h2>${renderTable(t)}</section>`)
    .join("");
  return `<!doctype html><html><head><meta charset="utf-8"/>
<title>Athoo Analytics Report</title>
<style>
@page { size: A4; margin: 14mm; }
body { font-family: -apple-system, "Segoe UI", Roboto, Arial, sans-serif; color: #0f172a; margin: 0; }
header h1 { font-size: 22px; margin: 0 0 4px; }
.subtitle { color: #64748b; font-size: 13px; margin-bottom: 20px; }
.summary { display: flex; gap: 12px; margin-bottom: 24px; flex-wrap: wrap; }
.kpi { border: 1px solid #e2e8f0; border-radius: 10px; padding: 12px 16px; min-width: 170px; }
.kpi .v { font-size: 20px; font-weight: 700; }
.kpi .l { font-size: 11px; color: #64748b; margin-top: 2px; }
section { margin-bottom: 22px; page-break-inside: auto; }
h2 { font-size: 14px; text-transform: uppercase; letter-spacing: .4px; color: #334155; margin: 0 0 8px; }
table { width: 100%; border-collapse: collapse; font-size: 12px; }
th { background: #f1f5f9; text-align: left; color: #475569; }
th, td { border: 1px solid #e2e8f0; padding: 6px 9px; }
tr { page-break-inside: avoid; }
@media print { .no-print { display: none; } }
</style></head><body>
<header>
  <h1>Athoo Analytics &amp; Reports</h1>
  <div class="subtitle">Period: ${escape(report.period.from)} &rarr; ${escape(report.period.to)} &middot; Generated ${new Date().toLocaleString()}</div>
</header>
<div class="summary">
  ${report.capabilities?.finance ? `<div class="kpi"><div class="v">${currency(totalRevenue)}</div><div class="l">Completed Job Value</div></div><div class="kpi"><div class="v">${currency(totalCommission)}</div><div class="l">Platform Commission</div></div>` : ""}
  <div class="kpi"><div class="v">${totalBookings.toLocaleString()}</div><div class="l">Completed Jobs</div></div>
  <div class="kpi"><div class="v">${totalNewUsers.toLocaleString()}</div><div class="l">New Users</div></div>
</div>
${sections}
</body></html>`;
}

function downloadBlob(content: string, mime: string, filename: string) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.setAttribute("download", filename);
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

export function ReportsPage() {
  const { hasPermission } = usePermissions();
  const canExport = hasPermission("export.read");
  const scope = { finance: hasPermission("finance.read"), providers: hasPermission("users.read") };
  const [from, setFrom] = useState(() => toDate(daysAgo(30)));
  const [to, setTo] = useState(() => toDate(new Date()));
  const [draftFrom, setDraftFrom] = useState(from);
  const [draftTo, setDraftTo] = useState(to);
  const [selectedView, setView] = useState<ReportView>("overview");
  const [exportOpen, setExportOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  const rangeError = validateReportRange(draftFrom, draftTo);
  const exportPermissions: Record<string, string> = { bookings: "bookings.read", users: "users.read", finance: "finance.read", providers: "users.read", support: "support.read" };
  const isLongRange = splitReportRange(from, to).length > 1;
  function preset(days: number) {
    const end = toDate(new Date()), start = toDate(daysAgo(days - 1));
    setDraftFrom(start); setDraftTo(end); setFrom(start); setTo(end);
  }

  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ["admin-reports", from, to, scope.finance, scope.providers],
    queryFn: ({ signal }) => loadReport(from, to, signal, scope),
    staleTime: 60000,
  });

  const report = data as ReportData | undefined;
  const canFinance = scope.finance && report?.capabilities?.finance !== false;
  const canProviders = scope.providers && report?.capabilities?.providers !== false;
  const view = (selectedView === "finance" && !canFinance) || (selectedView === "providers" && !canProviders) ? "overview" : selectedView;
  const cohort = bookingCohort(report?.bookingsByStatus || []);

  const totalRevenue = report?.revenueByDay.reduce((a, d) => a + (d.jobValue || 0), 0) || 0;
  const totalCommission = report?.revenueByDay.reduce((a, d) => a + (d.commission || 0), 0) || 0;
  const totalBookings = report?.revenueByDay.reduce((a, d) => a + (d.completedBookings || 0), 0) || 0;
  const totalNewUsers = report?.newUsersByDay.reduce((a, d) => a + (d.customers || 0) + (d.providers || 0), 0) || 0;

  async function handleExport(type: string) {
    if (!canExport || !hasPermission(exportPermissions[type]) || exporting || isLongRange) return;
    setExporting(true);
    try {
      const blob = await downloadAdminExport(type, from, to);
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = blobUrl; a.download = `athoo-${type}-${from}-${to}.csv`; a.click();
      window.setTimeout(() => URL.revokeObjectURL(blobUrl), 30_000);
    } catch (error) { window.alert((error as Error).message || "Export failed"); }
    finally { setExporting(false); }
  }

  function handleExportExcel() {
    if (!canExport || !report) { window.alert("Report data is not ready yet. Please wait for it to load."); return; }
    downloadBlob(buildExcel(report, view), "application/vnd.ms-excel", `athoo-${view}-${from}-${to}.xls`);
  }

  function handleExportPdf() {
    if (!canExport || !report) { window.alert("Report data is not ready yet. Please wait for it to load."); return; }
    const win = window.open("", "_blank", "width=900,height=700");
    if (!win) { window.alert("Pop-up blocked. Please allow pop-ups to export the PDF."); return; }
    win.document.open();
    win.document.write(buildReportHtml(report, view));
    win.document.close();
    win.focus();
    setTimeout(() => win.print(), 350);
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h2 className="text-lg font-semibold text-slate-900">Analytics & Reports</h2>
          <p className="text-sm text-slate-500 mt-0.5">Platform-wide performance metrics and trends</p>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <div className="flex items-center gap-2 bg-white border border-slate-200 rounded-xl px-3 py-2 text-sm shadow-sm">
            <Calendar size={15} className="text-slate-400" />
            <input type="date" aria-label="Report start date" value={draftFrom} onChange={e => setDraftFrom(e.target.value)} className="outline-none text-slate-700 text-sm" />
            <span className="text-slate-400">→</span>
            <input type="date" aria-label="Report end date" value={draftTo} onChange={e => setDraftTo(e.target.value)} className="outline-none text-slate-700 text-sm" />
          </div>
          <button type="button" disabled={Boolean(rangeError)} onClick={() => { setFrom(draftFrom); setTo(draftTo); }} className="rounded-lg bg-blue-700 px-3 py-2 text-sm font-medium text-white disabled:opacity-50">Apply dates</button>
          {canExport && <div className="relative">
            <button type="button" onClick={() => setExportOpen(value => !value)} aria-expanded={exportOpen} className="flex items-center gap-2 px-3 py-2 bg-slate-800 text-white text-sm rounded-xl hover:bg-slate-700 transition-colors shadow-sm">
              <Download size={15} /> Export
            </button>
            {exportOpen && <div className="absolute right-0 top-full mt-1 bg-white border border-slate-200 rounded-xl shadow-lg z-10 py-1 w-56 max-h-96 overflow-y-auto">
              <div className="px-4 pt-1.5 pb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400">CSV</div>
              {isLongRange && <p className="px-4 py-2 text-xs text-slate-500">Raw CSV is limited to one year; choose Excel/PDF for multi-year aggregates.</p>}
              {Object.keys(exportPermissions).filter(t => hasPermission(exportPermissions[t])).map(t => (
                <button key={t} disabled={isLongRange || exporting} onClick={() => void handleExport(t)} className="block w-full text-left px-4 py-2 text-sm text-slate-700 hover:bg-slate-50 capitalize">
                  Export {t}
                </button>
              ))}
              <div className="border-t border-slate-100 my-1" />
              <div className="px-4 pt-1.5 pb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400">Document</div>
              <button onClick={handleExportExcel} className="block w-full text-left px-4 py-2 text-sm text-slate-700 hover:bg-slate-50">
                Export Excel (.xls)
              </button>
              <button onClick={handleExportPdf} className="block w-full text-left px-4 py-2 text-sm text-slate-700 hover:bg-slate-50">
                Export PDF
              </button>
            </div>}
          </div>}
        </div>
      </div>
      {rangeError && <p role="alert" className="text-sm text-red-700">{rangeError}</p>}
      <div className="flex flex-wrap items-center gap-2">
        {[{label:"30 days",days:30},{label:"90 days",days:90},{label:"1 year",days:365},{label:"2 years",days:730},{label:"5 years",days:1825}].map(item => <button key={item.days} type="button" onClick={() => preset(item.days)} className="rounded-lg border bg-white px-3 py-1.5 text-sm hover:bg-blue-50">{item.label}</button>)}
        <span className="ml-auto text-xs text-slate-500">UTC · {from} to {to}</span>
      </div>
      <div role="tablist" aria-label="Report categories" className="flex flex-wrap gap-1.5 rounded-xl border border-slate-200 bg-white p-1.5">
        {REPORT_VIEWS.filter(item => (item.id !== "finance" || canFinance) && (item.id !== "providers" || canProviders)).map(item => <button type="button" key={item.id} role="tab" aria-selected={view === item.id} onClick={() => setView(item.id)} className={`rounded-lg px-3 py-2 text-sm font-medium ${view === item.id ? "bg-blue-700 text-white" : "text-slate-600 hover:bg-slate-50"}`}>{item.label}</button>)}
      </div>
      {report?.legacyPartialRankings && <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">Multi-year totals and monthly trends are complete. Exact service rankings across years require the updated reporting API; they are omitted rather than estimated. Provider ranking is lifetime.</div>}
      {isLoading ? (
        <div className="flex items-center justify-center h-64 text-slate-400">
          <Loader2 size={24} className="animate-spin mr-2" /> Generating report...
        </div>
      ) : error ? (
        <div className="bg-red-50 border border-red-200 rounded-xl p-6 text-red-700 text-sm">
          {(error as Error).message} <button type="button" className="ml-2 underline" onClick={() => void refetch()}>Retry</button>
        </div>
      ) : report && view !== "overview" ? (
        <div className="space-y-4" role="tabpanel">
          {view === "providers" && <p className="text-sm text-slate-500">{report.providerRankingScope === "period" ? "Completed jobs within selected dates; rating and pending commission are current." : "Lifetime performance; not filtered by the selected dates."}</p>}
          {reportTables(report, view).map(table => <section key={table.name} className="overflow-hidden rounded-xl border border-slate-200 bg-white">
            <h3 className="border-b p-4 text-sm font-semibold text-slate-900">{table.name}</h3>
            <div className="overflow-x-auto"><table className="w-full text-sm"><thead className="bg-slate-50"><tr>{table.header.map(header => <th key={header} className="px-4 py-3 text-left text-xs font-medium text-slate-600 whitespace-nowrap">{header}</th>)}</tr></thead>
              <tbody className="divide-y">{table.rows.length ? table.rows.map((row, index) => <tr key={index}>{row.map((cell, col) => <td key={col} className="px-4 py-3 text-slate-700 break-words">{typeof cell === "number" ? cell.toLocaleString() : cell}</td>)}</tr>) : <tr><td colSpan={table.header.length} className="p-6 text-center text-slate-500">No records in this period.</td></tr>}</tbody></table></div>
          </section>)}
        </div>
      ) : (
        <>
          {/* Summary Cards */}
          <div className="grid grid-cols-2 xl:grid-cols-4 gap-4">
            {[
              { label: "Completed Job Value", value: currency(totalRevenue), sub: "completed services only", icon: Wallet, color: "text-green-600", bg: "bg-green-50" },
              { label: "Platform Commission", value: currency(totalCommission), sub: `${totalRevenue > 0 ? ((totalCommission / totalRevenue) * 100).toFixed(1) : 0}% of revenue`, icon: TrendingUp, color: "text-blue-600", bg: "bg-blue-50" },
              { label: "Completed Jobs", value: totalBookings.toLocaleString(), sub: "completed in selected period", icon: BarChart2, color: "text-purple-600", bg: "bg-purple-50" },
              { label: "New Users", value: totalNewUsers.toLocaleString(), sub: "customers + providers", icon: Users, color: "text-orange-600", bg: "bg-orange-50" },
            ].filter(c => canFinance || !["Completed Job Value", "Platform Commission"].includes(c.label)).map(c => (
              <div key={c.label} className="bg-white rounded-2xl border border-slate-200 p-5 shadow-sm">
                <div className={`w-10 h-10 ${c.bg} rounded-xl flex items-center justify-center mb-3`}>
                  <c.icon size={20} className={c.color} />
                </div>
                <p className="text-2xl font-bold text-slate-900">{c.value}</p>
                <p className="text-sm font-medium text-slate-700 mt-1">{c.label}</p>
                <p className="text-xs text-slate-400 mt-0.5">{c.sub}</p>
              </div>
            ))}
          </div>

          {canFinance && <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
            {[
              { type: "commission_received", label: "Commission Received", icon: ArrowDownLeft, tone: "text-indigo-600 bg-indigo-50" },
              { type: "provider_withdrawal", label: "Withdrawals Paid", icon: ArrowUpRight, tone: "text-violet-600 bg-violet-50" },
              { type: "customer_refund", label: "Refunds Paid", icon: RotateCcw, tone: "text-rose-600 bg-rose-50" },
              { type: "subscription_received", label: "Subscription Revenue", icon: BadgeCheck, tone: "text-cyan-600 bg-cyan-50" },
            ].map((item) => {
              const row = report?.cashMovements.find((entry) => entry.entryType === item.type);
              return <div key={item.type} className="bg-white rounded-2xl border border-slate-200 p-5 shadow-sm flex items-center gap-3">
                <div className={`w-10 h-10 rounded-xl flex items-center justify-center ${item.tone}`}><item.icon size={19}/></div>
                <div><p className="text-xl font-bold text-slate-900">{currency(row?.amount || 0)}</p><p className="text-xs text-slate-500">{item.label} · {row?.count || 0} entries</p></div>
              </div>;
            })}
          </div>}

          {/* Booking cohort snapshot: current outcomes of bookings created in the period. */}
          <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
            <h3 className="text-sm font-semibold text-slate-900">Booking cohort outcomes</h3>
            <p className="mt-1 text-xs text-slate-500">Current status of bookings created during the selected dates (not a completion-date conversion rate).</p>
            <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
              {[["Bookings created", cohort.total.toLocaleString()], ["Completed", cohort.completedPercent === null ? "—" : `${cohort.completed.toLocaleString()} · ${cohort.completedPercent.toFixed(1)}%`], ["Cancelled", cohort.cancelledPercent === null ? "—" : `${cohort.cancelled.toLocaleString()} · ${cohort.cancelledPercent.toFixed(1)}%`]].map(([label, value]) => <div key={label} className="rounded-xl bg-slate-50 p-3"><p className="text-xs text-slate-500">{label}</p><p className="mt-1 font-semibold text-slate-900">{value}</p></div>)}
            </div>
          </section>

          {/* Revenue & Bookings Chart */}
          <div className="bg-white rounded-2xl border border-slate-200 p-6 shadow-sm">
            <h3 className="text-sm font-semibold text-slate-900 mb-5">{canFinance ? "Revenue & Bookings Over Time" : "Completed Jobs Over Time"}</h3>
            <ResponsiveContainer width="100%" height={260}>
              <ComposedChart data={report?.revenueByDay || []} margin={{ top: 5, right: 20, left: 10, bottom: 5 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
                <XAxis dataKey="day" tick={{ fontSize: 11, fill: "#94a3b8" }} tickFormatter={v => report?.granularity === "month" ? v : v.slice(5)} />
                {canFinance && <YAxis yAxisId="left" tick={{ fontSize: 11, fill: "#94a3b8" }} tickFormatter={v => `Rs.${(v/1000).toFixed(0)}k`} />}
                <YAxis yAxisId="right" orientation="right" tick={{ fontSize: 11, fill: "#94a3b8" }} />
                <Tooltip formatter={(v, name) => [name === "jobValue" || name === "commission" ? currency(Number(v)) : v, name]} />
                <Legend />
                {canFinance && <Area yAxisId="left" type="monotone" dataKey="jobValue" name="Completed Job Value" stroke="#3b82f6" fill="#dbeafe" strokeWidth={2} />}
                {canFinance && <Area yAxisId="left" type="monotone" dataKey="commission" name="Commission" stroke="#22c55e" fill="#dcfce7" strokeWidth={2} />}
                <Bar yAxisId="right" dataKey="completedBookings" name="Completed Jobs" fill="#8b5cf6" opacity={0.7} />
              </ComposedChart>
            </ResponsiveContainer>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {/* Booking Status Distribution */}
            <div className="bg-white rounded-2xl border border-slate-200 p-6 shadow-sm">
              <h3 className="text-sm font-semibold text-slate-900 mb-5">Booking Status Distribution</h3>
              <div className="flex items-center gap-4">
                <ResponsiveContainer width="50%" height={180}>
                  <PieChart>
                    <Pie data={report?.bookingsByStatus || []} dataKey="count" nameKey="status" cx="50%" cy="50%" outerRadius={75} innerRadius={40}>
                      {(report?.bookingsByStatus || []).map((entry, i) => (
                        <Cell key={entry.status} fill={STATUS_COLORS[entry.status] || CHART_COLORS[i % CHART_COLORS.length]} />
                      ))}
                    </Pie>
                    <Tooltip />
                  </PieChart>
                </ResponsiveContainer>
                <div className="flex-1 space-y-2">
                  {(report?.bookingsByStatus || []).map((s, i) => (
                    <div key={s.status} className="flex items-center justify-between text-sm">
                      <div className="flex items-center gap-2">
                        <div className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: STATUS_COLORS[s.status] || CHART_COLORS[i % CHART_COLORS.length] }} />
                        <span className="capitalize text-slate-700">{s.status.replace("_", " ")}</span>
                      </div>
                      <span className="font-semibold text-slate-900">{s.count}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            {/* New Users Chart */}
            <div className="bg-white rounded-2xl border border-slate-200 p-6 shadow-sm">
              <h3 className="text-sm font-semibold text-slate-900 mb-5">New Registrations</h3>
              <ResponsiveContainer width="100%" height={180}>
                <BarChart data={report?.newUsersByDay || []} margin={{ top: 5, right: 10, left: -10, bottom: 5 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#f1f5f9" />
                  <XAxis dataKey="day" tick={{ fontSize: 10, fill: "#94a3b8" }} tickFormatter={v => report?.granularity === "month" ? v : v.slice(5)} />
                  <YAxis tick={{ fontSize: 10, fill: "#94a3b8" }} />
                  <Tooltip />
                  <Legend />
                  <Bar dataKey="customers" name="Customers" fill="#3b82f6" radius={[4, 4, 0, 0]} />
                  <Bar dataKey="providers" name="Providers" fill="#f59e0b" radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {/* Top Providers */}
            {canProviders && <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
              <div className="p-5 border-b border-slate-100">
                <h3 className="text-sm font-semibold text-slate-900">Top Providers by Jobs</h3><p className="text-xs text-slate-500 mt-1">{report?.providerRankingScope === "period" ? "Selected period" : "Lifetime performance"}</p>
              </div>
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-slate-100 bg-slate-50">
                    <th className="text-left px-5 py-2.5 text-xs font-semibold text-slate-500">Provider</th>
                    <th className="text-right px-5 py-2.5 text-xs font-semibold text-slate-500">Jobs</th>
                    <th className="text-right px-5 py-2.5 text-xs font-semibold text-slate-500">Rating</th>
                    {canFinance && <th className="text-right px-5 py-2.5 text-xs font-semibold text-slate-500">Commission</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {(report?.topProviders || []).map((p, i) => (
                    <tr key={p.id} className="hover:bg-slate-50">
                      <td className="px-5 py-3 font-medium text-slate-900">
                        <div className="flex items-center gap-2">
                          <span className="text-xs text-slate-400 w-5">#{i + 1}</span>
                          {p.name}
                        </div>
                      </td>
                      <td className="px-5 py-3 text-right text-slate-700">{p.totalJobs}</td>
                      <td className="px-5 py-3 text-right text-slate-700">
                        {p.ratingCount > 0 ? (p.rating / 10).toFixed(1) : "—"}
                      </td>
                      {canFinance && <td className="px-5 py-3 text-right text-slate-700">{currency(p.totalCommission)}</td>}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>}

            {/* Top Services */}
            <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
              <div className="p-5 border-b border-slate-100">
                <h3 className="text-sm font-semibold text-slate-900">Top Services</h3>
              </div>
              <div className="p-5 space-y-3">
                {!report?.bookingsByService.length && <p className="text-sm text-slate-500">{report?.legacyPartialRankings ? "Multi-year ranking is unavailable on the current API." : "No completed services in this period."}</p>}
                {(report?.bookingsByService || []).slice(0, 8).map((s, i) => {
                  const max = report?.bookingsByService[0]?.count || 1;
                  return (
                    <div key={s.service} className="flex items-center gap-3">
                      <span className="text-xs text-slate-400 w-5">#{i + 1}</span>
                      <span className="text-sm text-slate-700 w-28 capitalize shrink-0">{s.service.replace(/_/g, " ")}</span>
                      <div className="flex-1 bg-slate-100 rounded-full h-2">
                        <div
                          className="h-2 rounded-full bg-blue-500"
                          style={{ width: `${(s.count / max) * 100}%` }}
                        />
                      </div>
                      <span className="text-xs font-medium text-slate-700 w-8 text-right">{s.count}</span>
                      {canFinance && <span className="text-xs text-slate-400 w-24 text-right">{currency(s.jobValue)}</span>}
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

