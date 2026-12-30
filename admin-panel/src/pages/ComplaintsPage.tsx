import { useEffect, useRef, useState } from "react";
import { api, formatDate, openAuthenticatedFile } from "@/lib/api";
import { useToast } from "@/hooks/use-toast";
import { usePermissions } from "@/hooks/usePermissions";
import { DataTable } from "@/components/ui/DataTable";
import { StatusBadge } from "@/components/ui/StatusBadge";
import { StatCard } from "@/components/ui/StatCard";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  Search, RefreshCw, MessageSquare, AlertTriangle, CheckCircle,
  Clock, Send, Loader2, ChevronRight, ChevronLeft, StickyNote, X, User
} from "lucide-react";

interface SupportTicket {
  id: string;
  userId: string;
  userName: string;
  userPhone: string;
  userRole?: string;
  userPublicId?: string | null;
  category?: string;
  subject: string;
  description?: string;
  message?: string;
  bookingId?: string | null;
  relatedBookingId?: string | null;
  status: string;
  priority: string;
  assignedTo?: string | null;
  assignedToName?: string | null;
  adminNotes?: string | null;
  resolutionNote?: string | null;
  mediaUrls?: string[] | null;
  resolvedAt?: string | null;
  resolvedBy?: string | null;
  createdAt: string;
  updatedAt: string;
}

interface TicketNote {
  id: string;
  ticketId: string;
  adminId: string;
  adminName: string;
  note: string;
  isInternal: boolean;
  createdAt: string;
}

interface ComplaintAssignee {
  id: string;
  name: string;
  adminRole?: string | null;
}

const PRIORITY_COLORS: Record<string, string> = {
  urgent: "text-red-600 bg-red-50 border-red-200",
  high: "text-orange-600 bg-orange-50 border-orange-200",
  normal: "text-blue-600 bg-blue-50 border-blue-200",
  low: "text-slate-600 bg-slate-50 border-slate-200",
};

function timeAgo(date: string) {
  const d = Math.floor((Date.now() - new Date(date).getTime()) / 60000);
  if (d < 1) return "just now";
  if (d < 60) return `${d}m ago`;
  const h = Math.floor(d / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

export function ComplaintsPage() {
  const qc = useQueryClient();
  const { toast } = useToast();
  const { hasPermission } = usePermissions();
  const canWrite = hasPermission("complaints.write");
  const initialParams = new URLSearchParams(window.location.search);
  const focusId = initialParams.get("focus") || "";
  const [search, setSearch] = useState(initialParams.get("q") || "");
  const [debouncedSearch, setDebouncedSearch] = useState(initialParams.get("q") || "");
  const [statusFilter, setStatusFilter] = useState(initialParams.get("status") || "all");
  const [priorityFilter, setPriorityFilter] = useState(initialParams.get("priority") || "all");
  const [from, setFrom] = useState(initialParams.get("from") || "");
  const [to, setTo] = useState(initialParams.get("to") || "");
  const [page, setPage] = useState(1);
  const limit = 25;
  const [selected, setSelected] = useState<SupportTicket | null>(null);
  const [focusOpened, setFocusOpened] = useState(false);
  const [newNote, setNewNote] = useState("");
  const [noteInternal, setNoteInternal] = useState(false);
  const [resolutionNote, setResolutionNote] = useState("");
  const [showResolution, setShowResolution] = useState(false);

  const selectedIdRef = useRef<string | null>(null);
  const busyRef = useRef(false);
  const pendingNote = useRef<{ key: string; id: string } | null>(null);
  function openTicket(ticket: SupportTicket | null) {
    selectedIdRef.current = ticket?.id ?? null;
    setSelected(ticket);
    setNewNote("");
    setNoteInternal(false);
    setShowResolution(false);
    setResolutionNote("");
  }
  function startMutation(action: () => void) {
    if (busyRef.current) return;
    busyRef.current = true;
    try { action(); } catch (error) { busyRef.current = false; throw error; }
  }
  const endMutation = () => { busyRef.current = false; };
  function mergeTicket(ticket: SupportTicket | undefined) {
    if (ticket) setSelected(current => current?.id === ticket.id ? { ...current, ...ticket } : current);
  }

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(search.trim()), 300);
    return () => window.clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    setPage(1);
  }, [debouncedSearch, statusFilter, priorityFilter, from, to]);

  const { data, isLoading, refetch } = useQuery({
    queryKey: ["support-tickets", statusFilter, priorityFilter, debouncedSearch, from, to, focusId, page],
    queryFn: () => api<{
      tickets: SupportTicket[];
      total: number;
      page: number;
      limit: number;
      stats: { open: number; inProgress: number; urgent: number; resolved: number };
    }>("/api/admin/support", {
      params: focusId
        ? { focus: focusId }
        : {
            q: debouncedSearch || undefined,
            status: statusFilter,
            priority: priorityFilter,
            from: from || undefined,
            to: to || undefined,
            page,
            limit,
          },
    }),
    refetchInterval: 180000,
  });

  const { data: notesData, isLoading: notesLoading } = useQuery({
    queryKey: ["ticket-notes", selected?.id],
    queryFn: () => selected ? api<{ notes: TicketNote[] }>(`/api/admin/support/${selected.id}/notes`) : Promise.resolve({ notes: [] }),
    enabled: !!selected,
    staleTime: 10000,
  });

  const { data: assigneeData, isLoading: assigneesLoading } = useQuery({
    queryKey: ["complaint-assignees"],
    queryFn: () => api<{ assignees: ComplaintAssignee[] }>("/api/admin/support/assignees"),
    enabled: canWrite && !!selected,
    staleTime: 60000,
  });

  const assignMut = useMutation({
    mutationFn: ({ ticketId, assignedTo }: { ticketId: string; assignedTo: string | null }) =>
      api<{ ticket: SupportTicket }>(`/api/admin/support/${ticketId}/assign`, {
        method: "PATCH",
        body: JSON.stringify({ assignedTo }),
      }),
    onSuccess: (result) => {
      qc.invalidateQueries({ queryKey: ["support-tickets"] });
      mergeTicket(result?.ticket);
      toast({ title: result?.ticket?.assignedTo ? "Ticket assigned" : "Ticket unassigned" });
    },
    onSettled: endMutation,
    onError: (error: any) =>
      toast({ title: "Could not assign ticket", description: error.message, variant: "destructive" }),
  });

  const addNoteMut = useMutation({
    mutationFn: ({ ticketId, note, isInternal, clientRequestId }: { ticketId: string; note: string; isInternal: boolean; clientRequestId: string }) =>
      api(`/api/admin/support/${ticketId}/notes`, { method: "POST", body: JSON.stringify({ note, isInternal, clientRequestId }) }),
    onSuccess: (_, variables) => {
      qc.invalidateQueries({ queryKey: ["ticket-notes", variables.ticketId] });
      if (pendingNote.current?.id === variables.clientRequestId) pendingNote.current = null;
      if (selectedIdRef.current === variables.ticketId) setNewNote("");
      toast({ title: variables.isInternal ? "Internal note added" : "Reply sent" });
    },
    onSettled: endMutation,
    onError: (error: any) => toast({ title: "Could not add note", description: error.message, variant: "destructive" }),
  });

  const updateStatusMut = useMutation({
    mutationFn: ({ ticketId, status, resolutionNote }: { ticketId: string; status: string; resolutionNote?: string }) =>
      api(`/api/admin/support/${ticketId}/status`, { method: "PATCH", body: JSON.stringify({ status, resolutionNote }) }),
    onSuccess: (result: any, variables) => {
      qc.invalidateQueries({ queryKey: ["support-tickets"] });
      qc.invalidateQueries({ queryKey: ["sidebar-counts"] });
      mergeTicket(result?.ticket);
      if (selectedIdRef.current === variables.ticketId) { setShowResolution(false); setResolutionNote(""); }
      toast({ title: "Ticket updated" });
    },
    onSettled: endMutation,
    onError: (error: any) => toast({ title: "Could not update ticket", description: error.message, variant: "destructive" }),
  });

  const updatePriorityMut = useMutation({
    mutationFn: ({ ticketId, priority }: { ticketId: string; priority: string }) =>
      api(`/api/admin/support/${ticketId}/status`, { method: "PATCH", body: JSON.stringify({ priority }) }),
    onSuccess: (result: any) => {
      qc.invalidateQueries({ queryKey: ["support-tickets"] });
      mergeTicket(result?.ticket);
      toast({ title: "Priority updated" });
    },
    onSettled: endMutation,
    onError: (error: any) => toast({ title: "Could not update priority", description: error.message, variant: "destructive" }),
  });

  const mutationPending = assignMut.isPending || addNoteMut.isPending || updateStatusMut.isPending || updatePriorityMut.isPending;
  function submitNote() {
    if (!selected || newNote.trim().length < 2) return;
    const payload = { ticketId: selected.id, note: newNote.trim(), isInternal: noteInternal };
    startMutation(() => {
      const key = JSON.stringify(payload);
      if (pendingNote.current?.key !== key) pendingNote.current = { key, id: crypto.randomUUID() };
      addNoteMut.mutate({ ...payload, clientRequestId: pendingNote.current.id });
    });
  }
  const tickets = data?.tickets || [];
  const notes = notesData?.notes || [];
  const filtered = tickets;
  const total = data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / limit));
  const rangeFrom = total ? (page - 1) * limit + 1 : 0;
  const rangeTo = Math.min(page * limit, total);

  useEffect(() => {
    if (!focusId || focusOpened || tickets.length === 0) return;
    const focused = tickets.find((ticket) => ticket.id === focusId);
    if (focused) {
      openTicket(focused);
      setFocusOpened(true);
    }
  }, [focusId, focusOpened, tickets]);

  const openCount = data?.stats?.open ?? 0;
  const urgentCount = data?.stats?.urgent ?? 0;
  const resolvedCount = data?.stats?.resolved ?? 0;
  const inProgressCount = data?.stats?.inProgress ?? 0;

  function handleStatusChange(status: string) {
    if (!selected) return;
    if (status === "resolved" && resolutionNote.trim().length < 10) {
      setShowResolution(true);
      return;
    }
    startMutation(() => updateStatusMut.mutate({ ticketId: selected.id, status, resolutionNote: status === "resolved" || status === "closed" ? resolutionNote || undefined : undefined }));
  }

  return (
    <div className="space-y-5">
      {/* Stats */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <StatCard label="Open Tickets" value={openCount} icon={MessageSquare} iconColor="text-blue-600" iconBg="bg-blue-50" />
        <StatCard label="In Progress" value={inProgressCount} icon={Clock} iconColor="text-amber-600" iconBg="bg-amber-50" />
        <StatCard label="Urgent" value={urgentCount} icon={AlertTriangle} iconColor="text-red-600" iconBg="bg-red-50" />
        <StatCard label="Resolved" value={resolvedCount} icon={CheckCircle} iconColor="text-green-600" iconBg="bg-green-50" />
      </div>

      {/* Table */}
      <div className="bg-white rounded-2xl border border-slate-200 shadow-sm">
        <div className="p-5 border-b border-slate-100 flex flex-col sm:flex-row gap-3">
          <div className="relative flex-1">
            <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              className="w-full pl-9 pr-4 py-2 text-sm border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500"
              placeholder="Search by ticket, user, phone, subject, booking..."
              value={search}
              onChange={e => setSearch(e.target.value)}
            />
          </div>
          <select
            className="px-3 py-2 text-sm border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white"
            value={statusFilter} onChange={e => setStatusFilter(e.target.value)}
          >
            <option value="all">All statuses</option>
            <option value="unresolved">Unresolved</option>
            <option value="open">Open</option>
            <option value="in_progress">In Progress</option>
            <option value="resolved">Resolved</option>
            <option value="closed">Closed</option>
          </select>
          <select
            className="px-3 py-2 text-sm border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white"
            value={priorityFilter} onChange={e => setPriorityFilter(e.target.value)}
          >
            <option value="all">All priorities</option>
            <option value="urgent">Urgent</option>
            <option value="high">High</option>
            <option value="normal">Normal</option>
            <option value="low">Low</option>
          </select>
          <input aria-label="Complaints from date" type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="px-3 py-2 text-sm border border-slate-200 rounded-xl bg-white" />
          <input aria-label="Complaints to date" type="date" value={to} onChange={(e) => setTo(e.target.value)} className="px-3 py-2 text-sm border border-slate-200 rounded-xl bg-white" />
          <button onClick={() => refetch()} className="p-2 rounded-xl border border-slate-200 text-slate-500 hover:bg-slate-50 transition-colors">
            <RefreshCw size={16} />
          </button>
        </div>

        <DataTable
          data={filtered}
          loading={isLoading}
          keyExtractor={t => t.id}
          emptyMessage="No support tickets found."
          columns={[
            {
              header: "Ticket",
              render: t => (
                <div>
                  <p className="font-medium text-slate-800 text-sm">{t.subject}</p>
                  <p className="text-xs text-slate-400 mt-0.5 line-clamp-1">{t.description || t.message}</p>
                </div>
              ),
            },
            {
              header: "User",
              render: t => (
                <div>
                  <p className="text-sm font-medium text-slate-700">{t.userName}</p>
                  {t.userPublicId ? <p className="font-mono text-[11px] font-semibold text-slate-500">{t.userPublicId}</p> : null}
                  <p className="text-xs text-slate-400">{t.userPhone}</p>
                </div>
              ),
            },
            {
              header: "Priority",
              render: t => (
                <span className={`text-xs font-semibold px-2 py-1 rounded-full capitalize border ${PRIORITY_COLORS[t.priority] || PRIORITY_COLORS.normal}`}>
                  {t.priority}
                </span>
              ),
            },
            {
              header: "Status",
              render: t => <StatusBadge status={t.status} />,
            },
            {
              header: "Submitted",
              render: t => (
                <div>
                  <p className="text-xs text-slate-500">{timeAgo(t.createdAt)}</p>
                  <p className="text-xs text-slate-400">{new Date(t.createdAt).toLocaleDateString()}</p>
                </div>
              ),
            },
            {
              header: "",
              render: t => (
                <button
                  className="flex items-center gap-1 text-xs text-blue-600 hover:text-blue-700 font-medium"
                  onClick={() => openTicket(t)}
                >
                  Manage <ChevronRight size={12} />
                </button>
              ),
            },
          ]}
        />
        {!focusId && (
          <div className="px-5 py-3 border-t border-slate-100 flex items-center justify-between gap-3 text-xs text-slate-500">
            <span>Showing {rangeFrom}-{rangeTo} of {total} matching tickets</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={page <= 1 || isLoading}
                onClick={() => setPage((value) => Math.max(1, value - 1))}
                className="p-1.5 rounded border border-slate-200 disabled:opacity-40"
                aria-label="Previous complaints page"
              >
                <ChevronLeft size={14} />
              </button>
              <span>Page {page} of {pages}</span>
              <button
                type="button"
                disabled={page >= pages || isLoading}
                onClick={() => setPage((value) => Math.min(pages, value + 1))}
                className="p-1.5 rounded border border-slate-200 disabled:opacity-40"
                aria-label="Next complaints page"
              >
                <ChevronRight size={14} />
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Detail Modal */}
      {selected && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-2xl max-h-[90vh] overflow-y-auto">
            {/* Header */}
            <div className="p-5 border-b border-slate-100 flex items-start justify-between">
              <div className="flex-1 min-w-0 pr-4">
                <div className="flex items-center gap-2 flex-wrap mb-1">
                  <StatusBadge status={selected.status} />
                  <span className={`text-xs font-semibold px-2 py-0.5 rounded-full border capitalize ${PRIORITY_COLORS[selected.priority] || PRIORITY_COLORS.normal}`}>
                    {selected.priority}
                  </span>
                  {selected.category && (
                    <span className="text-xs bg-slate-100 text-slate-600 rounded-full px-2 py-0.5 capitalize">{selected.category}</span>
                  )}
                </div>
                <h3 className="font-semibold text-slate-800 text-base">{selected.subject}</h3>
                <p className="text-xs text-slate-400 mt-1 flex items-center gap-1.5">
                  <User size={11} /> {selected.userName}{selected.userPublicId ? ` · ${selected.userPublicId}` : ""} · {selected.userPhone}
                  {selected.assignedToName && <span className="ml-2">· Assigned to {selected.assignedToName}</span>}
                </p>
              </div>
              <button onClick={() => openTicket(null)} className="p-1.5 rounded-lg hover:bg-slate-100 text-slate-400 shrink-0">
                <X size={16} />
              </button>
            </div>

            <div className="p-5 space-y-5">
              {/* Description */}
              <div>
                <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-2">Description</p>
                <p className="text-sm text-slate-700 bg-slate-50 p-3 rounded-xl leading-relaxed">
                  {selected.description || selected.message || "No description provided."}
                </p>
              </div>


              {selected.mediaUrls && selected.mediaUrls.length > 0 && (
                <div>
                  <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-2">Attached Media</p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {selected.mediaUrls.map((url, i) => (
                      <button
                        key={url + i}
                        type="button"
                        onClick={() => openAuthenticatedFile(`/api/storage/objects/${String(url).replace(/^\/objects\//, "")}`)}
                        className="text-left text-xs font-medium text-blue-700 bg-blue-50 border border-blue-100 rounded-xl p-3 hover:bg-blue-100"
                      >
                        Open attachment {i + 1}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {selected.relatedBookingId || selected.bookingId ? (
                <div className="rounded-xl border border-blue-100 bg-blue-50 p-3" data-testid="admin-support-booking-context">
                  <p className="text-xs font-semibold text-blue-700 uppercase tracking-wide mb-1">Booking-linked case</p>
                  <p className="text-xs text-blue-700 font-mono">{selected.relatedBookingId || selected.bookingId}</p>
                  <p className="text-xs text-blue-600 mt-2">Review the booking timeline, chat history, payment state, and uploaded evidence before resolving this ticket.</p>
                </div>
              ) : (
                <div className="rounded-xl border border-amber-100 bg-amber-50 p-3" data-testid="admin-support-no-booking-context">
                  <p className="text-xs font-semibold text-amber-700">No booking linked</p>
                  <p className="text-xs text-amber-600 mt-1">Confirm the affected booking with the user before making a service-quality or finance decision.</p>
                </div>
              )}

              {selected.resolutionNote && (
                <div>
                  <p className="text-xs font-semibold text-green-600 uppercase tracking-wide mb-1">Resolution Note</p>
                  <p className="text-sm text-slate-700 bg-green-50 border border-green-100 p-3 rounded-xl">
                    {selected.resolutionNote}
                  </p>
                  {selected.resolvedAt && (
                    <p className="text-xs text-slate-400 mt-1">Resolved {formatDate(selected.resolvedAt)}</p>
                  )}
                </div>
              )}

              {/* Assignment */}
              {canWrite && (
                <div className="rounded-xl border border-slate-200 bg-slate-50 p-3">
                  <div className="flex items-center justify-between gap-3 mb-2">
                    <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide">Assigned Administrator</p>
                    {assignMut.isPending && <Loader2 size={13} className="animate-spin text-slate-400" />}
                  </div>
                  <select
                    value={selected.assignedTo || ""}
                    disabled={assigneesLoading || mutationPending}
                    onChange={(e) => startMutation(() => assignMut.mutate({
                      ticketId: selected.id,
                      assignedTo: e.target.value || null,
                    }))}
                    className="w-full px-3 py-2 text-sm border border-slate-200 rounded-xl bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-60"
                    aria-label="Assign complaint administrator"
                  >
                    <option value="">Unassigned</option>
                    {(assigneeData?.assignees || []).map((admin) => (
                      <option key={admin.id} value={admin.id}>
                        {admin.name}{admin.adminRole ? ` - ${admin.adminRole.replace(/_/g, " ")}` : ""}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {/* Priority change */}
              {canWrite && (
                <div className="flex items-center gap-3">
                  <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide">Change Priority:</p>
                  <div className="flex gap-1.5">
                    {["urgent", "high", "normal", "low"].map(p => (
                      <button
                        key={p}
                        onClick={() => startMutation(() => updatePriorityMut.mutate({ ticketId: selected.id, priority: p }))}
                        disabled={selected.priority === p || mutationPending}
                        className={`text-xs px-2.5 py-1 rounded-full border font-medium capitalize transition-colors ${
                          selected.priority === p ? PRIORITY_COLORS[p] : "border-slate-200 text-slate-500 hover:bg-slate-50"
                        } disabled:cursor-not-allowed disabled:opacity-60`}
                      >
                        {p}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Notes thread */}
              <div>
                <div className="flex items-center gap-2 mb-3">
                  <StickyNote size={14} className="text-slate-500" />
                  <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide">Internal Notes</p>
                  <span className="text-xs bg-slate-100 text-slate-500 rounded-full px-1.5 py-0.5">{notes.length}</span>
                </div>

                {notesLoading ? (
                  <div className="flex items-center gap-2 text-slate-400 text-sm py-3">
                    <Loader2 size={14} className="animate-spin" /> Loading notes…
                  </div>
                ) : notes.length === 0 ? (
                  <p className="text-sm text-slate-400 py-2">No notes yet. Add the first one below.</p>
                ) : (
                  <div className="space-y-2 max-h-48 overflow-y-auto">
                    {notes.map(n => (
                      <div key={n.id} className={`rounded-xl p-3 text-sm ${n.isInternal ? "bg-amber-50 border border-amber-100" : "bg-blue-50 border border-blue-100"}`}>
                        <div className="flex items-center justify-between mb-1">
                          <span className="font-medium text-slate-700 text-xs">{n.adminName}</span>
                          <div className="flex items-center gap-2">
                            <span className={`text-xs px-1.5 py-0.5 rounded font-medium ${n.isInternal ? "bg-amber-100 text-amber-700" : "bg-blue-100 text-blue-700"}`}>
                              {n.isInternal ? "Internal" : "Reply"}
                            </span>
                            <span className="text-xs text-slate-400">{timeAgo(n.createdAt)}</span>
                          </div>
                        </div>
                        <p className="text-slate-700 leading-relaxed">{n.note}</p>
                      </div>
                    ))}
                  </div>
                )}

                {/* Add note */}
                {canWrite && (
                  <div className="mt-3 border border-slate-200 rounded-xl overflow-hidden">
                    <textarea
                      className="w-full text-sm p-3 focus:outline-none resize-none"
                      rows={3}
                      placeholder="Add a note or reply to user..."
                      value={newNote}
                      disabled={mutationPending}
                      maxLength={4000}
                      onChange={e => setNewNote(e.target.value)}
                    />
                    <div className="flex items-center justify-between px-3 py-2 bg-slate-50 border-t border-slate-200">
                      <label className="flex items-center gap-2 text-xs text-slate-600 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={noteInternal}
                          disabled={mutationPending}
                          onChange={e => setNoteInternal(e.target.checked)}
                          className="w-3.5 h-3.5 rounded border-slate-300"
                        />
                        Internal only (not visible to user)
                      </label>
                      <button
                        onClick={submitNote}
                        disabled={newNote.trim().length < 2 || mutationPending}
                        className="flex items-center gap-1.5 px-3 py-1.5 bg-blue-600 text-white text-xs font-medium rounded-lg hover:bg-blue-700 disabled:opacity-50 transition-colors"
                      >
                        {addNoteMut.isPending ? <Loader2 size={12} className="animate-spin" /> : <Send size={12} />}
                        Send Note
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* Resolution note input (when resolving) */}
              {canWrite && showResolution && (
                <div className="bg-green-50 border border-green-200 rounded-xl p-4 space-y-3">
                  <p className="text-sm font-semibold text-green-800">Add a resolution note (required)</p>
                  <textarea
                    className="w-full text-sm border border-green-200 rounded-lg p-3 focus:outline-none focus:ring-2 focus:ring-green-400 bg-white resize-none"
                    rows={3}
                    placeholder="Describe how this ticket was resolved..."
                    value={resolutionNote}
                    disabled={mutationPending}
                    maxLength={4000}
                    onChange={e => setResolutionNote(e.target.value)}
                  />
                  <div className="flex gap-2">
                    <button onClick={() => setShowResolution(false)} className="flex-1 py-2 text-sm text-slate-600 bg-white border border-slate-200 rounded-lg hover:bg-slate-50">
                      Cancel
                    </button>
                    <button
                      onClick={() => startMutation(() => updateStatusMut.mutate({ ticketId: selected.id, status: "resolved", resolutionNote }))}
                      disabled={resolutionNote.trim().length < 10 || mutationPending}
                      className="flex-1 py-2 text-sm font-medium bg-green-600 text-white rounded-lg hover:bg-green-700 disabled:opacity-50 flex items-center justify-center gap-2"
                    >
                      {updateStatusMut.isPending && <Loader2 size={13} className="animate-spin" />}
                      Confirm Resolution
                    </button>
                  </div>
                </div>
              )}

              {/* Action buttons */}
              {canWrite && !showResolution && (
                <div className="flex gap-2 flex-wrap border-t border-slate-100 pt-4">
                  {selected.status === "open" && (
                    <button
                      disabled={mutationPending}
                      onClick={() => handleStatusChange("in_progress")}
                      className="flex-1 min-w-[120px] py-2 text-sm font-medium bg-amber-50 text-amber-700 border border-amber-200 rounded-xl hover:bg-amber-100 transition-colors"
                    >
                      Mark In Progress
                    </button>
                  )}
                  {selected.status !== "resolved" && selected.status !== "closed" && (
                    <button
                      disabled={mutationPending}
                      onClick={() => handleStatusChange("resolved")}
                      className="flex-1 min-w-[120px] py-2 text-sm font-medium bg-green-50 text-green-700 border border-green-200 rounded-xl hover:bg-green-100 transition-colors"
                    >
                      {updateStatusMut.isPending ? <Loader2 size={13} className="animate-spin mx-auto" /> : "Mark Resolved"}
                    </button>
                  )}
                  {selected.status !== "closed" && (
                    <button
                      disabled={mutationPending}
                      onClick={() => handleStatusChange("closed")}
                      className="flex-1 min-w-[100px] py-2 text-sm font-medium bg-slate-100 text-slate-600 border border-slate-200 rounded-xl hover:bg-slate-200 transition-colors"
                    >
                      Close
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

