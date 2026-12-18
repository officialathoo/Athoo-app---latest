import { useState, type FormEvent } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { usePermissions } from "@/hooks/usePermissions";
import { useToast } from "@/hooks/use-toast";

type ReimbursementStatus = "awaiting_receipt" | "payable" | "settled";
type Reimbursement = {
  bookingId: string;
  bookingPublicId: string | null;
  providerName: string;
  amount: number;
  status: ReimbursementStatus;
  paymentReference: string | null;
};

export function PromoReimbursementsSection({ onRecorded }: { onRecorded: () => void }) {
  const { hasPermission } = usePermissions();
  const { toast } = useToast();
  const [status, setStatus] = useState<ReimbursementStatus>("payable");
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<Reimbursement | null>(null);
  const [reference, setReference] = useState("");
  const query = useQuery({
    queryKey: ["promo-reimbursements", status, page],
    queryFn: () => api<{ reimbursements: Reimbursement[]; hasNext: boolean }>("/api/admin/promo-reimbursements", {
      params: { status, page },
    }),
  });
  const record = useMutation({
    mutationFn: ({ bookingId, paymentReference }: { bookingId: string; paymentReference: string }) =>
      api(`/api/admin/promo-reimbursements/${encodeURIComponent(bookingId)}/record`, {
        method: "POST", body: JSON.stringify({ paymentReference }),
      }),
    onSuccess: () => {
      setSelected(null);
      setReference("");
      void query.refetch();
      onRecorded();
      toast({ title: "Reimbursement recorded" });
    },
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (selected && !record.isPending) {
      record.mutate({ bookingId: selected.bookingId, paymentReference: reference.trim() });
    }
  }

  return (
    <section className="rounded-xl border border-slate-200 bg-white p-5 space-y-4" aria-labelledby="promo-reimbursements-title">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 id="promo-reimbursements-title" className="font-semibold text-slate-900">Athoo promo reimbursements</h2>
          <p className="text-sm text-slate-600">Reimbursement becomes payable when the provider confirms the customer’s payment.</p>
        </div>
        <label className="flex items-center gap-2 text-sm">
          Status
          <select value={status} className="rounded-lg border border-slate-300 bg-white px-3 py-2"
            onChange={event => { setStatus(event.target.value as ReimbursementStatus); setPage(1); setSelected(null); }}>
            <option value="payable">Payable</option>
            <option value="awaiting_receipt">Awaiting receipt</option>
            <option value="settled">Settled</option>
          </select>
        </label>
      </div>

      {query.isLoading && <p className="text-sm text-slate-500">Loading reimbursements…</p>}
      {query.isError && <p role="alert" className="text-sm text-red-700">Unable to load reimbursements. <button type="button" onClick={() => void query.refetch()} className="underline">Retry</button></p>}
      {query.data?.reimbursements.length === 0 && <p className="text-sm text-slate-500">No reimbursements in this status.</p>}
      {query.data?.reimbursements.map(item => (
        <div key={item.bookingId} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 px-4 py-3 text-sm">
          <div>
            <p className="font-medium text-slate-900">{item.providerName} · {item.bookingPublicId || item.bookingId}</p>
            <p className="text-slate-600">Rs. {item.amount.toLocaleString()}{item.paymentReference ? ` · ${item.paymentReference}` : ""}</p>
          </div>
          {item.status === "payable" && hasPermission("finance.write") && (
            <button type="button" onClick={() => { setSelected(item); setReference(""); record.reset(); }}
              className="font-semibold text-blue-700">Record transfer</button>
          )}
        </div>
      ))}
      {selected && (
        <form onSubmit={submit} className="space-y-3 rounded-xl border border-slate-200 bg-slate-50 p-4">
          <p className="text-sm font-medium">Record the completed Rs. {selected.amount.toLocaleString()} transfer to {selected.providerName}.</p>
          <label className="grid gap-1 text-sm">
            Transfer reference
            <input required minLength={3} maxLength={120} value={reference} onChange={e => setReference(e.target.value)}
              className="rounded-lg border border-slate-300 bg-white px-3 py-2" />
          </label>
          {record.isError && <p role="alert" className="text-sm text-red-700">{record.error.message}</p>}
          <div className="flex justify-end gap-3">
            <button type="button" onClick={() => setSelected(null)} className="rounded-lg px-4 py-2 text-sm">Cancel</button>
            <button disabled={record.isPending} className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
              {record.isPending ? "Recording…" : "Record transfer"}
            </button>
          </div>
        </form>
      )}
      {(page > 1 || query.data?.hasNext) && (
        <div className="flex justify-end gap-3 text-sm">
          <button type="button" disabled={page === 1} onClick={() => setPage(p => p - 1)} className="disabled:opacity-50">Previous</button>
          <button type="button" disabled={!query.data?.hasNext} onClick={() => setPage(p => p + 1)} className="disabled:opacity-50">Next</button>
        </div>
      )}
    </section>
  );
}
