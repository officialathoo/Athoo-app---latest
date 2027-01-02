import { useState, useEffect, useCallback, createContext, useContext } from "react";
import { api, getToken, saveSessionTokens, clearToken, setApiBase } from "@/lib/api";
import type { AdminUser } from "@/lib/types";

interface AdminState {
  token: string;
  admin: AdminUser | null;
  loading: boolean;
  sessionError?: string;
}

interface UseAdminReturn extends AdminState {
  login: (identifier: string, password: string, apiBase: string, mfaCode?: string) => Promise<void>;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
}

export const AdminSessionContext = createContext<UseAdminReturn | null>(null);

export function useAdmin(): UseAdminReturn {
  const session = useContext(AdminSessionContext);
  if (!session) throw new Error("Admin session context is unavailable");
  return session;
}

export function useAdminSession(): UseAdminReturn {
  const [state, setState] = useState<AdminState>({
    token: getToken(),
    admin: null,
    loading: true,
  });

  const refresh = useCallback(async () => {
    const t = getToken();
    if (!t) {
      setState({ token: "", admin: null, loading: false });
      return;
    }
    setState((previous) => ({ ...previous, loading: !previous.admin, sessionError: undefined }));
    try {
      const data = await api<{ admin: AdminUser }>("/api/admin/me");
      setState({ token: getToken(), admin: data.admin ?? null, loading: false });
    } catch (error) {
      const token = getToken();
      if (!token || (token === t && (error as { status?: number }).status === 403)) {
        if (token) clearToken();
        setState({ token: "", admin: null, loading: false });
        return;
      }
      setState((previous) => ({
        ...previous,
        token,
        loading: false,
        sessionError: "Could not reconnect to the admin server. Try again.",
      }));
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const login = useCallback(
    async (identifier: string, password: string, apiBaseUrl: string, mfaCode?: string) => {
      setApiBase(apiBaseUrl);
      const data = await api<{ token: string; refreshToken: string; user: AdminUser }>("/api/auth/admin-login", {
        method: "POST",
        body: JSON.stringify({ identifier, password, mfaCode }),
      });
      if (!data.user || data.user.role !== "admin") {
        throw new Error("This account does not have admin access.");
      }
      if (!data.refreshToken) throw new Error("Admin session refresh token was not returned.");
      saveSessionTokens(data.token, data.refreshToken);
      setState({ token: data.token, admin: data.user, loading: false });
    },
    []
  );

  const logout = useCallback(async () => {
    const hadToken = Boolean(getToken());
    try {
      if (hadToken) await api("/api/auth/logout", { method: "POST" });
    } catch {
      // Local logout must always complete even if the server is unavailable.
    } finally {
      clearToken();
      setState({ token: "", admin: null, loading: false });
    }
  }, []);

  return { ...state, login, logout, refresh };
}

