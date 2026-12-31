/* App-wide state: session, language, theme, global date/account filters, privacy blur. */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { addMonths, isoDate, monthBounds } from "./format";
import { readPref, writePref } from "./utils";

export type Lang = "en" | "zh";
export type Theme = "light" | "dark" | "system";
export type Preset = "this_month" | "last_month" | "last_3" | "last_6" | "ytd" | "last_12" | "this_year" | "last_year" | "custom";

export interface Session {
  authenticated: true;
  locked: boolean;
  environment: "personal" | "demo";
  demo: boolean;
  version: string;
  onboarding: { completed?: boolean; demo?: boolean } & Record<string, unknown>;
  language: Lang;
  theme: Theme;
  lock_configured: boolean;
  privacy: Record<string, unknown>;
}

/** What /api/session returns before a passkey sign-in. */
export interface SignedOut {
  authenticated: false;
  passkey_registered: boolean;
}

export interface Filters {
  preset: Preset;
  start: string;
  end: string;
  accounts: number[];
}

export function presetRange(p: Preset, today = new Date()): [string, string] {
  const [ms, me] = monthBounds(today);
  switch (p) {
    case "this_month":
      return [ms, me];
    case "last_month":
      return monthBounds(addMonths(today, -1));
    case "last_3":
      return [monthBounds(addMonths(today, -2))[0], me];
    case "last_6":
      return [monthBounds(addMonths(today, -5))[0], me];
    case "last_12":
      return [monthBounds(addMonths(today, -11))[0], me];
    case "ytd":
      return [`${today.getFullYear()}-01-01`, isoDate(today)];
    case "this_year":
      return [`${today.getFullYear()}-01-01`, `${today.getFullYear()}-12-31`];
    case "last_year":
      return [`${today.getFullYear() - 1}-01-01`, `${today.getFullYear() - 1}-12-31`];
    default:
      return [ms, me];
  }
}

interface Ctx {
  session: Session | null;
  setSession: (s: Session | null) => void;
  lang: Lang;
  setLang: (l: Lang) => void;
  theme: Theme;
  setTheme: (t: Theme) => void;
  resolvedTheme: "light" | "dark";
  filters: Filters;
  setFilters: (f: Partial<Filters>) => void;
  setPreset: (p: Preset) => void;
  privacy: boolean;
  setPrivacy: (b: boolean) => void;
  sidebarCollapsed: boolean;
  setSidebarCollapsed: (b: boolean) => void;
  locked: boolean;
  setLocked: (b: boolean) => void;
}

const AppCtx = createContext<Ctx | null>(null);

function systemDark() {
  return typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: dark)").matches;
}

function restoreFilters(key: string): Filters {
  const saved = readPref<Filters | null>(key, null);
  if (saved && Array.isArray(saved.accounts)) {
    if (saved.preset === "custom" && saved.start && saved.end && saved.start <= saved.end) return saved;
    const [start, end] = presetRange(saved.preset);
    return { ...saved, start, end };
  }
  const [start, end] = presetRange("this_month");
  return { preset: "this_month", start, end, accounts: [] };
}

export function AppProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [lang, setLangState] = useState<Lang>(readPref<Lang>("lang", navigator.language?.startsWith("zh") ? "zh" : "en"));
  const [theme, setThemeState] = useState<Theme>(readPref<Theme>("theme", "system"));
  const [sysDark, setSysDark] = useState(systemDark());
  const [privacy, setPrivacyState] = useState<boolean>(readPref("privacy", false));
  const [sidebarCollapsed, setCollapsed] = useState<boolean>(readPref("sidebar", false));
  const [locked, setLocked] = useState(false);
  const ledger = session?.environment ?? "personal";
  const [savedFilters, setFiltersState] = useState(() => ({
    personal: restoreFilters("filters"),
    demo: restoreFilters("filters.demo"),
  }));
  const filters = savedFilters[ledger];

  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const fn = () => setSysDark(mq.matches);
    mq.addEventListener("change", fn);
    return () => mq.removeEventListener("change", fn);
  }, []);

  const resolvedTheme = theme === "system" ? (sysDark ? "dark" : "light") : theme;
  useEffect(() => {
    document.documentElement.classList.toggle("dark", resolvedTheme === "dark");
  }, [resolvedTheme]);
  useEffect(() => {
    document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
  }, [lang]);
  useEffect(() => {
    document.documentElement.classList.toggle("privacy-blur", privacy);
  }, [privacy]);

  const setLang = useCallback((l: Lang) => {
    setLangState(l);
    writePref("lang", l);
  }, []);
  const setTheme = useCallback((t: Theme) => {
    setThemeState(t);
    writePref("theme", t);
  }, []);
  const setPrivacy = useCallback((b: boolean) => {
    setPrivacyState(b);
    writePref("privacy", b);
  }, []);
  const setSidebarCollapsed = useCallback((b: boolean) => {
    setCollapsed(b);
    writePref("sidebar", b);
  }, []);
  const setFilters = useCallback((f: Partial<Filters>) => {
    setFiltersState((prev) => {
      const next = { ...prev[ledger], ...f };
      writePref(ledger === "demo" ? "filters.demo" : "filters", next);
      return { ...prev, [ledger]: next };
    });
  }, [ledger]);
  const setPreset = useCallback(
    (p: Preset) => {
      if (p === "custom") return setFilters({ preset: p });
      const [s, e] = presetRange(p);
      setFilters({ preset: p, start: s, end: e });
    },
    [setFilters],
  );

  const value = useMemo(
    () => ({
      session, setSession, lang, setLang, theme, setTheme, resolvedTheme, filters, setFilters, setPreset,
      privacy, setPrivacy, sidebarCollapsed, setSidebarCollapsed, locked, setLocked,
    }),
    [session, lang, setLang, theme, setTheme, resolvedTheme, filters, setFilters, setPreset, privacy, setPrivacy,
      sidebarCollapsed, setSidebarCollapsed, locked],
  );
  return <AppCtx.Provider value={value}>{children}</AppCtx.Provider>;
}

export function useApp() {
  const c = useContext(AppCtx);
  if (!c) throw new Error("useApp outside provider");
  return c;
}

/** Bilingual string helper: t("Spending", "支出"). Keeps UI text next to the code that uses it. */
export function useT() {
  const { lang } = useApp();
  return useCallback((en: string, zh: string) => (lang === "zh" ? zh : en), [lang]);
}

/** Global filter -> API query params. */
export function useFilterParams(extra?: Record<string, unknown>) {
  const { filters } = useApp();
  return useMemo(
    () => ({ start: filters.start, end: filters.end, accounts: filters.accounts.length ? filters.accounts : undefined, ...(extra || {}) }),
    [filters, extra],
  );
}
