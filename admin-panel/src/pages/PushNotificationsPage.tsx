import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, Send } from "lucide-react";
import { api, formatDate } from "@/lib/api";
import { usePermissions } from "@/hooks/usePermissions";

type Audience = "all" | "customers" | "providers";
type Delivery = { inAppCount: number; sent: number; onlineCount: number; failedCount: number };
type HistoryRow = { id: string; title: string; audience: Audience; sentCount: number; createdAt: string };
const historyKey = ["admin-push-history"];
const audiences = { all: "All users", customers: "Customers", providers: "Providers" };
const fieldClass = "mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm";

export function PushNotificationsPage() {
  const { hasPermission } = usePermissions();
  const canRead = hasPermission("notifications.read");
  const canSend = hasPermission("notifications.write");
  const queryClient = useQueryClient();
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [audience, setAudience] = useState<Audience>("all");

  const history = useQuery({
    queryKey: historyKey,
    enabled: canRead,
    queryFn: () => api<{ history: HistoryRow[] }>("/api/admin/broadcast-push/history"),
  });
  const send = useMutation({
    mutationFn: () => api<Delivery>("/api/admin/broadcast-push", {
      method: "POST",
      body: { title: title.trim(), body: body.trim(), audience },
    }),
    onSuccess: () => {
      setTitle("");
      setBody("");
      void queryClient.invalidateQueries({ queryKey: historyKey });
    },
  });

  return (
    <div className="mx-auto max-w-4xl space-y-5">
      {canSend && (
        <form className="space-y-4 rounded-xl border bg-white p-5" onSubmit={(event) => {
          event.preventDefault();
          if (!send.isPending && title.trim() && body.trim()) send.mutate();
        }}>
          <h2 className="text-lg font-semibold">Send a push notification</h2>
          <fieldset disabled={send.isPending} className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-[2fr_1fr]">
              <label className="text-sm font-medium">
                Title
                <input className={fieldClass} value={title} maxLength={120} required onChange={(event) => setTitle(event.target.value)} />
              </label>
              <label className="text-sm font-medium">
                Recipients
                <select className={fieldClass} value={audience} onChange={(event) => setAudience(event.target.value as Audience)}>
                  {Object.entries(audiences).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select>
              </label>
            </div>
            <label className="block text-sm font-medium">
              Message
              <textarea className={fieldClass} rows={4} value={body} maxLength={1000} required onChange={(event) => setBody(event.target.value)} />
            </label>
            <button type="submit" disabled={!title.trim() || !body.trim()} className="inline-flex items-center gap-2 rounded-lg bg-blue-700 px-4 py-2 text-sm font-medium text-white disabled:opacity-50">
              {send.isPending ? <Loader2 size={16} className="animate-spin" /> : <Send size={16} />}
              {send.isPending ? "Sending…" : "Send notification"}
            </button>
          </fieldset>
          {send.isError && <p role="alert" className="text-sm text-red-700">{send.error.message}</p>}
          {send.data && (
            <p role="status" className="rounded-lg bg-slate-50 p-3 text-sm text-slate-700">
              {send.data.inAppCount} in-app · {send.data.sent} push accepted · {send.data.onlineCount} online · {send.data.failedCount} push failed
            </p>
          )}
        </form>
      )}
      {canRead && (
        <section className="rounded-xl border bg-white p-5">
          <h2 className="text-lg font-semibold">Recent sends</h2>
          {history.isPending && <p role="status" className="mt-3 text-sm text-slate-600">Loading history…</p>}
          {history.isError && (
            <div role="alert" className="mt-3 flex flex-wrap items-center gap-3 text-sm text-red-700">
              <p>Could not refresh notification history.</p>
              <button type="button" disabled={history.isFetching} onClick={() => void history.refetch()} className="rounded-lg border border-red-200 px-3 py-2 font-medium disabled:opacity-60">
                {history.isFetching ? "Retrying…" : "Try again"}
              </button>
            </div>
          )}
          {!history.isError && history.data?.history.length === 0 && <p className="mt-3 text-sm text-slate-600">No notifications sent yet.</p>}
          <ul className="mt-2 divide-y">
            {history.data?.history.map((item) => (
              <li key={item.id} className="flex flex-wrap justify-between gap-x-4 gap-y-1 py-3 text-sm">
                <span className="min-w-0 max-w-full [overflow-wrap:anywhere] font-medium">{item.title}</span>
                <span className="text-slate-600">{audiences[item.audience] ?? item.audience} · {item.sentCount} in-app · {formatDate(item.createdAt)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
