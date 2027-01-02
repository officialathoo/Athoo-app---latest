import { useEffect, useRef, useState } from "react";
import { AlertTriangle, ChevronLeft, ChevronRight, Loader2, RefreshCw } from "lucide-react";
import { api } from "@/lib/api";

const endpoint = "/api/admin/settings/integrations/queue/dead-letters";
const pageSize = 25;
const button = "inline-flex items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50";
type Job = { id: string; name: string; attempts: number; maxAttempts: number; failedAt: string | null; canReplay: boolean };
type Reason = "" | "provider_recovered" | "receipt_check_retry";

function statusOf(error: unknown): number | undefined {
  return typeof error === "object" && error !== null && "status" in error && typeof error.status === "number" ? error.status : undefined;
}

function validJob(value: unknown): value is Job {
  if (typeof value !== "object" || value === null) return false;
  const job = value as Partial<Job>;
  return typeof job.id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(job.id)
    && typeof job.name === "string" && Number.isInteger(job.attempts) && Number.isInteger(job.maxAttempts)
    && (job.failedAt === null || typeof job.failedAt === "string") && typeof job.canReplay === "boolean";
}

function failedTime(value: string | null) {
  if (!value) return "Not recorded";
  const time = new Date(value);
  return Number.isNaN(time.getTime()) ? "Not recorded" : time.toLocaleString();
}

export function QueueDeadLettersPanel({ canReplay }: { canReplay: boolean }) {
  const [opened, setOpened] = useState(false);
  const [jobs, setJobs] = useState<Job[] | null>(null);
  const [offset, setOffset] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [reason, setReason] = useState<Reason>("");
  const locked = useRef(false);
  const active = useRef(true);
  const readAbort = useRef<AbortController | null>(null);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; readAbort.current?.abort(); };
  }, []);

  // Refreshes never reuse a cached list or retry a mutation.
  async function readPage(nextOffset: number) {
    const controller = new AbortController();
    readAbort.current?.abort();
    readAbort.current = controller;
    try {
      const result = await api<{ jobs: Job[] }>(endpoint, { params: { limit: pageSize, offset: nextOffset }, signal: controller.signal });
      if (!active.current || controller.signal.aborted) return;
      if (!Array.isArray(result?.jobs) || result.jobs.length > pageSize || !result.jobs.every(validJob)) throw new Error("Invalid response");
      // Retain only the explicitly supported metadata, never provider payloads or errors.
      setJobs(result.jobs.map(({ id, name, attempts, maxAttempts, failedAt, canReplay }) => ({ id, name, attempts, maxAttempts, failedAt, canReplay })));
      setOffset(nextOffset);
      setError("");
    } catch (err) {
      if (!active.current || controller.signal.aborted) return;
      setJobs(null);
      setOffset(nextOffset);
      const status = statusOf(err);
      setError(status === 404 ? "Failed-job inspection will be available when the API is updated."
        : status === 403 ? "You no longer have permission to inspect failed jobs."
        : "Failed jobs could not be loaded. Refresh to try again.");
    }
  }

  async function load(nextOffset: number) {
    if (locked.current) return;
    locked.current = true;
    setOpened(true);
    setBusy(true);
    setSelected(null);
    setReason("");
    setError("");
    setNotice("");
    try { await readPage(nextOffset); }
    finally {
      locked.current = false;
      if (active.current) setBusy(false);
    }
  }

  async function replay(job: Job) {
    if (locked.current || !canReplay || !job.canReplay || job.name !== "expo_push_receipts" || selected !== job.id || !reason) return;
    locked.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    setSelected(null);
    setReason("");
    try {
      const result = await api<{ ok: boolean; status: string }>(`${endpoint}/${encodeURIComponent(job.id)}/replay`, { method: "POST", body: { confirm: true, reason } });
      if (result.ok !== true || result.status !== "pending") throw new Error("Unexpected replay result");
      if (!active.current) return;
      setNotice("Receipt check queued. No notification was resent.");
      await readPage(offset);
    } catch (err) {
      if (!active.current) return;
      const status = statusOf(err);
      // An interrupted POST may have committed. Never automatically submit again.
      setJobs(null);
      setError(status === 409 ? "This job is no longer eligible for replay. Refresh to check its current status."
        : status === 403 ? "You do not have permission to replay this job."
        : status === 404 ? "Replay is not available on the connected API."
        : "Replay could not be confirmed. Refresh and check the job status before taking further action.");
    } finally {
      locked.current = false;
      if (active.current) setBusy(false);
    }
  }

  return (
    <section className="rounded-xl border border-slate-200 bg-white p-4 space-y-3" aria-label="Failed background jobs" aria-busy={busy}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="font-semibold text-sm text-slate-900 flex items-center gap-2"><AlertTriangle size={16} /> Failed background jobs</h3>
          <p className="mt-1 text-xs text-slate-500">Inspect exhausted jobs. Only receipt checks can be replayed automatically.</p>
        </div>
        <button type="button" className={button} disabled={busy} onClick={() => void load(opened ? offset : 0)}>
          {busy ? <Loader2 size={15} className="animate-spin" /> : <RefreshCw size={15} />}
          {opened ? "Refresh failed jobs" : "Inspect failed jobs"}
        </button>
      </div>
      {notice && <p role="status" className="text-sm text-emerald-700">{notice}</p>}
      {error && <p role="alert" className="text-sm text-amber-800">{error}</p>}
      {busy && jobs === null && <div role="status" className="space-y-2"><span className="sr-only">Loading failed jobs</span>{[0, 1, 2].map(i => <div key={i} className="h-12 rounded bg-slate-100 animate-pulse" />)}</div>}
      {jobs !== null && (
        <>
          {jobs.length === 0 ? <p className="text-sm text-slate-600 py-4">{offset ? "No failed jobs on this page." : "No failed jobs found."}</p> : (
            <ul className="divide-y divide-slate-100 border-y border-slate-100">
              {jobs.map(job => (
                <li key={job.id} className="py-3 space-y-2">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-medium text-slate-900 break-all">{job.name.replace(/_/g, " ")}</p>
                      <p className="text-xs text-slate-500 break-all">{job.id}</p>
                      <p className="text-xs text-slate-600 mt-1">{job.attempts}/{job.maxAttempts} attempts · {failedTime(job.failedAt)}</p>
                    </div>
                    {job.canReplay && job.name === "expo_push_receipts" ? (
                      canReplay ? <button type="button" className={button} disabled={busy || selected === job.id} onClick={() => { setSelected(job.id); setReason(""); }}>Review replay</button> : <span className="text-xs text-slate-500">Master access required</span>
                    ) : <span className="text-xs text-amber-800">Manual reconciliation</span>}
                  </div>
                  {canReplay && selected === job.id && (
                    <div className="rounded-lg bg-slate-50 border border-slate-200 p-3 space-y-2">
                      <p className="text-xs text-slate-600">Queue one audited receipt check without resending the notification.</p>
                      <label className="block text-xs font-medium text-slate-700" htmlFor="queue-replay-reason">Replay reason</label>
                      <select id="queue-replay-reason" className="w-full rounded-lg bg-white border border-slate-300 text-sm p-2" value={reason} onChange={e => setReason(e.target.value as Reason)} disabled={busy}>
                        <option value="">Select a reason</option>
                        <option value="provider_recovered">Provider recovered</option>
                        <option value="receipt_check_retry">Retry receipt check</option>
                      </select>
                      <div className="flex flex-wrap gap-2">
                        <button type="button" className={button} onClick={() => { setSelected(null); setReason(""); }} disabled={busy}>Cancel</button>
                        <button type="button" className="rounded-lg bg-blue-700 px-3 py-2 text-sm text-white font-medium hover:bg-blue-800 disabled:opacity-50" disabled={busy || !reason} onClick={() => void replay(job)}>Confirm receipt replay</button>
                      </div>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {opened && (jobs !== null || offset > 0) && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-slate-500">Page {Math.floor(offset / pageSize) + 1}</span>
          <div className="flex gap-2">
            <button type="button" className={button} disabled={busy || offset === 0} onClick={() => void load(offset - pageSize)}><ChevronLeft size={15} /> Previous</button>
            <button type="button" className={button} disabled={busy || jobs?.length !== pageSize || offset + pageSize > 10_000} onClick={() => void load(offset + pageSize)}>Next <ChevronRight size={15} /></button>
          </div>
        </div>
      )}
    </section>
  );
}
