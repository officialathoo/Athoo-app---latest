import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api, formatDate } from "@/lib/api";
import { Loader2, CheckCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { useToast } from "@/hooks/use-toast";
import { usePermissions } from "@/hooks/usePermissions";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { useSearch } from "wouter";

type ReportIssue = {
  id: string;
  bookingId?: string;
  reporterId: string;
  reporterName: string;
  reporterRole: string;
  reportedId?: string;
  reportedName?: string;
  category: string;
  description: string;
  status: string;
  adminNote?: string;
  resolvedAt?: string;
  createdAt: string;
};

function shortId(id?: string | null): string {
  return id ? `#${id.slice(-8)}` : "";
}

const STATUS_STYLE: Record<string, string> = {
  open: "bg-red-100 text-red-700 border-red-200",
  under_review: "bg-amber-100 text-amber-700 border-amber-200",
  resolved: "bg-emerald-100 text-emerald-700 border-emerald-200",
  dismissed: "bg-slate-100 text-slate-600 border-slate-200",
};

const CATEGORY_STYLE: Record<string, string> = {
  fraud: "bg-red-50 text-red-700",
  behavior: "bg-orange-50 text-orange-700",
  quality: "bg-amber-50 text-amber-700",
  payment: "bg-purple-50 text-purple-700",
  other: "bg-slate-50 text-slate-600",
};

export function ReportedIssuesPage() {
  const focusId = new URLSearchParams(useSearch()).get("focus") || "";
  return <ReportedIssuesList key={focusId} focusId={focusId} />;
}

function ReportedIssuesList({ focusId }: { focusId: string }) {
  const canReview = usePermissions().hasPermission("support.write");
  const { toast } = useToast();
  const qc = useQueryClient();
  const [statusFilter, setStatusFilter] = useState(focusId ? "all" : "open");
  const [selected, setSelected] = useState<ReportIssue | null>(null);
  const [adminNote, setAdminNote] = useState("");
  const [newStatus, setNewStatus] = useState("");
  const [focusOpened, setFocusOpened] = useState(false);

  const { data, isLoading, isError, isFetching, refetch } = useQuery({
    queryKey: ["report-issues", statusFilter],
    queryFn: () => api<{ reports: ReportIssue[] }>(`/api/admin/report-issues${statusFilter !== "all" ? `?status=${statusFilter}` : ""}`),
    staleTime: 30000,
  });

  const reviewMutation = useMutation({
    mutationFn: ({ id, status, adminNote }: { id: string; status: string; adminNote: string }) =>
      api(`/api/admin/report-issues/${id}`, { method: "PATCH", body: JSON.stringify({ status, adminNote }) }),
    onSuccess: () => {
      toast({ title: "Report updated successfully" });
      qc.invalidateQueries({ queryKey: ["report-issues"] });
      setSelected(null);
    },
    onError: () => toast({ title: "Failed to update report", variant: "destructive" }),
  });

  const reports = data?.reports;
  useEffect(() => {
    if (!focusId || focusOpened || !reports) return;
    const focused = reports.find((report) => report.id === focusId);
    if (!focused) return;
    setStatusFilter(focused.status);
    setSelected(focused);
    setAdminNote(focused.adminNote || "");
    setNewStatus(focused.status);
    setFocusOpened(true);
  }, [focusId, focusOpened, reports]);
  const openCount = reports?.filter(r => r.status === "open").length ?? 0;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-xl font-bold text-slate-800">Reported Issues</h1>
          <p className="text-sm text-slate-500 mt-0.5">Customer and provider issue reports</p>
        </div>
        {openCount > 0 && (
          <span className="bg-red-100 text-red-700 text-xs font-bold px-3 py-1 rounded-full border border-red-200">
            {openCount} open
          </span>
        )}
      </div>

      {/* Status filters */}
      <div className="flex gap-2 flex-wrap">
        {["all", "open", "under_review", "resolved", "dismissed"].map(s => (
          <button
            key={s}
            aria-pressed={statusFilter === s}
            onClick={() => { setFocusOpened(true); setStatusFilter(s); }}
            className={`px-4 py-1.5 rounded-full text-sm font-medium transition-all ${
              statusFilter === s
                ? "bg-blue-600 text-white"
                : "bg-white border border-slate-200 text-slate-600 hover:bg-slate-50"
            }`}
          >
            {s === "under_review" ? "Under Review" : s.charAt(0).toUpperCase() + s.slice(1)}
          </button>
        ))}
      </div>

      {isError && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">
          <p>{reports ? "Could not refresh reports. Showing the last loaded results." : "Could not load reports."}</p>
          <button type="button" className="rounded-lg border border-red-200 px-3 py-2 font-medium disabled:opacity-60" disabled={isFetching} onClick={() => void refetch()}>
            {isFetching ? "Retrying…" : "Try again"}
          </button>
        </div>
      )}
      {focusId && !focusOpened && reports && !isError && !reports.some((report) => report.id === focusId) && (
        <p role="status" className="text-sm text-slate-600">This report is no longer available.</p>
      )}
      {/* Reports list */}
      {isLoading ? (
        <div role="status" className="flex items-center justify-center h-48 text-slate-600">
          <Loader2 size={24} className="animate-spin mr-2" /> Loading reports…
        </div>
      ) : !reports ? null : reports.length === 0 ? (
        <div className="bg-white rounded-xl border border-slate-200 p-12 text-center">
          <CheckCircle size={36} className="mx-auto text-emerald-300 mb-3" />
          <p className="text-slate-500 font-medium">No {statusFilter !== "all" ? statusFilter.replace("_", " ") : ""} reports</p>
        </div>
      ) : (
        <div className="space-y-3">
          {reports.map(r => (
            <button
              type="button"
              key={r.id}
              data-focus-id={r.id === focusId ? r.id : undefined}
              className={`block w-full rounded-xl border bg-white p-4 text-start transition-shadow focus-visible:ring-2 focus-visible:ring-blue-600 ${r.id === focusId ? "border-blue-400 bg-blue-50 ring-2 ring-blue-300" : "border-slate-200 hover:shadow-sm"}`}
              onClick={() => { setSelected(r); setAdminNote(r.adminNote || ""); setNewStatus(r.status); }}
            >
              <span className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                <span className="flex-1 min-w-0">
                  <span className="flex items-center gap-2 mb-2 flex-wrap">
                    <span className={`text-xs font-semibold px-2 py-0.5 rounded-full border ${STATUS_STYLE[r.status] || "bg-slate-100 text-slate-600"}`}>
                      {r.status.replace("_", " ")}
                    </span>
                    <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${CATEGORY_STYLE[r.category] || "bg-slate-50 text-slate-600"}`}>
                      {r.category}
                    </span>
                    {r.bookingId && (
                      <span className="text-xs text-slate-400 font-mono">Booking #{r.bookingId.slice(-6)}</span>
                    )}
                  </span>
                  <span className="[overflow-wrap:anywhere] text-sm text-slate-800 font-medium line-clamp-2">{r.description}</span>
                  <span className="flex items-center gap-4 mt-2 text-xs text-slate-500 flex-wrap [overflow-wrap:anywhere]">
                    <span>
                      By <span className="font-medium text-slate-700">{r.reporterName}</span>{" "}
                      <span className="font-mono text-[11px] text-slate-400">{shortId(r.reporterId)}</span>{" "}
                      <span className={`px-1.5 py-0.5 rounded text-xs ${r.reporterRole === "customer" ? "bg-blue-50 text-blue-600" : "bg-orange-50 text-orange-600"}`}>
                        {r.reporterRole}
                      </span>
                    </span>
                    {r.reportedName && (
                      <span>
                        Against: <span className="font-medium">{r.reportedName}</span>{" "}
                        <span className="font-mono text-[11px] text-slate-400">{shortId(r.reportedId)}</span>
                      </span>
                    )}
                  </span>
                </span>
                <span className="shrink-0 sm:text-end">
                  <span className="text-xs text-slate-400">{formatDate(r.createdAt)}</span>
                </span>
              </span>
            </button>
          ))}
        </div>
      )}

      {/* Review modal */}
      <Dialog open={Boolean(selected)} onOpenChange={(open) => {
        if (!open && !reviewMutation.isPending) setSelected(null);
      }}>
        {selected && (
          <DialogContent className="w-[calc(100%-2rem)] max-h-[calc(100dvh-2rem)] gap-0 overflow-y-auto rounded-xl p-0">
            <div className="p-5 border-b border-slate-100">
              <DialogTitle>{canReview ? "Review Report" : "Report Details"}</DialogTitle>
              <DialogDescription>#{selected.id.slice(-8)}</DialogDescription>
            </div>
            <div className="min-w-0 space-y-4 p-5">
              <div className="bg-slate-50 rounded-xl p-4">
                <div className="flex gap-2 mb-2">
                  <span className={`text-xs px-2 py-0.5 rounded-full ${CATEGORY_STYLE[selected.category] || ""}`}>
                    {selected.category}
                  </span>
                  <span className={`text-xs px-2 py-0.5 rounded-full ${selected.reporterRole === "customer" ? "bg-blue-50 text-blue-600" : "bg-orange-50 text-orange-600"}`}>
                    {selected.reporterRole}
                  </span>
                </div>
                <p className="whitespace-pre-wrap [overflow-wrap:anywhere] text-sm text-slate-700">{selected.description}</p>
                <p className="mt-2 [overflow-wrap:anywhere] text-xs text-slate-500">
                  Reported by <strong>{selected.reporterName}</strong>{" "}
                  <span className="font-mono">{shortId(selected.reporterId)}</span>
                  {selected.reportedName && <> against <strong>{selected.reportedName}</strong>{" "}
                    <span className="font-mono">{shortId(selected.reportedId)}</span></>}
                </p>
              </div>

              <div>
                <label htmlFor="report-status" className="block text-sm font-medium text-slate-700 mb-1.5">{canReview ? "Update Status" : "Status"}</label>
                <select
                  id="report-status"
                  disabled={!canReview || reviewMutation.isPending}
                  value={newStatus}
                  onChange={e => setNewStatus(e.target.value)}
                  className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                >
                  <option value="open">Open</option>
                  <option value="under_review">Under Review</option>
                  <option value="resolved">Resolved</option>
                  <option value="dismissed">Dismissed</option>
                </select>
              </div>

              <div>
                <label htmlFor="report-note" className="block text-sm font-medium text-slate-700 mb-1.5">Internal admin note (not visible to reporter)</label>
                <textarea
                  id="report-note"
                  readOnly={!canReview || reviewMutation.isPending}
                  value={adminNote}
                  maxLength={4000}
                  onChange={e => setAdminNote(e.target.value)}
                  placeholder="Add a note about your decision…"
                  rows={3}
                  className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 resize-none"
                />
              </div>
            </div>
            <div className="p-5 border-t border-slate-100 flex justify-end gap-2">
              <button disabled={reviewMutation.isPending} onClick={() => setSelected(null)} className="px-4 py-2 text-sm text-slate-600 hover:text-slate-800">{canReview ? "Cancel" : "Done"}</button>
              {canReview && <button
                onClick={() => reviewMutation.mutate({ id: selected.id, status: newStatus, adminNote })}
                disabled={reviewMutation.isPending}
                className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium rounded-lg transition-colors disabled:opacity-60"
              >
                {reviewMutation.isPending ? "Saving…" : "Save Changes"}
              </button>}
            </div>
          </DialogContent>
        )}
      </Dialog>
    </div>
  );
}
