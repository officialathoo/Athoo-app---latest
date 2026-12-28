import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation } from "wouter";
import { adminRealtime } from "@/lib/adminRealtime";
import { ADMIN_MUTATION_EVENT, ADMIN_NOTIFICATIONS_KEY, SIDEBAR_COUNTS_KEY } from "@/lib/adminLiveState";
import { hasAdminUiPermission } from "@/lib/permissions";
import type { AdminUser } from "@/lib/types";

export function AdminLiveBridge({ admin }: { admin: AdminUser | null }) {
  const qc = useQueryClient();
  const [location] = useLocation();
  const permitted = hasAdminUiPermission(admin, "dashboard.read") || hasAdminUiPermission(admin, "notifications.read");

  useEffect(() => {
    if (!admin?.id || !permitted) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function refresh() {
      if (timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        void qc.invalidateQueries({ queryKey: ADMIN_NOTIFICATIONS_KEY });
        void qc.invalidateQueries({ queryKey: SIDEBAR_COUNTS_KEY });
      }, 250);
    }
    const off = adminRealtime.on(msg => {
      if (msg.type === "notification:new" || msg.type === "admin:event" || msg.type === "admin:metric" || msg.type === "connection:open") refresh();
    });
    adminRealtime.connect();
    window.addEventListener(ADMIN_MUTATION_EVENT, refresh);
    window.addEventListener("online", refresh);
    return () => {
      if (timer) clearTimeout(timer);
      off();
      adminRealtime.disconnect();
      window.removeEventListener(ADMIN_MUTATION_EVENT, refresh);
      window.removeEventListener("online", refresh);
    };
  }, [qc, admin?.id, permitted]);

  useEffect(() => {
    if (!admin?.id || !permitted) return;
    void qc.invalidateQueries({ queryKey: SIDEBAR_COUNTS_KEY });
  }, [location, admin?.id, permitted, qc]);
  return null;
}
