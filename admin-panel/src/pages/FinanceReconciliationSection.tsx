import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";

type SourceCheck = { kind: string; examined: number; missing: number; unexpected: number; mismatched: number };
type LedgerCheck = { kind: string; examined: number; orphaned: number; unexpected: number; mismatched: number; standalone: number; missingAudit: number };
type Projection = { kind: "recorded_cash_projection"; currency: "PKR"; unit: "rupee"; entries: number; excludedEntries: number; debitTotal: string; creditTotal: string; accounts: { account: string; debit: string; credit: string }[] };
type Report = { window: { from: string; until: string }; rows: SourceCheck[]; ledgerRows?: LedgerCheck[]; cashProjection?: Projection };

const labels: Record<string, string> = {
  commission_payment: "Commission proof", withdrawal_request: "Withdrawal", refund_request: "Refund",
  user_subscription: "Subscription", booking_promo_reimbursement: "Promo reimbursement",
  manual_commission_payment: "Manual commission", unknown_reference: "Unknown reference",
  recorded_cash: "Recorded cash", commission_clearing: "Commission clearing", subscription_clearing: "Subscription clearing",
  provider_withdrawal_clearing: "Provider withdrawal clearing", customer_refund_clearing: "Customer refund clearing",
  promo_reimbursement_clearing: "Promo reimbursement clearing",
};
function title(key: string) { return labels[key] || "Other"; }
function money(value: string) {
  return /^\d+$/.test(value) ? "Rs. " + BigInt(value).toLocaleString("en-PK") : "—";
}
function isoDay(date: Date) { return date.toISOString().slice(0, 10); }

export function FinanceReconciliationSection() {
  const [from, setFrom] = useState(() => isoDay(new Date(Date.now() - 6 * 86_400_000)));
  const [to, setTo] = useState(() => isoDay(new Date()));
  const [report, setReport] = useState<Report | null>(null);
  const [period, setPeriod] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => { request.current?.abort(); request.current = null; }, []);

  function changeDate(set: (value: string) => void, value: string) {
    request.current?.abort();
    request.current = null;
    set(value);
    setLoading(false); setReport(null); setError("");
  }
  async function run() {
    if (request.current) return;
    const days = (Date.parse(to) - Date.parse(from)) / 86_400_000;
    if (!from || !to || !Number.isFinite(days) || days < 0 || days > 30) {
      setError("Choose a date range of up to 31 days.");
      return;
    }
    const controller = new AbortController();
    request.current = controller;
    setLoading(true); setError(""); setReport(null);
    try {
      const result = await api<Report>("/api/admin/payments/reconciliation", { params: { from, to }, signal: controller.signal });
      if (request.current !== controller) return;
      setReport(result); setPeriod(from + " to " + to);
    } catch (e) {
      if (request.current === controller) setError((e as Error).message || "Reconciliation unavailable.");
    } finally {
      if (request.current === controller) { request.current = null; setLoading(false); }
    }
  }
  const issues = report ? report.rows.reduce((n,r)=>n+r.missing+r.unexpected+r.mismatched,0) +
    (report.ledgerRows || []).reduce((n,r)=>n+r.orphaned+r.unexpected+r.mismatched+r.missingAudit,0) : 0;
  return (
    <section aria-labelledby="finance-reconciliation-heading" className="rounded-xl border border-slate-200 bg-white p-5 space-y-4">
      <div>
        <h2 id="finance-reconciliation-heading" className="font-semibold text-slate-900">Financial reconciliation</h2>
        <p className="text-sm text-slate-500">Compare recorded transactions with the cash ledger. Read-only check, up to 31 UTC days.</p>
      </div>
      <form onSubmit={e=>{e.preventDefault();void run();}} className="flex flex-wrap gap-3 items-end">
        <label className="grid gap-1 text-sm font-medium">From date
          <input type="date" required value={from} onChange={e=>changeDate(setFrom,e.target.value)} className="border border-slate-200 rounded-lg px-3 py-2" />
        </label>
        <label className="grid gap-1 text-sm font-medium">To date
          <input type="date" required value={to} onChange={e=>changeDate(setTo,e.target.value)} className="border border-slate-200 rounded-lg px-3 py-2" />
        </label>
        <button disabled={loading} className="rounded-lg bg-blue-600 text-white px-4 py-2 text-sm font-semibold disabled:opacity-50">{loading ? "Checking…" : "Run reconciliation"}</button>
      </form>
      {loading && <div role="status" aria-label="Checking reconciliation" className="space-y-2 animate-pulse"><div className="h-5 rounded bg-slate-100 w-1/3"/><div className="h-12 rounded bg-slate-100"/><div className="h-12 rounded bg-slate-100"/></div>}
      {error && <div role="alert" className="rounded-lg bg-red-50 text-red-700 p-3 text-sm">{error} <button type="button" onClick={()=>void run()} className="font-semibold underline">Retry</button></div>}
      {report && <div className="space-y-4">
        <p className="text-sm text-slate-600">{period} (UTC)</p>
        {issues > 0 ? <p role="status" className="rounded-lg bg-amber-50 border border-amber-200 text-amber-900 p-3 text-sm font-medium">Review required: discrepancies or missing audit evidence found. A record may appear in both checks.</p>
          : <p role="status" className="rounded-lg bg-emerald-50 text-emerald-800 p-3 text-sm font-medium">No discrepancies detected within the available checks.</p>}
        <h3 className="font-medium text-sm text-slate-900">Source-created-date check</h3>
        <div className="overflow-x-auto"><table className="w-full text-left text-sm whitespace-nowrap">
          <thead className="text-slate-500 border-b"><tr>{["Type","Examined","Missing","Unexpected","Mismatched"].map(h=><th className="p-2" key={h}>{h}</th>)}</tr></thead>
          <tbody>{report.rows.map(r=><tr key={r.kind} className="border-b border-slate-100"><td className="p-2">{title(r.kind)}</td>{[r.examined,r.missing,r.unexpected,r.mismatched].map((n,i)=><td key={i} className={"p-2 tabular-nums "+(i>0&&n>0?"text-amber-700 font-semibold":"")}>{n}</td>)}</tr>)}</tbody>
        </table>{report.rows.length===0&&<p className="p-3 text-sm text-slate-500">No source transactions in this date range.</p>}</div>
        {report.ledgerRows ? <>
          <h3 className="font-medium text-sm text-slate-900">Ledger-occurrence-date check</h3>
          <div className="overflow-x-auto"><table className="w-full text-left text-sm whitespace-nowrap">
            <thead className="text-slate-500 border-b"><tr>{["Type","Examined","Orphaned","Unexpected","Mismatched","Manual","Missing audit"].map(h=><th className="p-2" key={h}>{h}</th>)}</tr></thead>
            <tbody>{report.ledgerRows.map(r=><tr key={r.kind} className="border-b border-slate-100"><td className="p-2">{title(r.kind)}</td>{[r.examined,r.orphaned,r.unexpected,r.mismatched,r.standalone,r.missingAudit].map((n,i)=><td key={i} className={"p-2 tabular-nums "+(i>0&&i!==4&&n>0?"text-amber-700 font-semibold":"")}>{n}</td>)}</tr>)}</tbody>
          </table>{report.ledgerRows.length===0&&<p className="p-3 text-sm text-slate-500">No ledger entries in this date range.</p>}</div>
          <p className="text-xs text-slate-500">Manual commission records have no independent source transaction. Audit presence does not verify the bank transfer.</p>
        </> : <p className="text-sm text-amber-700">Ledger-side checks are unavailable on this backend version.</p>}
        {report.cashProjection && <div className="bg-slate-50 rounded-lg p-3 space-y-2">
          <h3 className="text-sm font-semibold">Recorded cash-flow projection</h3>
          <p className="text-xs text-slate-600">Paired debit and credit totals from recorded movements only. Not a bank balance or immutable general ledger.</p>
          <div className="overflow-x-auto"><table className="w-full text-left text-sm whitespace-nowrap"><thead><tr className="text-slate-500"><th className="p-2">Clearing account</th><th className="p-2">Debit</th><th className="p-2">Credit</th></tr></thead>
            <tbody>{report.cashProjection.accounts.map(r=><tr key={r.account} className="border-t border-slate-200"><td className="p-2">{title(r.account)}</td><td className="p-2 tabular-nums">{money(r.debit)}</td><td className="p-2 tabular-nums">{money(r.credit)}</td></tr>)}</tbody>
            <tfoot><tr className="font-semibold border-t border-slate-200"><td className="p-2">Total</td><td className="p-2 tabular-nums">{money(report.cashProjection.debitTotal)}</td><td className="p-2 tabular-nums">{money(report.cashProjection.creditTotal)}</td></tr></tfoot>
          </table></div>
          {report.cashProjection.excludedEntries>0&&<p className="text-amber-700 text-sm">{report.cashProjection.excludedEntries} unmapped entries excluded.</p>}
        </div>}
      </div>}
    </section>
  );
}
