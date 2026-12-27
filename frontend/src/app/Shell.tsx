/* Application frame: collapsible sidebar, top bar (global filters, search, theme, language, privacy, lock). */
import { useQuery } from "@tanstack/react-query";
import {
  CalendarDays, ChevronDown, ChevronsLeft, ChevronsRight, Eye, EyeOff, FlaskConical, Languages, Lock, Menu as MenuIcon, Monitor,
  Moon, Search, Sun, Upload, X,
} from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Link, NavLink, useLocation, useNavigate } from "react-router";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Combobox, Segmented } from "@/components/ui/controls";
import { Input, Kbd } from "@/components/ui/core";
import { Menu, Popover, Tip } from "@/components/ui/overlays";
import { api } from "@/lib/api";
import { fmtDate } from "@/lib/format";
import { useAccountOptions, useReviewCount } from "@/lib/queries";
import { ModelChip } from "@/components/Subscription";
import { useApp, useT, type Preset } from "@/lib/store";
import { cn, readPref, writePref } from "@/lib/utils";
import { CommandPalette } from "./CommandPalette";
import { ALL_NAV, NAV, TABS } from "./nav";

export function Shell({ children }: { children: ReactNode }) {
  const { sidebarCollapsed, setSidebarCollapsed, session } = useApp();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const loc = useLocation();
  useEffect(() => { setMobileOpen(false); document.getElementById("main")?.scrollTo(0, 0); }, [loc.pathname]);
  useEffect(() => {
    const fn = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", fn);
    return () => window.removeEventListener("keydown", fn);
  }, []);

  return (
    <div className="flex h-full min-h-0">
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:left-2 focus:top-2 focus:z-[100] focus:rounded focus:bg-surface focus:px-3 focus:py-2">Skip to content</a>
      <aside className={cn("hidden shrink-0 p-2 pr-0 transition-[width] duration-200 lg:flex", sidebarCollapsed ? "w-[76px]" : "w-[248px]")}>
        <div className="glass-card flex min-h-0 w-full flex-col rounded-[22px]">
          <Sidebar collapsed={sidebarCollapsed} onToggle={() => setSidebarCollapsed(!sidebarCollapsed)} />
        </div>
      </aside>
      {mobileOpen && (
        <div className="fixed inset-0 z-50 lg:hidden">
          <div className="anim-fade absolute inset-0 bg-black/30 backdrop-blur-[3px]" onClick={() => setMobileOpen(false)} />
          <aside className="anim-slide glass-pop absolute inset-y-2 left-2 flex w-[272px] flex-col rounded-[22px]">
            <Sidebar collapsed={false} onClose={() => setMobileOpen(false)} />
          </aside>
        </div>
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        <TopBar onMenu={() => setMobileOpen(true)} onSearch={() => setPaletteOpen(true)} />
        {session?.demo && (
          <div className="mx-3 mb-1 flex items-center justify-center gap-2 rounded-[12px] bg-info-soft/80 px-4 py-1.5 text-[12.5px] text-info md:mx-5">
            <FlaskConical className="size-3.5" />
            <DemoBannerText />
          </div>
        )}
        <main id="main" className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto w-full max-w-[1400px] px-4 pb-28 pt-3 md:px-6 lg:px-8 lg:pb-10">{children}</div>
        </main>
      </div>
      <TabBar onMore={() => setMobileOpen(true)} />
      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} />
    </div>
  );
}

function DemoBannerText() {
  const t = useT();
  const nav = useNavigate();
  const exit = async () => {
    await api.post("/api/demo/exit");
    window.location.assign("/");
  };
  return (
    <span>
      {t("Demo mode: synthetic data only. Your personal data is untouched.", "演示模式：仅含合成数据，您的个人数据不受影响。")}{" "}
      <button className="font-semibold underline underline-offset-2" onClick={exit}>{t("Exit demo", "退出演示")}</button>
      <span className="mx-1.5 opacity-50">|</span>
      <button className="underline underline-offset-2" onClick={() => nav("/settings#demo")}>{t("Manage", "管理")}</button>
    </span>
  );
}

function Logo({ collapsed }: { collapsed: boolean }) {
  const t = useT();
  return (
    <Link to="/" className="flex items-center gap-2.5 rounded-[12px] px-1 py-1 outline-none">
      <svg viewBox="0 0 32 32" className="size-8 shrink-0" aria-hidden>
        <defs>
          <linearGradient id="lg-a" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#3b8cff" /><stop offset="1" stopColor="#0058d6" /></linearGradient>
        </defs>
        <rect width="32" height="32" rx="9" fill="url(#lg-a)" />
        <rect x="7" y="17" width="4" height="7" rx="1.6" fill="#fff" opacity=".75" />
        <rect x="14" y="12" width="4" height="12" rx="1.6" fill="#fff" opacity=".9" />
        <rect x="21" y="8" width="4" height="16" rx="1.6" fill="#fff" />
      </svg>
      {!collapsed && (
        <span className="leading-tight">
          <span className="block text-[14.5px] font-semibold tracking-[-0.02em] text-sidebar-text-strong">{t("Finance Manager", "财务管家")}</span>
          <span className="block text-[11.5px] text-sidebar-text">{t("On this computer only", "仅保存在本机")}</span>
        </span>
      )}
    </Link>
  );
}

function Sidebar({ collapsed, onToggle, onClose }: { collapsed: boolean; onToggle?: () => void; onClose?: () => void }) {
  const { lang } = useApp();
  const t = useT();
  const review = useReviewCount();
  const loc = useLocation();
  const [folded, setFolded] = useState<Record<string, boolean>>(() => readPref("nav.folded", { "Plan & analyse": true, Manage: true }));
  const toggleGroup = (key: string) => setFolded((f) => { const n = { ...f, [key]: !f[key] }; writePref("nav.folded", n); return n; });
  const isActive = (path: string) => path === "/" ? loc.pathname === "/" : path === "/settings" ? loc.pathname === "/settings" : loc.pathname.startsWith(path);
  return (
    <>
      <div className={cn("flex h-16 shrink-0 items-center", collapsed ? "justify-center px-2" : "justify-between px-4")}>
        <Logo collapsed={collapsed} />
        {onClose && <button aria-label={t("Close menu", "关闭菜单")} className="rounded-full p-1.5 text-sidebar-text hover:bg-sidebar-active" onClick={onClose}><X className="size-4" /></button>}
      </div>
      <nav className="min-h-0 flex-1 overflow-y-auto px-2.5 pb-3" aria-label={t("Main navigation", "主导航")}>
        {NAV.map((g, gi) => {
          const containsActive = g.items.some((it) => isActive(it.path));
          const open = !g.collapsible || collapsed || !folded[g.en] || containsActive;
          return (
            <div key={g.en} className={cn(gi > 0 && "mt-4")}>
              {!collapsed ? (
                g.collapsible ? (
                  <button onClick={() => toggleGroup(g.en)} aria-expanded={open}
                    className="flex w-full items-center gap-1 rounded-[8px] px-2.5 pb-1 pt-0.5 text-left text-[12px] font-semibold text-sidebar-text hover:text-sidebar-text-strong">
                    {lang === "zh" ? g.zh : g.en}
                    <ChevronDown className={cn("ml-auto size-3.5 transition-transform", !open && "-rotate-90")} />
                  </button>
                ) : <div className="px-2.5 pb-1 text-[12px] font-semibold text-sidebar-text">{lang === "zh" ? g.zh : g.en}</div>
              ) : gi > 0 ? <div className="mx-4 mb-3 h-px bg-[var(--glass-edge)]" /> : null}
              {open && <div className="space-y-0.5">{g.items.map((it) => {
                const label = lang === "zh" ? it.zh : it.en;
                const count = it.badge === "review" ? review.data?.open ?? 0 : 0;
                const link = (
                  <NavLink key={it.path} to={it.path} end={it.path === "/" || it.path === "/settings"}
                    className={({ isActive: a }) => cn(
                      "group relative flex h-9 items-center gap-3 rounded-[10px] text-[13.5px] font-medium transition-colors",
                      collapsed ? "mx-auto w-11 justify-center px-0" : "px-2.5",
                      a ? "bg-sidebar-active text-primary" : "text-sidebar-text-strong/85 hover:bg-[rgb(118_118_128/0.1)]",
                    )}>
                    {({ isActive: a }) => (
                      <>
                        <it.icon className={cn("size-[18px] shrink-0", a ? "text-primary" : "text-sidebar-text")} strokeWidth={1.9} />
                        {!collapsed && <span className="truncate">{label}</span>}
                        {count > 0 && (
                          collapsed ? <span className="absolute right-1.5 top-1.5 size-2 rounded-full bg-[#ff9f0a] ring-2 ring-[var(--glass-strong)]" />
                            : <span className="ml-auto min-w-5 rounded-full bg-[#ff9f0a] px-1.5 text-center text-[11px] font-semibold leading-5 text-white num">{count}</span>
                        )}
                      </>
                    )}
                  </NavLink>
                );
                return collapsed ? <Tip key={it.path} content={label} side="right">{link}</Tip> : link;
              })}</div>}
            </div>
          );
        })}
      </nav>
      {onToggle && (
        <div className="p-2.5">
          <button onClick={onToggle} aria-label={collapsed ? t("Expand sidebar", "展开侧栏") : t("Collapse sidebar", "收起侧栏")}
            className={cn("flex h-8 w-full items-center gap-2 rounded-[10px] text-[12.5px] text-sidebar-text hover:bg-[rgb(118_118_128/0.1)]", collapsed ? "justify-center" : "px-2.5")}>
            {collapsed ? <ChevronsRight className="size-4" /> : <><ChevronsLeft className="size-4" />{t("Collapse", "收起")}</>}
          </button>
        </div>
      )}
    </>
  );
}

/** Phone navigation: the four places people go most, and the full menu behind "More". */
function TabBar({ onMore }: { onMore: () => void }) {
  const { lang } = useApp();
  const t = useT();
  const review = useReviewCount();
  const items = TABS.map((p) => ALL_NAV.find((n) => n.path === p)!);
  return (
    <nav aria-label={t("Quick navigation", "快捷导航")}
      className="tabbar glass-pop fixed inset-x-3 bottom-3 z-40 flex h-16 items-stretch justify-around rounded-[22px] px-1 lg:hidden">
      {items.map((it) => (
        <NavLink key={it.path} to={it.path} end={it.path === "/"}
          className={({ isActive }) => cn("flex flex-1 flex-col items-center justify-center gap-0.5 rounded-[16px] text-[11px] font-medium",
            isActive ? "text-primary" : "text-fg-3")}>
          <it.icon className="size-[22px]" strokeWidth={1.9} />
          <span className="max-w-full truncate px-1">{lang === "zh" ? it.zh : it.en.split(" ")[0]}</span>
        </NavLink>
      ))}
      <button onClick={onMore} className="relative flex flex-1 flex-col items-center justify-center gap-0.5 text-[11px] font-medium text-fg-3">
        <MenuIcon className="size-[22px]" strokeWidth={1.9} />
        {t("More", "更多")}
        {(review.data?.open ?? 0) > 0 && <span className="absolute right-[30%] top-2.5 size-2 rounded-full bg-[#ff9f0a]" />}
      </button>
    </nav>
  );
}

const PRESETS: { v: Preset; en: string; zh: string }[] = [
  { v: "this_month", en: "This month", zh: "本月" },
  { v: "last_month", en: "Last month", zh: "上月" },
  { v: "last_3", en: "Last 3 months", zh: "近 3 个月" },
  { v: "last_6", en: "Last 6 months", zh: "近 6 个月" },
  { v: "last_12", en: "Last 12 months", zh: "近 12 个月" },
  { v: "ytd", en: "Year to date", zh: "年初至今" },
  { v: "last_year", en: "Last year", zh: "去年" },
];

export function DateRangeFilter({ compact }: { compact?: boolean }) {
  const { filters, setPreset, setFilters, lang } = useApp();
  const t = useT();
  const [open, setOpen] = useState(false);
  const [s, setS] = useState(filters.start);
  const [e, setE] = useState(filters.end);
  useEffect(() => { setS(filters.start); setE(filters.end); }, [filters.start, filters.end]);
  const label = filters.preset === "custom"
    ? `${fmtDate(filters.start, lang, false)} – ${fmtDate(filters.end, lang)}`
    : PRESETS.find((p) => p.v === filters.preset)?.[lang] ?? "";
  return (
    <Popover open={open} onOpenChange={setOpen} align="end" className="w-[300px]"
      trigger={
        <Button variant="outline" size="sm" className="max-w-[260px]" aria-label={t("Date range", "日期范围")}>
          <CalendarDays className="text-fg-3" />
          <span className="truncate">{label}</span>
          {!compact && filters.preset !== "custom" && <span className="hidden text-fg-3 xl:inline num">· {fmtDate(filters.start, lang, false)} – {fmtDate(filters.end, lang, false)}</span>}
          <ChevronDown className="text-fg-3" />
        </Button>
      }>
      <div className="grid grid-cols-2 gap-1">
        {PRESETS.map((p) => (
          <button key={p.v} onClick={() => { setPreset(p.v); setOpen(false); }}
            className={cn("rounded-[8px] px-2 py-1.5 text-left text-[13px] hover:bg-[rgb(118_118_128/0.12)]", filters.preset === p.v && "bg-primary text-primary-fg hover:bg-primary")}>
            {p[lang]}
          </button>
        ))}
      </div>
      <div className="mt-3 border-t border-border pt-3">
        <p className="mb-2 text-xs font-medium text-fg-3">{t("Custom range", "自定义范围")}</p>
        <div className="flex items-center gap-2">
          <Input type="date" value={s} onChange={(x) => setS(x.target.value)} className="h-8 text-[13px]" aria-label={t("Start date", "开始日期")} />
          <span className="text-fg-3">–</span>
          <Input type="date" value={e} onChange={(x) => setE(x.target.value)} className="h-8 text-[13px]" aria-label={t("End date", "结束日期")} />
        </div>
        <Button size="sm" variant="primary" className="mt-2 w-full" disabled={!s || !e || s > e}
          onClick={() => { setFilters({ preset: "custom", start: s, end: e }); setOpen(false); }}>
          {t("Apply", "应用")}
        </Button>
      </div>
    </Popover>
  );
}

export function AccountFilter() {
  const { filters, setFilters } = useApp();
  const t = useT();
  const opts = useAccountOptions();
  return (
    <div className="w-[170px]">
      <Combobox multiple size="sm" ariaLabel={t("Accounts filter", "账户筛选")} options={opts} value={filters.accounts.map(String)}
        onChange={(v: string[]) => setFilters({ accounts: v.map(Number) })} placeholder={t("All accounts", "全部账户")}
        searchPlaceholder={t("Search accounts…", "搜索账户…")} />
    </div>
  );
}

function TopBar({ onMenu, onSearch }: { onMenu: () => void; onSearch: () => void }) {
  const { theme, setTheme, lang, setLang, privacy, setPrivacy, session, setLocked } = useApp();
  const t = useT();
  const nav = useNavigate();
  const jobs = useQuery({ queryKey: ["jobs-active"], queryFn: () => api.get<any[]>("/api/imports/jobs", { active: true }), refetchInterval: 4000 });
  const running = (jobs.data || []).filter((j) => j.status === "queued" || j.status === "running").length;
  const waiting = (jobs.data || []).filter((j) => j.status === "awaiting_password" || j.status === "awaiting_input").length;
  const lockNow = async () => {
    if (!session?.lock_configured) {
      toast.info(t("Set an app lock password in Settings → Privacy first.", "请先在 设置 → 隐私 中设置应用锁密码。"));
      nav("/settings#privacy");
      return;
    }
    await api.post("/api/lock");
    setLocked(true);
  };
  return (
    <header className="flex h-16 shrink-0 items-center gap-2 px-3 md:px-5">
      <Button variant="ghost" size="icon" className="lg:hidden" onClick={onMenu} aria-label={t("Open menu", "打开菜单")}><MenuIcon /></Button>
      <button onClick={onSearch}
        className="glass-card flex h-9 w-full max-w-[300px] items-center gap-2 rounded-full px-3.5 text-[13px] text-fg-3 hover:text-fg-2">
        <Search className="size-4" />
        <span className="truncate">{t("Search or jump to…", "搜索或跳转…")}</span>
        <span className="ml-auto hidden sm:block"><Kbd>Ctrl K</Kbd></span>
      </button>
      <div className="ml-auto flex items-center gap-1">
        <div className="hidden xl:flex"><ModelChip /></div>
        <div className="hidden items-center gap-1.5 2xl:flex">
          <AccountFilter />
          <DateRangeFilter />
        </div>
        {(running > 0 || waiting > 0) && (
          <Tip content={waiting ? t("An import needs your input", "有导入需要您处理") : t("Imports in progress", "正在导入")}>
            <Button variant={waiting ? "soft" : "ghost"} size="sm" onClick={() => nav("/import")} className="num">
              <Upload className={cn(!waiting && "animate-pulse")} />{running + waiting}
            </Button>
          </Tip>
        )}
        <Tip content={t("Import statements", "导入账单")}>
          <Button variant="primary" size="sm" onClick={() => nav("/import")} aria-label={t("Import statements", "导入账单")} className="inline-flex rounded-full px-3.5">
            <Upload /><span className="hidden sm:inline">{t("Import", "导入")}</span>
          </Button>
        </Tip>
        <div className="glass-card ml-1 hidden items-center rounded-full p-0.5 sm:flex">
          <Tip content={privacy ? t("Show amounts", "显示金额") : t("Hide amounts (privacy)", "隐藏金额（隐私）")}>
            <Button variant="ghost" size="icon" className="rounded-full" onClick={() => setPrivacy(!privacy)} aria-pressed={privacy} aria-label={t("Privacy mode", "隐私模式")}>
              {privacy ? <EyeOff /> : <Eye />}
            </Button>
          </Tip>
          <Menu label={t("Theme", "主题")} trigger={<Button variant="ghost" size="icon" className="rounded-full" aria-label={t("Theme", "主题")}>{theme === "dark" ? <Moon /> : theme === "light" ? <Sun /> : <Monitor />}</Button>}
            items={[
              { label: t("Light", "浅色"), icon: <Sun />, onSelect: () => setTheme("light") },
              { label: t("Dark", "深色"), icon: <Moon />, onSelect: () => setTheme("dark") },
              { label: t("System", "跟随系统"), icon: <Monitor />, onSelect: () => setTheme("system") },
            ]} />
          <Tip content={lang === "zh" ? "Switch to English" : "切换到中文"}>
            <Button variant="ghost" size="icon" className="rounded-full" onClick={() => setLang(lang === "zh" ? "en" : "zh")} aria-label="Language">
              <Languages />
            </Button>
          </Tip>
          <Tip content={t("Lock now", "立即锁定")}>
            <Button variant="ghost" size="icon" className="rounded-full" onClick={lockNow} aria-label={t("Lock", "锁定")}><Lock /></Button>
          </Tip>
        </div>
        <Button variant="ghost" size="icon" className="rounded-full sm:hidden" onClick={() => setPrivacy(!privacy)} aria-pressed={privacy} aria-label={t("Privacy mode", "隐私模式")}>
          {privacy ? <EyeOff /> : <Eye />}
        </Button>
      </div>
    </header>
  );
}

/** Filter bar shown on small screens (where the top bar hides global filters). */
export function MobileFilters() {
  return (
    <div className="mb-4 flex flex-wrap items-center gap-2 2xl:hidden">
      <AccountFilter />
      <DateRangeFilter compact />
    </div>
  );
}

export function PeriodSwitch({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const t = useT();
  return (
    <Segmented value={value} onChange={onChange} size="xs"
      options={[{ value: "3", label: "3M" }, { value: "6", label: "6M" }, { value: "12", label: "12M" }, { value: "24", label: t("2Y", "2年") }]} />
  );
}
