import { useState, useRef, useEffect } from "react";
import { Bell, Check, CheckCheck, X, Loader2, Info, AlertCircle, Megaphone, Shield, Volume2, VolumeX, RefreshCw } from "lucide-react";
import { useLocation } from "wouter";
import { api } from "@/lib/api";
import { ADMIN_LIVE_POLL_MS, ADMIN_NOTIFICATIONS_KEY, SIDEBAR_COUNTS_KEY, createNoticeArrivalTracker } from "@/lib/adminLiveState";
import { createNotificationSound } from "@/lib/notificationSound";
import { usePermissions } from "@/hooks/usePermissions";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { resolveAdminNotificationLink } from "@/lib/adminNotificationRouting";

interface AdminNotification {
  id: string;
  title: string;
  message: string;
  type: string;
  link?: string | null;
  isRead: boolean;
  createdAt: string;
}

const TYPE_ICONS: Record<string, React.ReactNode> = {
  info: <Info size={14} className="text-blue-500" />,
  warning: <AlertCircle size={14} className="text-yellow-500" />,
  alert: <AlertCircle size={14} className="text-red-500" />,
  broadcast: <Megaphone size={14} className="text-purple-500" />,
  system: <Shield size={14} className="text-slate-500" />,
  booking: <Info size={14} className="text-green-500" />,
};

function timeAgo(date: string) {
  const diff = Date.now() - new Date(date).getTime();
  const m = Math.floor(diff / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

export function NotificationBell() {
  const [open, setOpen] = useState(false);
  const { hasPermission } = usePermissions();
  const allowed = hasPermission("notifications.read");
  const [soundEnabled, setSoundEnabled] = useState(() => localStorage.getItem("athoo_admin_notification_sound") !== "off");
  const sound = useRef(createNotificationSound()).current;
  const tracker = useRef(createNoticeArrivalTracker()).current;
  const [soundReady, setSoundReady] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const qc = useQueryClient();
  const [, navigate] = useLocation();

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ADMIN_NOTIFICATIONS_KEY,
    queryFn: ({ signal }) => api<{ notifications: AdminNotification[]; unreadCount: number }>("/api/admin/notifications", { signal }),
    enabled: allowed,
    refetchInterval: ADMIN_LIVE_POLL_MS,
    refetchOnWindowFocus: true,
    staleTime: 5_000,
  });

  useEffect(() => {
    if (!allowed || !soundEnabled) return;
    let mounted = true;
    const unlock = () => { void sound.unlock().then(ready => { if (mounted) setSoundReady(ready); }); };
    document.addEventListener("pointerdown", unlock);
    document.addEventListener("keydown", unlock);
    return () => { mounted = false; document.removeEventListener("pointerdown", unlock); document.removeEventListener("keydown", unlock); };
  }, [allowed, sound, soundEnabled]);
  useEffect(() => () => sound.dispose(), [sound]);
  useEffect(() => {
    if (allowed && data && tracker(data.notifications).length && soundEnabled) sound.play();
  }, [allowed, data, soundEnabled, sound, tracker]);

  function toggleSound() {
    const enabled = !soundEnabled;
    setSoundEnabled(enabled);
    localStorage.setItem("athoo_admin_notification_sound", enabled ? "on" : "off");
    if (enabled) void sound.unlock().then(ready => { setSoundReady(ready); if (ready) sound.play(); });
  }

  const markReadMut = useMutation({
    mutationFn: (id: string) => api(`/api/admin/notifications/${id}/read`, { method: "PATCH" }),
    onMutate: async (id: string) => {
      await qc.cancelQueries({ queryKey: ADMIN_NOTIFICATIONS_KEY });
      const previous = qc.getQueryData<{ notifications: AdminNotification[]; unreadCount: number }>(ADMIN_NOTIFICATIONS_KEY);
      qc.setQueryData<{ notifications: AdminNotification[]; unreadCount: number }>(ADMIN_NOTIFICATIONS_KEY, (current) => {
        if (!current) return current;
        const wasUnread = current.notifications.some((notification) => notification.id === id && !notification.isRead);
        return {
          notifications: current.notifications.map((notification) =>
            notification.id === id ? { ...notification, isRead: true } : notification,
          ),
          unreadCount: Math.max(0, current.unreadCount - (wasUnread ? 1 : 0)),
        };
      });
      return { previous };
    },
    onError: (_error, _id, context) => {
      if (context?.previous) qc.setQueryData(ADMIN_NOTIFICATIONS_KEY, context.previous);
    },
    onSettled: () => { void qc.invalidateQueries({ queryKey: SIDEBAR_COUNTS_KEY }); return qc.invalidateQueries({ queryKey: ADMIN_NOTIFICATIONS_KEY }); },
  });

  const markAllMut = useMutation({
    mutationFn: () => api("/api/admin/notifications/read-all", { method: "PATCH" }),
    onMutate: async () => {
      await qc.cancelQueries({ queryKey: ADMIN_NOTIFICATIONS_KEY });
      const previous = qc.getQueryData<{ notifications: AdminNotification[]; unreadCount: number }>(ADMIN_NOTIFICATIONS_KEY);
      qc.setQueryData<{ notifications: AdminNotification[]; unreadCount: number }>(ADMIN_NOTIFICATIONS_KEY, (current) => current ? {
        notifications: current.notifications.map((notification) => ({ ...notification, isRead: true })),
        unreadCount: 0,
      } : current);
      return { previous };
    },
    onError: (_error, _variables, context) => {
      if (context?.previous) qc.setQueryData(ADMIN_NOTIFICATIONS_KEY, context.previous);
    },
    onSettled: () => { void qc.invalidateQueries({ queryKey: SIDEBAR_COUNTS_KEY }); return qc.invalidateQueries({ queryKey: ADMIN_NOTIFICATIONS_KEY }); },
  });

  useEffect(() => {
    function handler(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);

  const notifications = data?.notifications || [];
  const unread = data?.unreadCount || 0;

  function handleNotificationClick(n: AdminNotification) {
    if (!n.isRead && !markReadMut.isPending && !markAllMut.isPending) markReadMut.mutate(n.id);
    setOpen(false);
    navigate(resolveAdminNotificationLink(n) ?? "/operations-inbox");
  }

  if (!allowed) return null;
  const busy = markReadMut.isPending || markAllMut.isPending;
  return (
    <div className="relative" ref={ref}>
      <button
        onClick={() => { setOpen(!open); if (!open) void refetch(); }}
        aria-label={unread ? `Notifications, ${unread} unread` : "Notifications"}
        aria-expanded={open}
        className="relative p-2 rounded-xl text-slate-500 hover:bg-slate-100 transition-colors"
        title="Notifications"
      >
        <Bell size={20} />
        {unread > 0 && (
          <span className="absolute top-1 right-1 min-w-[16px] h-4 bg-red-500 text-white text-[10px] font-bold rounded-full flex items-center justify-center px-0.5 leading-none">
            {unread > 99 ? "99+" : unread}
          </span>
        )}
      </button>

      {open && (
        <div className="absolute right-0 top-full mt-2 w-[min(24rem,calc(100vw-2rem))] bg-white rounded-2xl border border-slate-200 shadow-2xl z-50 overflow-hidden">
          {/* Header */}
          <div className="flex items-center justify-between px-4 py-3 border-b border-slate-100">
            <div className="flex items-center gap-2">
              <Bell size={16} className="text-slate-700" />
              <span className="text-sm font-semibold text-slate-900">Notifications</span>
              {unread > 0 && (
                <span className="bg-red-100 text-red-700 text-xs font-bold px-1.5 py-0.5 rounded-full">{unread}</span>
              )}
            </div>
            <div className="flex items-center gap-1">
              <button type="button" onClick={toggleSound} aria-label={soundEnabled ? "Mute notification sound" : "Enable notification sound"} title={soundEnabled ? (soundReady ? "Notification sound enabled" : "Click to enable sound for this browser") : "Notification sound muted"} className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-100">
                {soundEnabled ? <Volume2 size={15} /> : <VolumeX size={15} />}
              </button>
              <button type="button" aria-label="Refresh notifications" onClick={() => void refetch()} className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-100"><RefreshCw size={14} /></button>
              {unread > 0 && (
                <button
                  onClick={() => markAllMut.mutate()}
                  disabled={busy}
                  className="flex items-center gap-1 text-xs text-blue-600 hover:text-blue-700 px-2 py-1 hover:bg-blue-50 rounded-lg transition-colors disabled:opacity-50"
                  title="Mark all as read"
                >
                  <CheckCheck size={13} /> All read
                </button>
              )}
              <button onClick={() => setOpen(false)} className="p-1 rounded-lg hover:bg-slate-100 text-slate-400">
                <X size={14} />
              </button>
            </div>
          </div>

          {(isError || markReadMut.isError || markAllMut.isError) && <div className="px-4 py-2 text-xs text-red-700 bg-red-50" role="alert">Notifications could not be updated. <button className="underline" onClick={() => void refetch()}>Retry</button></div>}
          {/* List */}
          <div className="max-h-[420px] overflow-y-auto divide-y divide-slate-50">
            {isLoading ? (
              <div className="flex items-center justify-center py-10 text-slate-400">
                <Loader2 size={18} className="animate-spin mr-2" /> Loading…
              </div>
            ) : isError && !data ? (<div className="py-8 text-center text-sm text-slate-500">Unable to load notifications.</div>) : notifications.length === 0 ? (
              <div className="py-10 text-center text-slate-400">
                <Bell size={24} className="mx-auto mb-2 opacity-30" />
                <p className="text-sm">No notifications yet</p>
              </div>
            ) : (
              notifications.map(n => (
                <div
                  key={n.id}
                  className={`flex gap-2 px-4 py-3 transition-colors hover:bg-slate-50 ${!n.isRead ? "bg-blue-50/50" : ""}`}
                >
                  <button type="button" onClick={() => handleNotificationClick(n)} className="flex min-w-0 flex-1 gap-3 rounded text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-500">
                  {/* Type icon */}
                  <div className="mt-0.5 shrink-0">
                    {TYPE_ICONS[n.type] || TYPE_ICONS.info}
                  </div>

                  {/* Content */}
                  <div className="flex-1 min-w-0">
                    <div className="flex items-start justify-between gap-2">
                      <p className={`text-sm leading-tight ${!n.isRead ? "font-semibold text-slate-900" : "font-medium text-slate-700"}`}>
                        {n.title}
                      </p>
                      <span className="text-xs text-slate-400 whitespace-nowrap shrink-0">{timeAgo(n.createdAt)}</span>
                    </div>
                    <p className="text-xs text-slate-500 mt-0.5 line-clamp-2">{n.message}</p>
                  </div>
                  </button>

                  {/* Mark read button */}
                  {!n.isRead && (
                    <button
                      disabled={busy}
                      onClick={e => { e.stopPropagation(); markReadMut.mutate(n.id); }}
                      className="p-1 rounded text-blue-400 hover:text-blue-600 hover:bg-blue-100 transition-colors shrink-0 self-start mt-0.5"
                      title="Mark as read"
                    >
                      <Check size={13} />
                    </button>
                  )}
                </div>
              ))
            )}
          </div>

          {/* Footer */}
          {notifications.length > 0 && (
            <div className="px-4 py-2 border-t border-slate-100 bg-slate-50 text-center">
              <p className="text-xs text-slate-400">{notifications.length} notification{notifications.length !== 1 ? "s" : ""}</p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
