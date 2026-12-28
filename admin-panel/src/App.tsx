import { createContext, lazy, Suspense, useContext, useEffect } from "react";
import { hasAdminUiPermission } from "@/lib/permissions";
import { api } from "@/lib/api";
import { Switch, Route, Router as WouterRouter, useLocation, useSearch } from "wouter";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import { Sidebar } from "@/components/layout/Sidebar";
import { Header } from "@/components/layout/Header";
import { LoginPage } from "@/pages/LoginPage";
import { AdminSessionContext, useAdminSession } from "@/hooks/useAdmin";
import { AdminLiveBridge } from "@/components/layout/AdminLiveBridge";
import { Loader2, Lock } from "lucide-react";

// Code-split every route, including the chart-heavy dashboard.
// A session downloads only the pages it actually opens.
const DashboardPage = lazy(() => import("@/pages/DashboardPage").then((m) => ({ default: m.DashboardPage })));
const OperationsInboxPage = lazy(() => import("@/pages/OperationsInboxPage").then((m) => ({ default: m.OperationsInboxPage })));
const UsersPage = lazy(() => import("@/pages/UsersPage").then((m) => ({ default: m.UsersPage })));
const ProvidersPage = lazy(() => import("@/pages/ProvidersPage").then((m) => ({ default: m.ProvidersPage })));
const NegotiationsPage = lazy(() => import("@/pages/NegotiationsPage").then((m) => ({ default: m.NegotiationsPage })));
const BookingsPage = lazy(() => import("@/pages/BookingsPage").then((m) => ({ default: m.BookingsPage })));
const VerificationPage = lazy(() => import("@/pages/VerificationPage").then((m) => ({ default: m.VerificationPage })));
const DocumentRenewalsPage = lazy(() => import("@/pages/DocumentRenewalsPage").then((m) => ({ default: m.DocumentRenewalsPage })));
const FinancePage = lazy(() => import("@/pages/FinancePage").then((m) => ({ default: m.FinancePage })));
const BroadcastsPage = lazy(() => import("@/pages/BroadcastsPage").then((m) => ({ default: m.BroadcastsPage })));
const SettingsPage = lazy(() => import("@/pages/SettingsPage").then((m) => ({ default: m.SettingsPage })));
const ComplaintsPage = lazy(() => import("@/pages/ComplaintsPage").then((m) => ({ default: m.ComplaintsPage })));
const ChatModerationPage = lazy(() => import("@/pages/ChatModerationPage").then((m) => ({ default: m.ChatModerationPage })));
const ReviewsPage = lazy(() => import("@/pages/ReviewsPage").then((m) => ({ default: m.ReviewsPage })));
const AdminUsersPage = lazy(() => import("@/pages/AdminUsersPage").then((m) => ({ default: m.AdminUsersPage })));
const ReportsPage = lazy(() => import("@/pages/ReportsPage").then((m) => ({ default: m.ReportsPage })));
const AuditLogPage = lazy(() => import("@/pages/AuditLogPage").then((m) => ({ default: m.AuditLogPage })));
const PromotionsPage = lazy(() => import("@/pages/PromotionsPage").then((m) => ({ default: m.PromotionsPage })));
const CategoriesPage = lazy(() => import("@/pages/CategoriesPage").then((m) => ({ default: m.CategoriesPage })));
const PaymentAccountsPage = lazy(() => import("@/pages/PaymentAccountsPage").then((m) => ({ default: m.PaymentAccountsPage })));
const CommissionPaymentsPage = lazy(() => import("@/pages/CommissionPaymentsPage").then((m) => ({ default: m.CommissionPaymentsPage })));
const SubscriptionPlansPage = lazy(() => import("@/pages/SubscriptionPlansPage").then((m) => ({ default: m.SubscriptionPlansPage })));
const RequestsPage = lazy(() => import("@/pages/RequestsPage").then((m) => ({ default: m.RequestsPage })));
const WithdrawalsPage = lazy(() => import("@/pages/WithdrawalsPage").then((m) => ({ default: m.WithdrawalsPage })));
const RefundsPage = lazy(() => import("@/pages/RefundsPage").then((m) => ({ default: m.RefundsPage })));
const MarketingPage = lazy(() => import("@/pages/MarketingPage").then((m) => ({ default: m.MarketingPage })));
const FaqsPage = lazy(() => import("@/pages/FaqsPage").then((m) => ({ default: m.FaqsPage })));
const LiveJobsPage = lazy(() => import("@/pages/LiveJobsPage").then((m) => ({ default: m.LiveJobsPage })));
const ReportedIssuesPage = lazy(() => import("@/pages/ReportedIssuesPage").then((m) => ({ default: m.ReportedIssuesPage })));
const RateRequestsPage = lazy(() => import("@/pages/RateRequestsPage").then((m) => ({ default: m.RateRequestsPage })));
const EmergencyContactsPage = lazy(() => import("@/pages/EmergencyContactsPage").then((m) => ({ default: m.EmergencyContactsPage })));
const PushNotificationsPage = lazy(() => import("@/pages/PushNotificationsPage").then((m) => ({ default: m.PushNotificationsPage })));
const NotificationTemplatesPage = lazy(() => import("@/pages/NotificationTemplatesPage").then((m) => ({ default: m.NotificationTemplatesPage })));
const LoginHistoryPage = lazy(() => import("@/pages/LoginHistoryPage").then((m) => ({ default: m.LoginHistoryPage })));
const BlacklistPage = lazy(() => import("@/pages/BlacklistPage").then((m) => ({ default: m.BlacklistPage })));
const ServiceAreasPage = lazy(() => import("@/pages/ServiceAreasPage").then((m) => ({ default: m.ServiceAreasPage })));
const UserActivityPage = lazy(() => import("@/pages/UserActivityPage").then((m) => ({ default: m.UserActivityPage })));
const InvoicesPage = lazy(() => import("@/pages/InvoicesPage").then((m) => ({ default: m.InvoicesPage })));
const LeadsPage = lazy(() => import("@/pages/LeadsPage").then((m) => ({ default: m.LeadsPage })));
const EmailCenterPage = lazy(() => import("@/pages/EmailCenterPage").then((m) => ({ default: m.EmailCenterPage })));
const InactiveAccountsPage = lazy(() => import("@/pages/InactiveAccountsPage").then((m) => ({ default: m.InactiveAccountsPage })));
const PolicyGovernancePage = lazy(() => import("@/pages/PolicyGovernancePage").then((m) => ({ default: m.PolicyGovernancePage })));

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: 1, staleTime: 30000 } },
});

function PageFallback() {
  return (
    <div className="flex items-center justify-center h-full min-h-[40vh]">
      <Loader2 size={24} className="animate-spin text-blue-600" />
    </div>
  );
}

function AccessDenied() {
  return (
    <div className="flex flex-col items-center justify-center h-full min-h-[60vh] text-center">
      <div className="w-16 h-16 bg-slate-100 rounded-full flex items-center justify-center mb-4">
        <Lock size={28} className="text-slate-400" />
      </div>
      <h2 className="text-lg font-semibold text-slate-700">Access Restricted</h2>
      <p className="text-sm text-slate-400 mt-1 max-w-xs">
        You don't have permission to view this page. Contact your super admin to request access.
      </p>
    </div>
  );
}

const AdminPermissionContext = createContext<ReturnType<typeof useAdminSession>["admin"]>(null);

function Guard({ perm, children }: { perm: string; children: React.ReactNode }) {
  const admin = useContext(AdminPermissionContext);
  return hasAdminUiPermission(admin, perm) ? children : <AccessDenied />;
}

function GuardAny({ perms, children }: { perms: string[]; children: React.ReactNode }) {
  const admin = useContext(AdminPermissionContext);
  return perms.some((perm) => hasAdminUiPermission(admin, perm)) ? children : <AccessDenied />;
}

function SuperAdminGuard({ children }: { children: React.ReactNode }) {
  const admin = useContext(AdminPermissionContext);
  return admin?.adminRole === "super_admin" ? children : <AccessDenied />;
}

// Warm the react-query cache for the heaviest landing queries while the
// browser is idle, so first navigation into each area renders instantly.
const IDLE_PREFETCH: { key: unknown[]; perm: string; load: () => Promise<unknown> }[] = [
  { key: ["admin", "dashboard"], perm: "dashboard.read", load: () => api<{ dashboard: unknown }>("/api/admin/dashboard") },
  { key: ["support-tickets", "all", "all", "", "", "", "", 1], perm: "support.read", load: () => api<{ tickets: unknown }>("/api/admin/support", { params: { status: "all", priority: "all", page: 1, limit: 25 } }) },
  { key: ["report-issues", "all"], perm: "support.read", load: () => api<{ reports: unknown }>("/api/admin/report-issues") },
];

function IdlePrefetch({ admin, enabled }: { admin: any; enabled: boolean }) {
  const adminId = admin?.id;
  useEffect(() => {
    if (!enabled || !adminId) return;
    const timer = window.setTimeout(() => {
      for (const entry of IDLE_PREFETCH) {
        if (!hasAdminUiPermission(admin, entry.perm)) continue;
        void queryClient.prefetchQuery({ queryKey: entry.key, queryFn: entry.load, staleTime: 30000 }).catch(() => undefined);
      }
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [admin, adminId, enabled]);
  return null;
}

function AppShell() {
  const session = useAdminSession();
  const { token, admin, loading, login, logout, refresh, sessionError } = session;
  const [location] = useLocation();
  const search = useSearch();

  if (loading) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center">
        <Loader2 size={28} className="animate-spin text-blue-600" />
      </div>
    );
  }

  if (!token) {
    return <LoginPage onLogin={async (...args) => { queryClient.clear(); await login(...args); }} />;
  }

  if (!admin && sessionError) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-slate-50 p-6">
        <section className="w-full max-w-sm rounded-xl border bg-white p-6 shadow-sm">
          <h1 className="text-lg font-semibold">Reconnect to Athoo</h1>
          <p role="alert" className="mt-2 text-sm text-slate-600">{sessionError}</p>
          <div className="mt-5 flex items-center gap-4">
            <button type="button" onClick={() => void refresh()} className="rounded-lg bg-blue-700 px-4 py-2 text-sm font-medium text-white">Try again</button>
            <button type="button" onClick={() => void logout()} className="text-sm font-medium text-slate-600">Sign out</button>
          </div>
        </section>
      </main>
    );
  }

  const shell = (
    <div className="flex h-screen bg-slate-50 overflow-hidden">
      <a href="#admin-main-content" className="skip-link">Skip to main content</a>
      <IdlePrefetch admin={admin} enabled={Boolean(token)} />
      <AdminLiveBridge admin={admin} />
      <Sidebar admin={admin} onLogout={async () => { await logout(); queryClient.clear(); }} />
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
        <Header pathname={location} />
        <main id="admin-main-content" tabIndex={-1} className="flex-1 overflow-y-auto p-4 sm:p-6">
          <Suspense fallback={<PageFallback />}>
            <Switch>
              <Route path="/"><Guard perm="dashboard.read"><DashboardPage /></Guard></Route>
              <Route path="/operations-inbox">
                <Guard perm="dashboard.read"><OperationsInboxPage /></Guard>
              </Route>
              <Route path="/users">
                <Guard perm="users.read"><UsersPage /></Guard>
              </Route>
              <Route path="/users/:id/activity">
                <Guard perm="users.read"><UserActivityPage key={search} /></Guard>
              </Route>
              <Route path="/inactive-accounts">
                <Guard perm="users.read"><InactiveAccountsPage /></Guard>
              </Route>
              <Route path="/providers">
                <Guard perm="users.read"><ProvidersPage key={search} /></Guard>
              </Route>
              <Route path="/bookings">
                <Guard perm="operations.read"><BookingsPage key={search} /></Guard>
              </Route>
              <Route path="/negotiations">
                <Guard perm="operations.read"><NegotiationsPage key={search} /></Guard>
              </Route>
              <Route path="/verification">
                <Guard perm="verification.read"><VerificationPage key={search} /></Guard>
              </Route>
              <Route path="/document-renewals">
                <Guard perm="verification.read"><DocumentRenewalsPage /></Guard>
              </Route>
              <Route path="/finance">
                <Guard perm="finance.read"><FinancePage /></Guard>
              </Route>
              <Route path="/commission">
                <Guard perm="finance.read"><CommissionPaymentsPage /></Guard>
              </Route>
              <Route path="/withdrawals">
                <Guard perm="finance.read"><WithdrawalsPage key={search} /></Guard>
              </Route>
              <Route path="/refunds">
                <Guard perm="finance.read"><RefundsPage key={search} /></Guard>
              </Route>
              <Route path="/requests">
                <Guard perm="operations.read"><RequestsPage /></Guard>
              </Route>
              <Route path="/broadcasts">
                <Guard perm="broadcasts.read"><BroadcastsPage /></Guard>
              </Route>
              <Route path="/complaints">
                <Guard perm="complaints.read"><ComplaintsPage key={search} /></Guard>
              </Route>
              <Route path="/chat-moderation">
                <Guard perm="complaints.read"><ChatModerationPage /></Guard>
              </Route>
              <Route path="/reviews">
                <Guard perm="complaints.read"><ReviewsPage /></Guard>
              </Route>
              <Route path="/marketing">
                <Guard perm="marketing.read"><MarketingPage /></Guard>
              </Route>
              <Route path="/faqs">
                <Guard perm="marketing.read"><FaqsPage /></Guard>
              </Route>
              <Route path="/promotions">
                <Guard perm="promotions.read"><PromotionsPage key={search} /></Guard>
              </Route>
              <Route path="/reports">
                <Guard perm="reports.read"><ReportsPage /></Guard>
              </Route>
              <Route path="/audit-log">
                <Guard perm="audit.read"><AuditLogPage /></Guard>
              </Route>
              <Route path="/categories"><Guard perm="marketing.read"><CategoriesPage /></Guard></Route>
              <Route path="/service-areas"><Guard perm="settings.read"><ServiceAreasPage /></Guard></Route>
              <Route path="/payment-accounts">
                <Guard perm="finance.read"><PaymentAccountsPage /></Guard>
              </Route>
              <Route path="/plans">
                <GuardAny perms={["finance.read", "settings.read"]}><SubscriptionPlansPage /></GuardAny>
              </Route>
              <Route path="/admin-users">
                <SuperAdminGuard><AdminUsersPage /></SuperAdminGuard>
              </Route>
              <Route path="/blacklist">
                <SuperAdminGuard><BlacklistPage /></SuperAdminGuard>
              </Route>
              <Route path="/settings"><Guard perm="settings.read"><SettingsPage /></Guard></Route>
              <Route path="/policies"><Guard perm="settings.read"><PolicyGovernancePage /></Guard></Route>
              <Route path="/live-jobs">
                <Guard perm="operations.read"><LiveJobsPage /></Guard>
              </Route>
              <Route path="/reported-issues">
                <Guard perm="support.read"><ReportedIssuesPage /></Guard>
              </Route>
              <Route path="/rate-requests">
                <Guard perm="verification.read"><RateRequestsPage /></Guard>
              </Route>
              <Route path="/emergency-contacts"><Guard perm="settings.read"><EmergencyContactsPage /></Guard></Route>
              <Route path="/push-notifications"><GuardAny perms={["notifications.read", "notifications.write"]}><PushNotificationsPage /></GuardAny></Route>
              <Route path="/notification-templates"><Guard perm="settings.read"><NotificationTemplatesPage /></Guard></Route>
              <Route path="/email-center"><Guard perm="notifications.read"><EmailCenterPage /></Guard></Route>
              <Route path="/login-history">
                <Guard perm="audit.read"><LoginHistoryPage /></Guard>
              </Route>
              <Route path="/invoices">
                <Guard perm="finance.read"><InvoicesPage key={search} /></Guard>
              </Route>
              <Route path="/leads">
                <Guard perm="users.read"><LeadsPage /></Guard>
              </Route>
              <Route>
                <div className="flex min-h-[60vh] flex-col items-center justify-center text-center">
                  <h2 className="text-lg font-semibold text-slate-700">Page not found</h2>
                  <p className="mt-1 text-sm text-slate-400">The requested admin page does not exist or is no longer available.</p>
                </div>
              </Route>
            </Switch>
          </Suspense>
        </main>
      </div>
    </div>
  );
  return <AdminSessionContext.Provider value={session}><AdminPermissionContext.Provider value={admin}>{shell}</AdminPermissionContext.Provider></AdminSessionContext.Provider>;
}

function App() {
  const base = import.meta.env.BASE_URL.replace(/\/$/, "");
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <WouterRouter base={base}>
          <AppShell />
        </WouterRouter>
        <Toaster />
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export default App;
