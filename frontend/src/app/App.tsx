/* Root: session bootstrap, lock screen, onboarding, routes. */
import { QueryClient, QueryClientProvider, useQueryClient } from "@tanstack/react-query";
import { Lock, ShieldCheck } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { BrowserRouter, Route, Routes } from "react-router";
import { Toaster } from "sonner";
import { ErrorState, LoadingBlock } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Card, Input } from "@/components/ui/core";
import { ConfirmProvider, TooltipProvider } from "@/components/ui/overlays";
import { api, setLockHandler, setToken } from "@/lib/api";
import { AppProvider, useApp, useT, type Session } from "@/lib/store";
import { Onboarding } from "./Onboarding";
import { Shell } from "./Shell";

const Dashboard = lazy(() => import("@/pages/Dashboard"));
const Transactions = lazy(() => import("@/pages/Transactions"));
const ImportPage = lazy(() => import("@/pages/Import"));
const Review = lazy(() => import("@/pages/Review"));
const Spending = lazy(() => import("@/pages/Spending"));
const Income = lazy(() => import("@/pages/Income"));
const CashFlow = lazy(() => import("@/pages/CashFlow"));
const Budgets = lazy(() => import("@/pages/Budgets"));
const Recurring = lazy(() => import("@/pages/Recurring"));
const Reports = lazy(() => import("@/pages/Reports"));
const Accounts = lazy(() => import("@/pages/Accounts"));
const Cards = lazy(() => import("@/pages/Cards"));
const NetWorth = lazy(() => import("@/pages/NetWorth"));
const Investments = lazy(() => import("@/pages/Investments"));
const Goals = lazy(() => import("@/pages/Goals"));
const Assistant = lazy(() => import("@/pages/Assistant"));
const Insights = lazy(() => import("@/pages/Insights"));
const Categories = lazy(() => import("@/pages/Categories"));
const History = lazy(() => import("@/pages/History"));
const DataPage = lazy(() => import("@/pages/Data"));
const AISettings = lazy(() => import("@/pages/AISettings"));
const Settings = lazy(() => import("@/pages/Settings"));
const NotFound = lazy(() => import("@/pages/NotFound"));

const qc = new QueryClient({
  defaultOptions: {
    queries: { retry: (n, e: any) => n < 1 && e?.status !== 423 && e?.status !== 404, refetchOnWindowFocus: false, staleTime: 15_000 },
  },
});

export default function App() {
  return (
    <AppProvider>
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <ConfirmProvider>
            <BrowserRouter>
              <Root />
            </BrowserRouter>
            <ThemedToaster />
          </ConfirmProvider>
        </TooltipProvider>
      </QueryClientProvider>
    </AppProvider>
  );
}

function ThemedToaster() {
  const { resolvedTheme } = useApp();
  return <Toaster theme={resolvedTheme} position="bottom-right" richColors closeButton toastOptions={{ style: { fontSize: 13 } }} />;
}

function Root() {
  const { session, setSession, locked, setLocked, setLang, setTheme } = useApp();
  const [error, setError] = useState<unknown>(null);
  const qcl = useQueryClient();
  const load = useCallback(async () => {
    try {
      const s = await api.get<Session>("/api/session");
      setToken(s.token);
      setSession(s);
      setLocked(s.locked);
      setError(null);
    } catch (e) {
      setError(e);
    }
  }, [setSession, setLocked]);

  useEffect(() => {
    setLockHandler(() => setLocked(true));
    load();
  }, [load, setLocked]);

  // Throttled activity ping keeps the optional inactivity lock from firing while the user is working.
  const last = useRef(0);
  useEffect(() => {
    if (!session?.lock_configured) return;
    const fn = () => {
      const now = Date.now();
      if (now - last.current > 60_000 && !locked) {
        last.current = now;
        api.post("/api/activity").catch(() => undefined);
      }
    };
    window.addEventListener("pointerdown", fn);
    window.addEventListener("keydown", fn);
    const poll = setInterval(async () => {
      try {
        const s = await api.get<Session>("/api/session");
        if (s.locked) setLocked(true);
      } catch { /* ignore */ }
    }, 30_000);
    return () => {
      window.removeEventListener("pointerdown", fn);
      window.removeEventListener("keydown", fn);
      clearInterval(poll);
    };
  }, [session?.lock_configured, locked, setLocked]);

  if (error) return <div className="flex h-full items-center justify-center"><ErrorState error={error} onRetry={load} /></div>;
  if (!session) return <Splash />;
  if (locked) return <LockScreen onUnlocked={() => { setLocked(false); qcl.invalidateQueries(); }} />;
  if (!session.onboarding?.completed && session.environment === "personal") {
    return <Onboarding onDone={async () => { await load(); }} setLang={setLang} setTheme={setTheme} />;
  }
  return (
    <Shell>
      <Suspense fallback={<LoadingBlock h={420} />}>
        <Routes>
          <Route path="/" element={<Dashboard />} />
          <Route path="/transactions" element={<Transactions />} />
          <Route path="/import" element={<ImportPage />} />
          <Route path="/review" element={<Review />} />
          <Route path="/analytics/spending" element={<Spending />} />
          <Route path="/analytics/income" element={<Income />} />
          <Route path="/analytics/cashflow" element={<CashFlow />} />
          <Route path="/budgets" element={<Budgets />} />
          <Route path="/recurring" element={<Recurring />} />
          <Route path="/reports" element={<Reports />} />
          <Route path="/cards" element={<Cards />} />
          <Route path="/accounts" element={<Accounts />} />
          <Route path="/networth" element={<NetWorth />} />
          <Route path="/investments" element={<Investments />} />
          <Route path="/goals" element={<Goals />} />
          <Route path="/assistant" element={<Assistant />} />
          <Route path="/insights" element={<Insights />} />
          <Route path="/categories" element={<Categories />} />
          <Route path="/history" element={<History />} />
          <Route path="/data" element={<DataPage />} />
          <Route path="/settings/ai" element={<AISettings />} />
          <Route path="/settings" element={<Settings />} />
          <Route path="*" element={<NotFound />} />
        </Routes>
      </Suspense>
    </Shell>
  );
}

function Splash() {
  return (
    <div className="flex h-full items-center justify-center">
      <div className="flex flex-col items-center gap-3 text-fg-3">
        <div className="size-8 animate-spin rounded-full border-2 border-border border-t-primary" />
        <span className="text-[13px]">Finance Manager</span>
      </div>
    </div>
  );
}

function LockScreen({ onUnlocked }: { onUnlocked: () => void }) {
  const t = useT();
  const [pw, setPw] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr("");
    try {
      await api.post("/api/unlock", { password: pw });
      setPw("");
      onUnlocked();
    } catch (x: any) {
      setErr(x?.status === 401 ? t("Incorrect password", "密码不正确") : x?.message || "Error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex h-full items-center justify-center bg-bg p-4">
      <Card className="w-full max-w-[380px] p-6">
        <div className="mb-4 flex size-11 items-center justify-center rounded-lg bg-primary-soft text-primary"><Lock className="size-5" /></div>
        <h1 className="text-lg font-semibold">{t("Finance Manager is locked", "财务管家已锁定")}</h1>
        <p className="mt-1 text-[13px] text-fg-3">{t("Enter your app password to continue. Your data stays encrypted on this computer.", "输入应用密码以继续。您的数据在本机加密存储。")}</p>
        <form onSubmit={submit} className="mt-4 space-y-3">
          <Input type="password" autoFocus value={pw} onChange={(e) => setPw(e.target.value)} placeholder={t("Password", "密码")} aria-label={t("Password", "密码")} autoComplete="current-password" />
          {err && <p className="text-[13px] text-danger" role="alert">{err}</p>}
          <Button type="submit" variant="primary" className="w-full" loading={busy} disabled={!pw}>{t("Unlock", "解锁")}</Button>
        </form>
        <p className="mt-4 flex items-center gap-1.5 text-[11.5px] text-fg-3"><ShieldCheck className="size-3.5" />{t("Forgot it? Disable the lock by restoring a backup — passwords cannot be recovered.", "忘记密码？可通过恢复备份解除锁定 — 密码无法找回。")}</p>
      </Card>
    </div>
  );
}
