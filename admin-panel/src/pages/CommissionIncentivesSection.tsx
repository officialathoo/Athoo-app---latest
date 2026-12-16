import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { usePermissions } from "@/hooks/usePermissions";
import { useToast } from "@/hooks/use-toast";

interface Rule {
  id: string;
  name: string;
  isActive: boolean;
  audience: "all" | "selected";
  providerIds: string[];
  discountPercent: number;
  completedJobsRequired: number;
  minimumJobValue: number;
  monthlyJobValueRequired: number;
}

const emptyRule: Rule = {
  id: "", name: "", isActive: false, audience: "all", providerIds: [],
  discountPercent: 10, completedJobsRequired: 0, minimumJobValue: 0, monthlyJobValueRequired: 0,
};
const numberFields = [
  { key: "discountPercent", label: "Commission discount (%)", min: 1, max: 100 },
  { key: "completedJobsRequired", label: "Jobs completed earlier this month", min: 0, max: 10000 },
  { key: "minimumJobValue", label: "Minimum value of this job (Rs.)", min: 0, max: 10000000 },
  { key: "monthlyJobValueRequired", label: "Earlier completed jobs’ value this month (Rs.)", min: 0, max: 100000000 },
] as const;

export function CommissionIncentivesSection() {
  const { hasPermission } = usePermissions();
  const canRead = hasPermission("finance.read");
  const canWrite = hasPermission("finance.write");
  const [draft, setDraft] = useState<Rule | null>(null);
  const [search, setSearch] = useState("");
  const [selectedNames, setSelectedNames] = useState<Record<string, string>>({});
  const [saveError, setSaveError] = useState("");
  const queryClient = useQueryClient();
  const { toast } = useToast();

  const rules = useQuery({
    enabled: canRead,
    queryKey: ["commission-incentives"],
    queryFn: () => api<{ rules: Rule[] }>("/api/admin/commission-incentives"),
  });
  const providers = useQuery({
    enabled: canWrite && draft?.audience === "selected" && search.trim().length >= 2,
    queryKey: ["commission-incentive-providers", search.trim()],
    queryFn: () => api<{ providers: Array<{ id: string; name: string; publicId: string }> }>("/api/admin/commission-incentives/providers", { params: { search: search.trim() } }),
    staleTime: 30_000,
  });
  const save = useMutation({
    mutationFn: (rule: Rule) => api(rule.id ? `/api/admin/commission-incentives/${rule.id}` : "/api/admin/commission-incentives", {
      method: rule.id ? "PATCH" : "POST",
      body: JSON.stringify(rule),
    }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["commission-incentives"] });
      setDraft(null);
      toast({ title: "Commission incentive saved" });
    },
    onError: (error: Error) => setSaveError(error.message),
  });

  function open(rule: Rule) {
    setSaveError("");
    setSearch("");
    setDraft(rule);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (draft && !save.isPending) save.mutate(draft);
  }

  if (!canRead && !canWrite) return null;
  return (
    <section aria-labelledby="commission-incentives-title" className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id="commission-incentives-title" className="text-lg font-semibold text-slate-900">Provider commission incentives</h2>
          <p className="mt-1 max-w-2xl text-sm text-slate-600">
            Apply a discount to Athoo’s commission on qualifying jobs. Monthly targets count earlier completed jobs.
            When rules overlap, the highest discount applies and the provider receives a notification.
          </p>
        </div>
        {canWrite && <button type="button" onClick={() => open(emptyRule)}
          className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white">New incentive</button>}
      </div>
      {rules.isLoading && <p className="text-sm text-slate-500">Loading incentives…</p>}
      {rules.isError && <p role="alert" className="text-sm text-red-700">Unable to load incentives. <button type="button" onClick={() => void rules.refetch()} className="underline">Retry</button></p>}
      {rules.data?.rules.length === 0 && <p className="text-sm text-slate-500">No commission incentives configured.</p>}
      {rules.data?.rules.map(rule => (
        <div key={rule.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 px-4 py-3 text-sm">
          <div>
            <div className="font-semibold text-slate-900">{rule.name} · {rule.isActive ? "Active" : "Paused"}</div>
            <p className="text-slate-600">{rule.discountPercent}% off commission · {rule.audience === "all" ? "All providers" : `${rule.providerIds.length} selected providers`}</p>
            <p className="text-slate-600">{rule.completedJobsRequired} earlier jobs · Rs. {rule.minimumJobValue.toLocaleString()} minimum job · Rs. {rule.monthlyJobValueRequired.toLocaleString()} prior monthly value</p>
          </div>
          {canWrite && <button type="button" onClick={() => open(rule)} className="font-medium text-blue-700">Edit</button>}
        </div>
      ))}
      {draft && (
        <form onSubmit={submit} className="grid gap-4 rounded-xl border border-slate-200 bg-slate-50 p-4">
          <label className="grid gap-1 text-sm font-medium">
            Rule name
            <input required maxLength={100} value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })}
              className="rounded-lg border border-slate-300 bg-white px-3 py-2" />
          </label>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {numberFields.map(field => <label key={field.key} className="grid gap-1 text-sm font-medium">
              {field.label}
              <input required type="number" min={field.min} max={field.max} step={1} value={draft[field.key]}
                onChange={e => setDraft({ ...draft, [field.key]: Number(e.target.value) })}
                className="rounded-lg border border-slate-300 bg-white px-3 py-2" />
            </label>)}
          </div>
          <label className="grid gap-1 text-sm font-medium">
            Applies to
            <select value={draft.audience} onChange={e => setDraft({ ...draft, audience: e.target.value as Rule["audience"] })}
              className="rounded-lg border border-slate-300 bg-white px-3 py-2">
              <option value="all">All providers</option>
              <option value="selected">Selected providers</option>
            </select>
          </label>
          {draft.audience === "selected" && (
            <div className="space-y-2">
              <label className="grid gap-1 text-sm font-medium">
                Find provider by name or public ID
                <input value={search} onChange={e => setSearch(e.target.value)}
                  className="rounded-lg border border-slate-300 bg-white px-3 py-2" />
              </label>
              {providers.isFetching && <p className="text-sm text-slate-500">Searching providers…</p>}
              {providers.isError && <p role="alert" className="text-sm text-red-700">Unable to search providers.</p>}
              {providers.data?.providers.length === 0 && <p className="text-sm text-slate-500">No providers match this search.</p>}
              {providers.data?.providers.map(provider => (
                <label key={provider.id} className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={draft.providerIds.includes(provider.id)} onChange={event => {
                    setSelectedNames(current => ({ ...current, [provider.id]: `${provider.name} · ${provider.publicId}` }));
                    setDraft({ ...draft, providerIds: event.target.checked
                      ? [...draft.providerIds, provider.id] : draft.providerIds.filter(id => id !== provider.id) });
                  }} />
                  {provider.name} · {provider.publicId}
                </label>
              ))}
              <div className="flex flex-wrap gap-2">
                {draft.providerIds.map(id => (
                  <button type="button" key={id} aria-label={`Remove ${selectedNames[id] || id}`}
                    onClick={() => setDraft({ ...draft, providerIds: draft.providerIds.filter(candidate => candidate !== id) })}
                    className="rounded-lg border border-blue-200 bg-blue-50 px-2 py-1 text-xs text-blue-800">
                    {selectedNames[id] || id} ×
                  </button>
                ))}
              </div>
            </div>
          )}
          <label className="flex items-center gap-2 text-sm font-medium">
            <input type="checkbox" checked={draft.isActive} onChange={e => setDraft({ ...draft, isActive: e.target.checked })} />
            Apply this rule to future job completions
          </label>
          {saveError && <p role="alert" className="text-sm text-red-700">{saveError}</p>}
          <div className="flex justify-end gap-3">
            <button type="button" onClick={() => setDraft(null)} className="rounded-lg px-4 py-2 text-sm">Cancel</button>
            <button disabled={save.isPending || (draft.audience === "selected" && !draft.providerIds.length)}
              className="rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
              {save.isPending ? "Saving…" : "Save incentive"}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
