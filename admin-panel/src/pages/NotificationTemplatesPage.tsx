import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { Bell, Plus, Pencil, Trash2, Loader2, Save, X } from "lucide-react";
import { Link } from "wouter";
import { useState, type Dispatch, type SetStateAction } from "react";
import { useToast } from "@/hooks/use-toast";
import { usePermissions } from "@/hooks/usePermissions";

type NotificationTemplate = {
  id: string;
  key: string;
  name: string;
  channel: string;
  targetAudience: string;
  subject?: string;
  body: string;
  isActive: boolean;
};

const CHANNEL_STYLE: Record<string, string> = {
  push: "bg-blue-100 text-blue-700",
  sms: "bg-purple-100 text-purple-700",
  email: "bg-emerald-100 text-emerald-700",
};

const AUDIENCE_STYLE: Record<string, string> = {
  all: "bg-slate-100 text-slate-600",
  customer: "bg-sky-100 text-sky-700",
  provider: "bg-orange-100 text-orange-700",
};

const DEFAULT_TEMPLATES = [
  { key: "booking_confirmed", name: "Booking Confirmed", channel: "push", targetAudience: "customer", body: "Your booking for {{service}} is confirmed! Provider {{providerName}} will arrive on {{date}} at {{time}}." },
  { key: "provider_accepted", name: "Provider Accepted Job", channel: "push", targetAudience: "provider", body: "New job accepted! {{customerName}} has booked {{service}} for {{date}} at {{time}}. Address: {{address}}" },
  { key: "provider_arriving", name: "Provider Arriving", channel: "push", targetAudience: "customer", body: "{{providerName}} is on the way! They should arrive shortly." },
  { key: "job_started", name: "Job Started", channel: "push", targetAudience: "customer", body: "Your {{service}} job has started. Elapsed time is being tracked." },
  { key: "job_completed", name: "Job Completed", channel: "push", targetAudience: "customer", body: "Job completed! Please rate {{providerName}} for {{service}}. Total: Rs. {{amount}}" },
  { key: "payment_received", name: "Commission Received", channel: "push", targetAudience: "provider", body: "Commission payment of Rs. {{amount}} received. Thank you!" },
  { key: "booking_cancelled", name: "Booking Cancelled", channel: "push", targetAudience: "all", body: "Booking #{{bookingId}} for {{service}} has been cancelled." },
  { key: "withdrawal_approved", name: "Withdrawal Approved", channel: "push", targetAudience: "provider", body: "Your withdrawal of Rs. {{amount}} has been approved and will be processed within 2 business days." },
];

type TemplateFormValues = { key: string; name: string; channel: string; targetAudience: string; subject: string; body: string; isActive: boolean };

function TemplateForm({ form, setForm, onSubmit, onCancel, loading, editing }: {
  form: TemplateFormValues;
  setForm: Dispatch<SetStateAction<TemplateFormValues>>;
  onSubmit: (values: TemplateFormValues) => void;
  onCancel: () => void;
  loading: boolean;
  editing: boolean;
}) {
  return (
    <div className="bg-white rounded-xl border border-blue-200 p-5 shadow-sm space-y-4">
      <div className="grid grid-cols-2 gap-4">
        <div>
          <label className="block text-xs font-medium text-slate-600 mb-1">Template Key * <span className="text-slate-400">(unique identifier)</span></label>
          <input value={form.key} onChange={e => setForm(f => ({ ...f, key: e.target.value.toLowerCase().replace(/\s/g, "_") }))}
            disabled={!!editing}
            className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-slate-50"
            placeholder="booking_confirmed" />
        </div>
        <div>
          <label className="block text-xs font-medium text-slate-600 mb-1">Display Name *</label>
          <input value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))}
            className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
            placeholder="Booking Confirmed" />
        </div>
      </div>
      <div className="grid grid-cols-3 gap-4">
        <div>
          <label className="block text-xs font-medium text-slate-600 mb-1">Channel *</label>
          <select value={form.channel} onChange={e => setForm(f => ({ ...f, channel: e.target.value }))}
            className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500">
            <option value="push">Push Notification</option>
            <option value="sms">SMS</option>
            <option value="email">Email</option>
          </select>
        </div>
        <div>
          <label className="block text-xs font-medium text-slate-600 mb-1">Audience</label>
          <select value={form.targetAudience} onChange={e => setForm(f => ({ ...f, targetAudience: e.target.value }))}
            className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500">
            <option value="all">All</option>
            <option value="customer">Customer</option>
            <option value="provider">Provider</option>
          </select>
        </div>
        <div className="flex items-end pb-1">
          <label className="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" checked={form.isActive} onChange={e => setForm(f => ({ ...f, isActive: e.target.checked }))} />
            <span className="text-sm text-slate-700">Active</span>
          </label>
        </div>
      </div>
      {form.channel === "email" && (
        <div>
          <label className="block text-xs font-medium text-slate-600 mb-1">Email Subject</label>
          <input value={form.subject} onChange={e => setForm(f => ({ ...f, subject: e.target.value }))}
            className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
            placeholder="Your booking is confirmed" />
        </div>
      )}
      <div>
        <label className="block text-xs font-medium text-slate-600 mb-1">
          Body * <span className="text-slate-400">— use {"{{variableName}}"} for placeholders</span>
        </label>
        <textarea value={form.body} onChange={e => setForm(f => ({ ...f, body: e.target.value }))}
          rows={4} placeholder="Your booking for {{service}} is confirmed…"
          className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 resize-none font-mono" />
      </div>
      <div className="flex justify-end gap-2">
        <button onClick={onCancel} className="px-4 py-2 text-sm text-slate-600 hover:text-slate-800">Cancel</button>
        <button
          onClick={() => onSubmit(form)}
          disabled={loading || !form.key.trim() || !form.name.trim() || !form.body.trim()}
          className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium rounded-lg transition-colors disabled:opacity-60 flex items-center gap-1.5"
        >
          <Save size={14} /> {loading ? "Saving…" : "Save Template"}
        </button>
      </div>
    </div>
  );
}

export function NotificationTemplatesPage() {
  const { toast } = useToast();
  const qc = useQueryClient();
  const { hasPermission } = usePermissions();
  const canWrite = hasPermission("settings.write");
  const canBroadcast = hasPermission("notifications.write");
  const [editing, setEditing] = useState<NotificationTemplate | null>(null);
  const [showAdd, setShowAdd] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [channelFilter, setChannelFilter] = useState("all");
  const [form, setForm] = useState({ key: "", name: "", channel: "push", targetAudience: "all", subject: "", body: "", isActive: true });

  const { data, isLoading } = useQuery({
    queryKey: ["notification-templates"],
    queryFn: () => api<{ templates: NotificationTemplate[] }>("/api/admin/notification-templates"),
    staleTime: 60000,
  });

  const createMutation = useMutation({
    mutationFn: (body: Record<string, any>) =>
      api("/api/admin/notification-templates", { method: "POST", body: JSON.stringify(body) }),
    onSuccess: () => {
      toast({ title: "Template created" });
      qc.invalidateQueries({ queryKey: ["notification-templates"] });
      setShowAdd(false);
      setForm({ key: "", name: "", channel: "push", targetAudience: "all", subject: "", body: "", isActive: true });
    },
    onError: (e: any) => toast({ title: e?.message || "Failed to create", variant: "destructive" }),
  });

  const updateMutation = useMutation({
    mutationFn: ({ id, ...body }: Record<string, any>) =>
      api(`/api/admin/notification-templates/${id}`, { method: "PATCH", body: JSON.stringify(body) }),
    onSuccess: () => {
      toast({ title: "Template updated" });
      qc.invalidateQueries({ queryKey: ["notification-templates"] });
      setEditing(null);
    },
    onError: () => toast({ title: "Failed to update", variant: "destructive" }),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api(`/api/admin/notification-templates/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      toast({ title: "Template deleted" });
      qc.invalidateQueries({ queryKey: ["notification-templates"] });
    },
    onError: () => toast({ title: "Failed to delete", variant: "destructive" }),
  });

  const seedMutation = useMutation({
    mutationFn: () =>
      Promise.allSettled(DEFAULT_TEMPLATES.map(t =>
        api("/api/admin/notification-templates", { method: "POST", body: JSON.stringify(t) })
      )),
    onSuccess: (results) => {
      const created = results.filter((result) => result.status === "fulfilled").length;
      const failed = results.length - created;

      qc.invalidateQueries({ queryKey: ["notification-templates"] });

      if (failed === 0) {
        toast({
          title: "Default templates seeded",
          description: `${created} templates created successfully`,
        });
        return;
      }

      toast({
        title: created > 0 ? "Default templates partially seeded" : "No default templates were created",
        description: `${created} created, ${failed} skipped or failed. Existing template keys are not overwritten.`,
        variant: created > 0 ? "default" : "destructive",
      });
    },
    onError: (e: any) =>
      toast({ title: e?.message || "Could not seed default templates", variant: "destructive" }),
  });

  const allTemplates = data?.templates ?? [];
  const templates = channelFilter === "all" ? allTemplates : allTemplates.filter(t => t.channel === channelFilter);


  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-bold text-slate-800">Notification Templates</h1>
          <p className="text-sm text-slate-500 mt-0.5">Manage push, SMS, and email notification content</p>        </div>
        <div className="flex flex-wrap gap-2">
          {canBroadcast && <Link href="/push-notifications" className="rounded-lg border bg-white px-4 py-2 text-sm font-medium text-blue-700">Send push notification</Link>}
          {allTemplates.length === 0 && (
            <button onClick={() => seedMutation.mutate()} disabled={seedMutation.isPending}
              className="px-4 py-2 text-sm font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50">
              Seed Defaults
            </button>
          )}
          <button onClick={() => { setShowAdd(!showAdd); setEditing(null); }}
            className="flex items-center gap-1.5 px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium rounded-lg transition-colors">
            {showAdd ? <X size={15} /> : <Plus size={15} />}
            {showAdd ? "Cancel" : "Add Template"}
          </button>
        </div>
      </div>

      <div className="bg-blue-50 border border-blue-100 rounded-xl p-4 text-xs text-blue-800 leading-relaxed">
        <p><strong>Live overrides:</strong> an <strong>active push template</strong> whose key matches a notification type replaces that notification's title/body for every delivery — e.g. key <code className="font-mono bg-white px-1 rounded">booking</code>, <code className="font-mono bg-white px-1 rounded">message</code>, <code className="font-mono bg-white px-1 rounded">account</code>. A template can also be targeted explicitly with the <code className="font-mono bg-white px-1 rounded">templateKey</code> data field.</p>
        <p className="mt-1">Placeholders like <code className="font-mono bg-white px-1 rounded">{"{{userName}}"}</code> and <code className="font-mono bg-white px-1 rounded">{"{{appName}}"}</code> are substituted from the notification's data; unmatched placeholders are removed. Changes apply within ~30 seconds.</p>
      </div>

      {canWrite && showAdd && (
        <TemplateForm form={form} setForm={setForm} editing={false} onSubmit={f => createMutation.mutate(f)} onCancel={() => setShowAdd(false)} loading={createMutation.isPending} />
      )}

      {/* Channel filter */}
      <div className="flex gap-2">
        {["all", "push", "sms", "email"].map(ch => (
          <button key={ch} onClick={() => setChannelFilter(ch)}
            className={`px-4 py-1.5 rounded-full text-sm font-medium transition-all ${channelFilter === ch ? "bg-blue-600 text-white" : "bg-white border border-slate-200 text-slate-600 hover:bg-slate-50"}`}>
            {ch === "all" ? "All Channels" : ch.toUpperCase()}
          </button>
        ))}
      </div>

      {isLoading ? (
        <div className="flex items-center justify-center h-48 text-slate-400">
          <Loader2 size={24} className="animate-spin mr-2" /> Loading templates…
        </div>
      ) : templates.length === 0 ? (
        <div className="bg-white rounded-xl border border-slate-200 p-12 text-center">
          <Bell size={36} className="mx-auto text-slate-300 mb-3" />
          <p className="text-slate-500 font-medium">No templates yet</p>
          <p className="text-slate-400 text-sm mt-1">Add templates or seed defaults to get started</p>
        </div>
      ) : (
        <div className="space-y-3">
          {templates.map(t => (
            <div key={t.id}>
              {editing?.id === t.id ? (
                <TemplateForm
                  form={form}
                  setForm={setForm}
                  editing
                  onSubmit={f => updateMutation.mutate({ id: t.id, ...f })}
                  onCancel={() => setEditing(null)}
                  loading={updateMutation.isPending}
                />
              ) : (
                <div className="bg-white rounded-xl border border-slate-200 p-4 hover:shadow-sm transition-shadow">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 mb-2 flex-wrap">
                        <span className={`text-xs font-semibold px-2 py-0.5 rounded-full ${CHANNEL_STYLE[t.channel] || "bg-slate-100 text-slate-600"}`}>
                          {t.channel.toUpperCase()}
                        </span>
                        <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${AUDIENCE_STYLE[t.targetAudience] || ""}`}>
                          {t.targetAudience}
                        </span>
                        {!t.isActive && <span className="text-xs bg-slate-100 text-slate-500 px-2 py-0.5 rounded-full">Inactive</span>}
                        <span className="text-xs text-slate-400 font-mono">{t.key}</span>
                      </div>
                      <p className="font-medium text-slate-800 text-sm">{t.name}</p>
                      {t.subject && <p className="text-xs text-slate-500 mt-0.5">Subject: {t.subject}</p>}
                      <p className="text-sm text-slate-600 mt-1.5 line-clamp-2 font-mono bg-slate-50 rounded px-2 py-1">{t.body}</p>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      {canWrite && <>
                        <button onClick={() => { setEditing(t); setForm({ key: t.key, name: t.name, channel: t.channel, targetAudience: t.targetAudience, subject: t.subject || "", body: t.body, isActive: t.isActive }); setShowAdd(false); }}
                          className="p-2 text-slate-400 hover:text-blue-600 hover:bg-blue-50 rounded-lg transition-colors">
                          <Pencil size={14} />
                        </button>
                        {confirmDeleteId === t.id ? (
                          <span className="inline-flex items-center gap-1">
                            <button onClick={() => { deleteMutation.mutate(t.id); setConfirmDeleteId(null); }} className="px-2 py-1 text-xs bg-red-600 text-white rounded-lg hover:bg-red-700">Deactivate</button>
                            <button onClick={() => setConfirmDeleteId(null)} className="px-2 py-1 text-xs text-slate-500 hover:bg-slate-100 rounded-lg">Cancel</button>
                          </span>
                        ) : (
                          <button onClick={() => setConfirmDeleteId(t.id)} className="p-2 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors">
                            <Trash2 size={14} />
                          </button>
                        )}
                      </>}
                    </div>
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
