/* Application settings: display, privacy and app lock, financial reporting policy, classification, storage and automatic
   backups, dashboard layout. Each section saves only its own keys via PUT /api/settings/{section}. */
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  AlertTriangle, ArrowUpRight, Calculator, Database, Fingerprint, Globe, HardDrive, Info, KeyRound, LayoutDashboard, Lock, LockOpen, Monitor, Moon, Plus,
  RotateCcw, Save, ShieldCheck, Sparkles, Sun, Tags,
} from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { Link, useLocation, useNavigate } from "react-router";
import { toast } from "sonner";
import { ErrorState, LoadingBlock, PageHeader } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Combobox, Segmented, Select, Switch, type Option } from "@/components/ui/controls";
import { Badge, Card, CardHeader, Field, Input } from "@/components/ui/core";
import { Dialog, useConfirm } from "@/components/ui/overlays";
import { api } from "@/lib/api";
import { fmtDate, isoDate } from "@/lib/format";
import { passkeyError, registerPasskey } from "@/lib/passkeys";
import { useAccountOptions, useInvalidateAll, useSettings } from "@/lib/queries";
import { useApp, useT, type Lang, type Session, type Theme } from "@/lib/store";
import { cn } from "@/lib/utils";

type L = [string, string];
type Row = Record<string, any>;

const SECTIONS: { id: string; icon: typeof Globe; l: L }[] = [
  { id: "general", icon: Globe, l: ["General", "常规"] },
  { id: "privacy", icon: ShieldCheck, l: ["Privacy & security", "隐私与安全"] },
  { id: "financial", icon: Calculator, l: ["Financial reporting", "财务口径"] },
  { id: "classification", icon: Tags, l: ["Classification", "自动分类"] },
  { id: "data", icon: HardDrive, l: ["Storage & backups", "存储与备份"] },
  { id: "dashboard", icon: LayoutDashboard, l: ["Dashboard", "仪表盘"] },
];

const ELSEWHERE: { to: string; icon: typeof Globe; l: L }[] = [
  { to: "/settings/ai", icon: Sparkles, l: ["AI providers", "AI 服务"] },
  { to: "/data", icon: Database, l: ["Data management", "数据管理"] },
];

/* ------------------------------------------------------------------ shared pieces */
function useSaveSection(section: string) {
  const t = useT();
  const refresh = useInvalidateAll();
  return useMutation({
    mutationFn: ({ body }: { body: Row; msg?: string }) => api.put(`/api/settings/${section}`, body),
    onSuccess: (_r, v) => {
      toast.success(v.msg || t("Settings saved", "设置已保存"));
      void refresh();
    },
    onError: (e: any) => toast.error(e?.message || String(e)),
  });
}

function Section({ id, icon, title, subtitle, children, footer, actions }: {
  id: string; icon: ReactNode; title: ReactNode; subtitle?: ReactNode; children: ReactNode; footer?: ReactNode; actions?: ReactNode;
}) {
  return (
    <section id={id} className="scroll-mt-4">
      <Card className="min-w-0 overflow-hidden">
        <CardHeader icon={icon} title={title} subtitle={subtitle} actions={actions} className="border-b border-border pb-3" />
        <div className="divide-y divide-border px-4">{children}</div>
        {footer}
      </Card>
    </section>
  );
}

function SettingRow({ label, hint, children, htmlFor, className }: { label: ReactNode; hint?: ReactNode; children: ReactNode; htmlFor?: string; className?: string }) {
  return (
    <div className={cn("flex flex-col gap-2.5 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-6", className)}>
      <div className="min-w-0 sm:max-w-[56%]">
        {htmlFor ? <label htmlFor={htmlFor} className="text-[13px] font-medium text-fg">{label}</label> : <p className="text-[13px] font-medium text-fg">{label}</p>}
        {hint && <div className="mt-0.5 text-xs leading-relaxed text-fg-3">{hint}</div>}
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-2 sm:shrink-0 sm:justify-end">{children}</div>
    </div>
  );
}

function SaveBar({ dirty, saving, invalid, onSave, onReset, note }: {
  dirty: boolean; saving: boolean; invalid?: boolean; onSave: () => void; onReset: () => void; note?: ReactNode;
}) {
  const t = useT();
  return (
    <div className="flex flex-col gap-2 border-t border-border bg-surface-2/60 px-4 py-2.5 sm:flex-row sm:items-center sm:justify-between">
      <p className={cn("flex items-start gap-1.5 text-xs", dirty ? "font-medium text-warning" : "text-fg-3")}>
        {dirty ? t("Unsaved changes", "有未保存的更改") : note}
      </p>
      <div className="flex shrink-0 justify-end gap-2">
        <Button variant="ghost" size="sm" disabled={!dirty || saving} onClick={onReset}>{t("Discard", "放弃更改")}</Button>
        <Button variant="primary" size="sm" loading={saving} disabled={!dirty || invalid} onClick={onSave}><Save />{t("Save", "保存")}</Button>
      </div>
    </div>
  );
}

function PercentInput({ id, value, onChange, invalid }: { id: string; value: string; onChange: (v: string) => void; invalid?: boolean }) {
  return (
    <div className="relative w-[112px]">
      <Input id={id} type="number" inputMode="numeric" min={0} max={100} step={5} value={value} onChange={(e) => onChange(e.target.value)}
        aria-invalid={invalid || undefined} className={cn("num pr-7 text-right", invalid && "border-danger")} />
      <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-sm text-fg-3">%</span>
    </div>
  );
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/* ================================================================== page */
export default function Settings() {
  const t = useT();
  const { session } = useApp();
  const q = useSettings();
  const loc = useLocation();
  const navigate = useNavigate();
  const [active, setActive] = useState<string>(() => {
    const h = window.location.hash.slice(1);
    return SECTIONS.some((s) => s.id === h) ? h : "general";
  });

  // The demo banner links to /settings#demo; demo controls live in Data Management.
  useEffect(() => {
    if (loc.hash === "#demo") navigate("/data#environment", { replace: true });
  }, [loc.hash, navigate]);

  const loaded = !!q.data;
  useEffect(() => {
    if (!loaded) return;
    const id = loc.hash.slice(1);
    if (SECTIONS.some((s) => s.id === id)) {
      setActive(id);
      requestAnimationFrame(() => document.getElementById(id)?.scrollIntoView({ block: "start" }));
    }
  }, [loaded, loc.hash]);

  // Highlight the section currently in view.
  useEffect(() => {
    if (!loaded || typeof IntersectionObserver === "undefined") return;
    const els = SECTIONS.map((s) => document.getElementById(s.id)).filter((e): e is HTMLElement => !!e);
    const obs = new IntersectionObserver((entries) => {
      const vis = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
      if (vis[0]) setActive(vis[0].target.id);
    }, { rootMargin: "-10% 0px -70% 0px" });
    els.forEach((e) => obs.observe(e));
    return () => obs.disconnect();
  }, [loaded]);

  const go = (id: string) => {
    setActive(id);
    document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
    window.history.replaceState(null, "", `#${id}`);
  };

  const s = q.data;
  const env = session?.environment === "demo" ? t("demo", "演示") : t("personal", "个人");
  return (
    <div>
      <PageHeader title={t("Settings", "应用设置")}
        subtitle={t(`Preferences for the ${env} environment. Each section saves on its own.`, `${env}环境的偏好设置，各分区分别保存。`)} />
      <div className="grid gap-4 lg:grid-cols-[200px_minmax(0,1fr)] lg:gap-6">
        <nav aria-label={t("Settings sections", "设置分区")} className="min-w-0 lg:sticky lg:top-0 lg:self-start">
          <div className="-mx-1 flex gap-1 overflow-x-auto px-1 pb-1 [scrollbar-width:none] lg:mx-0 lg:flex-col lg:overflow-visible lg:px-0 lg:pb-0">
            {SECTIONS.map((sec) => {
              const Icon = sec.icon;
              const on = active === sec.id;
              return (
                <button key={sec.id} type="button" onClick={() => go(sec.id)} aria-current={on ? "true" : undefined}
                  className={cn("flex h-8 shrink-0 items-center gap-2 rounded-md px-2.5 text-left text-[13px] transition-colors",
                    on ? "bg-primary-soft font-medium text-primary-soft-fg" : "text-fg-2 hover:bg-surface-3 hover:text-fg")}>
                  <Icon className={cn("size-4 shrink-0", on ? "text-primary" : "text-fg-3")} />
                  <span className="truncate">{t(sec.l[0], sec.l[1])}</span>
                </button>
              );
            })}
            <span aria-hidden className="mx-1 w-px shrink-0 self-stretch bg-border lg:mx-0 lg:my-2 lg:h-px lg:w-full" />
            {ELSEWHERE.map((e) => {
              const Icon = e.icon;
              return (
                <Link key={e.to} to={e.to} className="flex h-8 shrink-0 items-center gap-2 rounded-md px-2.5 text-[13px] text-fg-2 transition-colors hover:bg-surface-3 hover:text-fg">
                  <Icon className="size-4 shrink-0 text-fg-3" />
                  <span className="truncate">{t(e.l[0], e.l[1])}</span>
                  <ArrowUpRight className="ml-auto size-3.5 shrink-0 text-fg-3" />
                </Link>
              );
            })}
          </div>
        </nav>

        <div className="min-w-0 space-y-4">
          {q.error ? <Card><ErrorState error={q.error} onRetry={() => q.refetch()} /></Card> : !s ? (
            <><LoadingBlock h={240} /><LoadingBlock h={280} /><LoadingBlock h={320} /></>
          ) : (
            <>
              <GeneralSection g={s.general || {}} />
              <PrivacySection p={s.privacy || {}} />
              <FinancialSection key={JSON.stringify(s.financial)} f={s.financial || {}} />
              <ClassificationSection key={JSON.stringify(s.classification)} c={s.classification || {}} />
              <DataSection key={JSON.stringify(s.data)} d={s.data || {}} />
              <DashboardSection d={s.dashboard || {}} />
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/* ================================================================== general */
function GeneralSection({ g }: { g: Row }) {
  const t = useT();
  const { lang, setLang, theme, setTheme } = useApp();
  const save = useSaveSection("general");
  const changeLang = (l: Lang) => {
    if (l === lang) return;
    setLang(l);
    save.mutate({ body: { language: l }, msg: l === "zh" ? "界面语言已切换为简体中文" : "Language set to English" });
  };
  const changeTheme = (th: Theme) => {
    if (th === theme) return;
    setTheme(th);
    save.mutate({ body: { theme: th }, msg: t("Theme updated", "主题已更新") });
  };
  const monthDay = Number(g.financial_month_start_day || 1);
  const regional: [string, ReactNode][] = [
    [t("Base currency", "基准货币"), g.base_currency || "SGD"],
    [t("Time zone", "时区"), g.timezone || "—"],
    [t("Dates", "日期"), fmtDate(isoDate(new Date()), lang)],
    [t("Numbers", "数字"), <span className="num">{g.number_format || "1,234.56"}</span>],
    [t("Week starts", "每周开始"), g.week_start === "sunday" ? t("Sunday", "周日") : t("Monday", "周一")],
    [t("Reporting month", "报告月份"), monthDay === 1 ? t("Calendar month", "自然月") : t(`Starts on day ${monthDay}`, `每月 ${monthDay} 日开始`)],
  ];
  return (
    <Section id="general" icon={<Globe className="size-4 text-fg-3" />} title={t("General", "常规")}
      subtitle={t("Language and appearance apply immediately.", "语言和外观设置立即生效。")}>
      <SettingRow label={t("Language", "界面语言")} hint={t("Every page, label and message.", "所有页面、标签和提示。")}>
        <div role="group" aria-label={t("Language", "界面语言")}>
          <Segmented value={lang} onChange={changeLang} options={[{ value: "en", label: "English" }, { value: "zh", label: "简体中文" }]} />
        </div>
      </SettingRow>
      <SettingRow label={t("Theme", "主题")} hint={t("System follows the Windows light or dark mode.", "“跟随系统”会随 Windows 的浅色或深色模式切换。")}>
        <div role="group" aria-label={t("Theme", "主题")}>
          <Segmented value={theme} onChange={changeTheme} options={[
            { value: "light", label: <><Sun />{t("Light", "浅色")}</> },
            { value: "dark", label: <><Moon />{t("Dark", "深色")}</> },
            { value: "system", label: <><Monitor />{t("System", "跟随系统")}</> },
          ]} />
        </div>
      </SettingRow>
      <div className="py-3.5">
        <p className="text-[13px] font-medium text-fg">{t("Regional formats", "区域格式")}</p>
        <p className="mt-0.5 text-xs text-fg-3">{t("Set up for Singapore. These can't be changed in this version.", "按新加坡习惯设置，此版本暂不支持修改。")}</p>
        <dl className="mt-3 grid grid-cols-2 gap-px overflow-hidden rounded-md border border-border bg-border sm:grid-cols-3">
          {regional.map(([k, v]) => (
            <div key={k} className="min-w-0 bg-surface px-3 py-2">
              <dt className="text-[11.5px] text-fg-3">{k}</dt>
              <dd className="truncate text-[13px] font-medium text-fg">{v}</dd>
            </div>
          ))}
        </dl>
      </div>
    </Section>
  );
}

/* ================================================================== privacy & security */
const TIMEOUTS = [1, 5, 10, 15, 30, 60, 120, 240];
function minutesLabel(m: number, t: (en: string, zh: string) => string) {
  if (m % 60 === 0) {
    const h = m / 60;
    return t(`${h} hour${h === 1 ? "" : "s"}`, `${h} 小时`);
  }
  return t(`${m} minute${m === 1 ? "" : "s"}`, `${m} 分钟`);
}
function timeoutOptions(current: number, t: (en: string, zh: string) => string): Option[] {
  const list = TIMEOUTS.includes(current) || !current ? TIMEOUTS : [...TIMEOUTS, current].sort((a, b) => a - b);
  return list.map((m) => ({ value: String(m), label: minutesLabel(m, t) }));
}

function PrivacySection({ p }: { p: Row }) {
  const t = useT();
  const { privacy, setPrivacy, session } = useApp();
  const save = useSaveSection("privacy");
  const [dialog, setDialog] = useState<null | "setup" | "change" | "remove">(null);
  const [mask, setMask] = useState<boolean>(p.mask_account_numbers !== false);
  const [minutes, setMinutes] = useState(String(p.inactivity_minutes ?? 15));
  const [locking, setLocking] = useState(false);
  useEffect(() => setMask(p.mask_account_numbers !== false), [p.mask_account_numbers]);
  useEffect(() => setMinutes(String(p.inactivity_minutes ?? 15)), [p.inactivity_minutes]);
  const lockOn = !!p.lock_enabled || !!session?.lock_configured;

  const togglePrivacy = (b: boolean) => {
    setPrivacy(b);
    save.mutate({ body: { privacy_mode: b }, msg: b ? t("Privacy mode on", "已开启隐私模式") : t("Privacy mode off", "已关闭隐私模式") });
  };
  const toggleMask = (b: boolean) => {
    setMask(b);
    save.mutate({ body: { mask_account_numbers: b }, msg: b ? t("Account numbers masked", "账号已隐藏") : t("Account numbers shown in full", "账号将完整显示") });
  };
  const changeMinutes = (v: string) => {
    setMinutes(v);
    save.mutate({ body: { inactivity_minutes: Number(v) }, msg: t(`Locks after ${minutesLabel(Number(v), t)} of inactivity`, `闲置 ${minutesLabel(Number(v), t)} 后锁定`) });
  };
  const lockNow = async () => {
    setLocking(true);
    try {
      await api.post("/api/lock");
      window.location.reload();
    } catch (e: any) {
      toast.error(e?.message || String(e));
    } finally {
      setLocking(false);
    }
  };

  return (
    <Section id="privacy" icon={<ShieldCheck className="size-4 text-fg-3" />} title={t("Privacy & security", "隐私与安全")}
      subtitle={t("Control what is visible on screen and who can open the app.", "控制屏幕上显示的内容以及谁可以打开应用。")}>
      <SettingRow htmlFor="set-privacy" label={t("Privacy mode", "隐私模式")}
        hint={t("Blurs amounts, balances and names until you hover over them — useful when sharing your screen. Also available from the eye icon in the top bar.", "模糊显示金额、余额和名称，鼠标悬停时才显示 — 适合共享屏幕时使用。也可通过顶栏的眼睛图标切换。")}>
        <Switch id="set-privacy" checked={privacy} onChange={togglePrivacy} label={t("Privacy mode", "隐私模式")} />
      </SettingRow>
      <SettingRow htmlFor="set-mask" label={t("Mask account numbers", "隐藏账号")} hint={t("Show only the last four digits, like ••1234.", "仅显示后四位，例如 ••1234。")}>
        <Switch id="set-mask" checked={mask} onChange={toggleMask} label={t("Mask account numbers", "隐藏账号")} />
      </SettingRow>
      <PasskeyRow onLock={lockNow} locking={locking} />
      <SettingRow label={<span className="inline-flex items-center gap-2">{t("App lock", "应用锁")}<Badge tone={lockOn ? "success" : "neutral"}>{lockOn ? t("On", "已开启") : t("Off", "未开启")}</Badge></span>}
        hint={lockOn
          ? t("A password or PIN is required after the app starts and after a period of inactivity.", "应用启动后以及闲置一段时间后，需要输入密码或 PIN。")
          : t("Optional. Ask for a password or PIN in addition to your passkey.", "可选。除通行密钥外，再要求输入密码或 PIN。")}>
        {lockOn ? (
          <>
            <Button size="sm" variant="outline" onClick={() => setDialog("change")}><KeyRound />{t("Change", "修改密码")}</Button>
            <Button size="sm" variant="danger-outline" onClick={() => setDialog("remove")}><LockOpen />{t("Turn off", "关闭")}</Button>
          </>
        ) : (
          <Button size="sm" variant="primary" onClick={() => setDialog("setup")}><Lock />{t("Set up app lock", "设置应用锁")}</Button>
        )}
      </SettingRow>
      <SettingRow label={t("Lock after inactivity", "闲置后锁定")}
        hint={t("You'll need your passkey again. Measured from your last click or key press.", "锁定后需要再次使用通行密钥。从最后一次点击或按键开始计时。")}>
        <Select className="w-[150px]" value={minutes} onChange={changeMinutes} disabled={save.isPending} ariaLabel={t("Lock after inactivity", "闲置后锁定")}
          options={timeoutOptions(Number(p.inactivity_minutes ?? 15), t)} />
      </SettingRow>
      <div className="flex items-start gap-2 py-3 text-xs leading-relaxed text-fg-3">
        <Info className="mt-px size-3.5 shrink-0" />
        <span>{t("Only a one-way hash of the password is stored, so it can never be shown or recovered. If you forget it, you'll need a portable backup and a fresh start (see the README).", "仅保存密码的单向哈希值，因此无法显示或找回。如果忘记密码，需要用便携备份重新开始（见 README）。")}</span>
      </div>
      <LockDialog mode={dialog} minutes={Number(p.inactivity_minutes ?? 15)} onClose={() => setDialog(null)} />
    </Section>
  );
}

function PasskeyRow({ onLock, locking }: { onLock: () => void; locking: boolean }) {
  const t = useT();
  const { lang } = useApp();
  const confirm = useConfirm();
  const [busy, setBusy] = useState(false);
  const q = useQuery({ queryKey: ["passkeys"], queryFn: () => api.get<{ id: string; name?: string; created_at: number; last_used_at: number | null }[]>("/api/auth/passkeys") });
  const [editing, setEditing] = useState<{ id: string; name: string } | null>(null);
  const list = q.data || [];
  const day = (s: number) => fmtDate(isoDate(new Date(s * 1000)), lang);
  const run = async (fn: () => Promise<unknown>, done: string) => {
    setBusy(true);
    try {
      await fn();
      toast.success(done);
      await q.refetch();
    } catch (e) {
      toast.error(passkeyError(e, t));
    } finally {
      setBusy(false);
    }
  };
  const rename = async () => {
    if (!editing) return;
    await run(() => api.patch(`/api/auth/passkeys/${encodeURIComponent(editing.id)}`, { name: editing.name }), t("Passkey renamed", "通行密钥已重命名"));
    setEditing(null);
  };
  const remove = async (id: string) => {
    if (await confirm({ title: t("Remove this passkey?", "移除此通行密钥？"), body: t("It will no longer open the app. Other open tabs will be signed out.", "它将无法再打开应用，其他已打开的标签页会退出登录。"), confirmLabel: t("Remove", "移除"), danger: true }))
      await run(() => api.del(`/api/auth/passkeys/${encodeURIComponent(id)}`), t("Passkey removed", "通行密钥已移除"));
  };
  return (
    <>
      <SettingRow label={t("Passkeys", "通行密钥")}
        hint={t("Required to open the app. Add a second one, such as your phone, in case you lose the first. You'll confirm with it again for exports, restores, deletions and security changes.", "打开应用时必须使用。建议再添加一个（例如手机），以防第一个丢失。导出、恢复、删除和更改安全设置时需要再次验证。")}>
        <Button size="sm" variant="outline" loading={locking} onClick={onLock}><Lock />{t("Lock now", "立即锁定")}</Button>
        <Button size="sm" variant="outline" loading={busy} onClick={() => run(registerPasskey, t("Passkey added", "通行密钥已添加"))}><Plus />{t("Add passkey", "添加通行密钥")}</Button>
      </SettingRow>
      {q.error ? <ErrorState error={q.error} onRetry={() => q.refetch()} /> : (
        <ul className="space-y-1.5 py-3">
          {list.map((c) => (
            <li key={c.id} className="flex items-center gap-2 text-[13px] text-fg-2">
              <Fingerprint className="size-4 shrink-0 text-fg-3" />
              {editing?.id === c.id ? (
                <form className="flex items-center gap-2" onSubmit={(e) => { e.preventDefault(); void rename(); }}>
                  <Input autoFocus maxLength={60} className="h-7 w-[220px]" value={editing.name} aria-label={t("Passkey name", "通行密钥名称")}
                    onChange={(e) => setEditing({ id: c.id, name: e.target.value })} onKeyDown={(e) => e.key === "Escape" && setEditing(null)} />
                  <Button size="xs" type="submit" variant="outline" disabled={busy || !editing.name.trim()}>{t("Save", "保存")}</Button>
                </form>
              ) : (
                <button type="button" className="font-medium text-fg hover:underline" title={t("Rename", "重命名")} onClick={() => setEditing({ id: c.id, name: c.name || "" })}>{c.name || t("Passkey", "通行密钥")}</button>
              )}
              <span className="text-fg-3">{t(`Added ${day(c.created_at)}`, `添加于 ${day(c.created_at)}`)}{c.last_used_at ? t(` · last used ${day(c.last_used_at)}`, ` · 上次使用 ${day(c.last_used_at)}`) : ""}</span>
              {list.length > 1 && <Button size="xs" variant="ghost" className="ml-auto" disabled={busy} onClick={() => remove(c.id)}>{t("Remove", "移除")}</Button>}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function LockDialog({ mode, minutes, onClose }: { mode: null | "setup" | "change" | "remove"; minutes: number; onClose: () => void }) {
  const t = useT();
  const { setSession } = useApp();
  const refresh = useInvalidateAll();
  const [cur, setCur] = useState("");
  const [pw, setPw] = useState("");
  const [again, setAgain] = useState("");
  const [mins, setMins] = useState(String(minutes));
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  // Secrets are held only while the dialog is open and wiped whenever it closes.
  useEffect(() => {
    setCur("");
    setPw("");
    setAgain("");
    setErr("");
    setMins(String(minutes));
  }, [mode, minutes]);

  const needCur = mode === "change" || mode === "remove";
  const needNew = mode === "setup" || mode === "change";
  const tooShort = needNew && pw.length > 0 && pw.length < 6;
  const mismatch = needNew && again.length > 0 && again !== pw;
  const valid = (!needCur || cur.length > 0) && (!needNew || (pw.length >= 6 && pw === again));

  const submit = async () => {
    if (!valid || busy || !mode) return;
    setBusy(true);
    setErr("");
    try {
      const body = mode === "remove"
        ? { enabled: false, current_password: cur }
        : { enabled: true, password: pw, inactivity_minutes: Number(mins), ...(mode === "change" ? { current_password: cur } : {}) };
      await api.post("/api/lock/configure", body);
      setCur("");
      setPw("");
      setAgain("");
      try {
        setSession(await api.get<Session>("/api/session"));
      } catch {
        /* the shell re-reads the session on its next poll */
      }
      toast.success(mode === "remove" ? t("App lock turned off", "应用锁已关闭") : mode === "change" ? t("App lock password changed", "应用锁密码已修改") : t("App lock is on", "应用锁已开启"));
      void refresh();
      onClose();
    } catch (e: any) {
      setErr(e?.status === 401 ? t("Current password is incorrect.", "当前密码不正确。") : e?.message || String(e));
    } finally {
      setBusy(false);
    }
  };

  const title = mode === "remove" ? t("Turn off app lock", "关闭应用锁") : mode === "change" ? t("Change app lock password", "修改应用锁密码") : t("Set up app lock", "设置应用锁");
  const desc = mode === "remove"
    ? t("The app will open with a passkey alone.", "仅凭通行密钥即可打开应用。")
    : t("Use at least 6 characters. A 6-digit PIN works too.", "至少 6 个字符，也可以使用 6 位数字 PIN。");
  return (
    <Dialog open={!!mode} onOpenChange={(o) => !o && !busy && onClose()} size="sm" title={title} description={desc}
      footer={<>
        <Button variant="ghost" onClick={onClose} disabled={busy}>{t("Cancel", "取消")}</Button>
        <Button variant={mode === "remove" ? "danger" : "primary"} loading={busy} disabled={!valid} onClick={submit}>
          {mode === "remove" ? <LockOpen /> : <Lock />}
          {mode === "remove" ? t("Turn off lock", "关闭应用锁") : mode === "change" ? t("Change password", "修改密码") : t("Turn on lock", "开启应用锁")}
        </Button>
      </>}>
      <form className="space-y-3.5" autoComplete="off" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        {needCur && (
          <Field label={t("Current password or PIN", "当前密码或 PIN")} htmlFor="lock-cur">
            <Input id="lock-cur" type="password" autoComplete="current-password" autoFocus value={cur} onChange={(e) => setCur(e.target.value)} />
          </Field>
        )}
        {needNew && (
          <>
            <Field label={t("New password or PIN", "新密码或 PIN")} htmlFor="lock-new" error={tooShort ? t("At least 6 characters", "至少 6 个字符") : undefined}>
              <Input id="lock-new" type="password" autoComplete="new-password" autoFocus={!needCur} value={pw} onChange={(e) => setPw(e.target.value)} aria-invalid={tooShort || undefined} />
            </Field>
            <Field label={t("Repeat new password or PIN", "再次输入新密码或 PIN")} htmlFor="lock-again" error={mismatch ? t("Doesn't match", "两次输入不一致") : undefined}>
              <Input id="lock-again" type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} aria-invalid={mismatch || undefined} />
            </Field>
            <Field label={t("Lock after inactivity", "闲置后锁定")}>
              <Select value={mins} onChange={setMins} ariaLabel={t("Lock after inactivity", "闲置后锁定")} options={timeoutOptions(minutes, t)} />
            </Field>
            <p className="flex items-start gap-2 rounded-md bg-surface-2 px-3 py-2 text-xs leading-relaxed text-fg-2">
              <AlertTriangle className="mt-px size-3.5 shrink-0 text-warning" />
              {t("It can't be recovered. Without it, the only way back in is a fresh start with a portable backup.", "密码无法找回。忘记后唯一的办法是用便携备份重新开始。")}
            </p>
          </>
        )}
        {err && <p className="text-[13px] text-danger" role="alert">{err}</p>}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

/* ================================================================== financial */
function pickFinancial(f: Row) {
  return {
    date_basis: String(f.date_basis ?? "transaction"),
    refund_treatment: String(f.refund_treatment ?? "refund_date"),
    cash_treatment: String(f.cash_treatment ?? "wallet"),
    data_mode: String(f.data_mode ?? "all"),
    reimbursement_adjusted: f.reimbursement_adjusted !== false,
    count_unclassified_outflows: f.count_unclassified_outflows !== false,
    exclude_account_ids: ((f.exclude_account_ids || []) as number[]).map(Number),
  };
}

function FinancialSection({ f }: { f: Row }) {
  const t = useT();
  const initial = pickFinancial(f);
  const [d, setD] = useState(initial);
  const save = useSaveSection("financial");
  const accounts = useAccountOptions();
  const set = <K extends keyof typeof d>(k: K, v: (typeof d)[K]) => setD((x) => ({ ...x, [k]: v }));
  const dirty = !same(d, initial);

  const hints: Record<string, Record<string, L>> = {
    date_basis: {
      transaction: ["Purchases count in the month you made them.", "消费按交易发生的月份计入。"],
      posting: ["Purchases count in the month the bank posted them.", "消费按银行入账的月份计入。"],
    },
    refund_treatment: {
      refund_date: ["A refund reduces spending in the month it arrives.", "退款在到账月份冲减支出。"],
      original_purchase: ["A linked refund reduces spending in the original purchase's month.", "已关联的退款冲减原消费所在月份的支出。"],
    },
    cash_treatment: {
      wallet: ["ATM withdrawals move money into your cash wallet; spending counts when you record cash purchases.", "ATM 取现视为转入现金钱包，记录现金消费时才计入支出。"],
      simplified: ["ATM withdrawals count as spending straight away. Simpler, but cash isn't broken down by category.", "ATM 取现直接计为支出。更简单，但现金支出不会按分类细分。"],
    },
    data_mode: {
      all: ["Includes transactions you haven't reviewed yet, so totals are complete but may shift.", "包含尚未审核的交易，合计完整但可能变动。"],
      confirmed: ["Only reviewed or confidently classified transactions. Totals may be understated.", "仅包含已审核或高置信度分类的交易，合计可能偏低。"],
    },
  };
  const hint = (k: keyof typeof hints) => {
    const h = hints[k][String(d[k as keyof typeof d])];
    return h ? t(h[0], h[1]) : undefined;
  };

  return (
    <Section id="financial" icon={<Calculator className="size-4 text-fg-3" />} title={t("Financial reporting", "财务口径")}
      subtitle={t("How spending and income are recognised across every report.", "所有报告中支出和收入的确认方式。")}
      footer={<SaveBar dirty={dirty} saving={save.isPending} onReset={() => setD(initial)}
        onSave={() => save.mutate({ body: d, msg: t("Saved — analytics recalculated", "已保存 — 分析数据已重新计算") })}
        note={<><Info className="mt-px size-3.5 shrink-0" />{t("Saving recalculates analytics for every transaction, which can take a few seconds.", "保存后会为所有交易重新计算分析数据，可能需要几秒钟。")}</>} />}>
      <SettingRow label={t("Date to report by", "按哪个日期统计")} hint={hint("date_basis")}>
        <Select className="w-[220px]" value={d.date_basis} onChange={(v) => set("date_basis", v)} ariaLabel={t("Date to report by", "按哪个日期统计")}
          options={[{ value: "transaction", label: t("Transaction date", "交易日期") }, { value: "posting", label: t("Posting date", "入账日期") }]} />
      </SettingRow>
      <SettingRow label={t("Refunds", "退款")} hint={hint("refund_treatment")}>
        <Select className="w-[220px]" value={d.refund_treatment} onChange={(v) => set("refund_treatment", v)} ariaLabel={t("Refunds", "退款")}
          options={[{ value: "refund_date", label: t("When the refund arrives", "按退款到账日") }, { value: "original_purchase", label: t("Against the original purchase", "计入原消费月份") }]} />
      </SettingRow>
      <SettingRow label={t("ATM cash withdrawals", "ATM 取现")} hint={hint("cash_treatment")}>
        <Select className="w-[220px]" value={d.cash_treatment} onChange={(v) => set("cash_treatment", v)} ariaLabel={t("ATM cash withdrawals", "ATM 取现")}
          options={[{ value: "wallet", label: t("Move to cash wallet", "转入现金钱包") }, { value: "simplified", label: t("Count as spending", "计为支出") }]} />
      </SettingRow>
      <SettingRow label={t("Transactions to include", "统计范围")} hint={hint("data_mode")}>
        <Select className="w-[220px]" value={d.data_mode} onChange={(v) => set("data_mode", v)} ariaLabel={t("Transactions to include", "统计范围")}
          options={[{ value: "all", label: t("All data", "全部数据") }, { value: "confirmed", label: t("Confirmed only", "仅已确认") }]} />
      </SettingRow>
      <SettingRow htmlFor="fin-reimb" label={t("Offset reimbursements", "报销冲减支出")}
        hint={t("Money paid back to you — by an employer or friends — reduces the related spending.", "雇主或朋友归还给您的钱会冲减相应支出。")}>
        <Switch id="fin-reimb" checked={d.reimbursement_adjusted} onChange={(b) => set("reimbursement_adjusted", b)} label={t("Offset reimbursements", "报销冲减支出")} />
      </SettingRow>
      <SettingRow htmlFor="fin-uncl" label={t("Count unclassified money out", "未分类支出计入支出")}
        hint={t("Outflows that aren't classified yet count as provisional spending, so totals aren't understated.", "尚未分类的流出计为待确认支出，避免合计偏低。")}>
        <Switch id="fin-uncl" checked={d.count_unclassified_outflows} onChange={(b) => set("count_unclassified_outflows", b)} label={t("Count unclassified money out", "未分类支出计入支出")} />
      </SettingRow>
      <SettingRow label={t("Accounts left out of analytics", "不计入分析的账户")}
        hint={t("Ignored in spending, income and cash-flow figures unless you pick them in the account filter.", "除非在账户筛选中选择，否则不计入支出、收入和现金流数据。")}>
        <Combobox multiple className="w-full sm:w-[260px]" value={d.exclude_account_ids.map(String)} onChange={(v: string[]) => set("exclude_account_ids", v.map(Number))}
          options={accounts} placeholder={t("None — all accounts count", "无 — 所有账户均计入")} ariaLabel={t("Accounts left out of analytics", "不计入分析的账户")} />
      </SettingRow>
    </Section>
  );
}

/* ================================================================== classification */
const toPct = (v: unknown, fallback: number) => String(Math.round((typeof v === "number" ? v : fallback) * 100));

function ClassificationSection({ c }: { c: Row }) {
  const t = useT();
  const initial = {
    review: toPct(c.review_threshold, 0.6),
    auto: toPct(c.auto_accept_threshold, 0.85),
    history: String(c.history_min_occurrences ?? 2),
    ai: c.ai_enabled_for_unknown !== false,
  };
  const [d, setD] = useState(initial);
  const save = useSaveSection("classification");
  const set = <K extends keyof typeof d>(k: K, v: (typeof d)[K]) => setD((x) => ({ ...x, [k]: v }));
  const pctOk = (v: string) => v !== "" && Number.isFinite(Number(v)) && Number(v) >= 0 && Number(v) <= 100;
  const histOk = /^\d+$/.test(d.history) && Number(d.history) >= 1 && Number(d.history) <= 50;
  const invalid = !pctOk(d.review) || !pctOk(d.auto) || !histOk;
  const dirty = !same(d, initial);
  const submit = () => save.mutate({
    body: {
      review_threshold: Number(d.review) / 100, auto_accept_threshold: Number(d.auto) / 100,
      history_min_occurrences: Number(d.history), ai_enabled_for_unknown: d.ai,
    },
  });
  return (
    <Section id="classification" icon={<Tags className="size-4 text-fg-3" />} title={t("Classification", "自动分类")}
      subtitle={t("When transactions are categorised automatically and when you're asked to check.", "交易何时自动分类、何时需要您确认。")}
      actions={<Button variant="link" size="sm" asChild><Link to="/settings/ai">{t("AI providers", "AI 服务")}<ArrowUpRight /></Link></Button>}
      footer={<SaveBar dirty={dirty} saving={save.isPending} invalid={invalid} onReset={() => setD(initial)} onSave={submit}
        note={t("Applies to transactions classified from now on. Transactions you've confirmed are never changed.", "适用于此后分类的交易。您已确认的交易不会被更改。")} />}>
      <SettingRow htmlFor="cls-review" label={t("Ask me to review below", "置信度低于此值时请我审核")}
        hint={!pctOk(d.review) ? <span className="text-danger">{t("Enter 0–100", "请输入 0–100")}</span> : t("Lower-confidence classifications go to the Review Center.", "置信度较低的分类结果会进入审核中心。")}>
        <PercentInput id="cls-review" value={d.review} onChange={(v) => set("review", v)} invalid={!pctOk(d.review)} />
      </SettingRow>
      <SettingRow htmlFor="cls-auto" label={t("Apply AI suggestions from", "AI 建议自动采用阈值")}
        hint={!pctOk(d.auto) ? <span className="text-danger">{t("Enter 0–100", "请输入 0–100")}</span>
          : t("AI suggestions need at least this confidence (and the review level above) to be applied without asking.", "AI 建议的置信度需达到此值（且不低于上方的审核阈值）才会直接采用。")}>
        <PercentInput id="cls-auto" value={d.auto} onChange={(v) => set("auto", v)} invalid={!pctOk(d.auto)} />
      </SettingRow>
      <SettingRow htmlFor="cls-hist" label={t("Learn from my past choices after", "根据历史选择学习的最少次数")}
        hint={!histOk ? <span className="text-danger">{t("Enter a whole number from 1 to 50", "请输入 1–50 的整数")}</span>
          : t("Reuse how you categorised similar transactions once there are this many consistent examples.", "当有足够多一致的示例时，沿用您对类似交易的分类。")}>
        <div className="flex items-center gap-2">
          <Input id="cls-hist" type="number" inputMode="numeric" min={1} max={50} step={1} className={cn("num w-[80px] text-right", !histOk && "border-danger")}
            value={d.history} onChange={(e) => set("history", e.target.value)} aria-invalid={!histOk || undefined} />
          <span className="text-[13px] text-fg-2">{t("examples", "次")}</span>
        </div>
      </SettingRow>
      <SettingRow htmlFor="cls-ai" label={t("Use AI when rules can't decide", "规则无法判断时使用 AI")}
        hint={<>{t("Only runs if an AI provider is assigned to classification.", "仅在为分类任务指定了 AI 服务时运行。")}{" "}<Link to="/settings/ai" className="font-medium text-primary hover:underline">{t("Check AI settings", "查看 AI 设置")}</Link></>}>
        <Switch id="cls-ai" checked={d.ai} onChange={(b) => set("ai", b)} label={t("Use AI when rules can't decide", "规则无法判断时使用 AI")} />
      </SettingRow>
    </Section>
  );
}

/* ================================================================== storage & backups */
const FREQUENCIES = [6, 12, 24, 48, 72, 168];
function freqLabel(h: number, t: (en: string, zh: string) => string) {
  if (h === 24) return t("Every day", "每天");
  if (h === 168) return t("Every week", "每周");
  if (h % 24 === 0) return t(`Every ${h / 24} days`, `每 ${h / 24} 天`);
  return t(`Every ${h} hours`, `每 ${h} 小时`);
}

function DataSection({ d: raw }: { d: Row }) {
  const t = useT();
  const initial = {
    statement_retention: String(raw.statement_retention ?? "keep_encrypted"),
    backup_frequency_hours: String(raw.backup_frequency_hours ?? 24),
    backup_retention_count: String(raw.backup_retention_count ?? 14),
  };
  const [d, setD] = useState(initial);
  const save = useSaveSection("data");
  const set = <K extends keyof typeof d>(k: K, v: string) => setD((x) => ({ ...x, [k]: v }));
  const freqNow = Number(initial.backup_frequency_hours);
  const freqs = FREQUENCIES.includes(freqNow) || freqNow < 1 ? FREQUENCIES : [...FREQUENCIES, freqNow].sort((a, b) => a - b);
  const keepOk = /^\d+$/.test(d.backup_retention_count) && Number(d.backup_retention_count) >= 1 && Number(d.backup_retention_count) <= 365;
  const freqOk = Number(d.backup_frequency_hours) >= 1;
  const dirty = !same(d, initial);
  const discard = d.statement_retention === "discard_after_import";
  const submit = () => save.mutate({
    body: { statement_retention: d.statement_retention, backup_frequency_hours: Number(d.backup_frequency_hours), backup_retention_count: Number(d.backup_retention_count) },
  });
  return (
    <Section id="data" icon={<HardDrive className="size-4 text-fg-3" />} title={t("Storage & backups", "存储与备份")}
      subtitle={t("What is kept after import and how often snapshots are taken.", "导入后保留哪些文件，以及快照的频率。")}
      actions={<Button variant="link" size="sm" asChild><Link to="/data#backups">{t("Manage backups", "管理备份")}<ArrowUpRight /></Link></Button>}
      footer={<SaveBar dirty={dirty} saving={save.isPending} invalid={!keepOk || !freqOk} onReset={() => setD(initial)} onSave={submit}
        note={t("Snapshots restore only on this computer. Keep a portable backup elsewhere too.", "快照只能在本机恢复，请另外保存一份便携备份。")} />}>
      <SettingRow label={t("Original statement files", "原始账单文件")}
        hint={discard
          ? <span className="text-warning">{t("Applies to future imports. Without originals you can't preview source pages or reprocess statements.", "适用于之后的导入。没有原始文件就无法预览原件或重新处理账单。")}</span>
          : t("Kept encrypted so you can preview source pages and reprocess statements. Applies to future imports.", "加密保存，便于预览原件和重新处理账单。适用于之后的导入。")}>
        <Select className="w-[220px]" value={d.statement_retention} onChange={(v) => set("statement_retention", v)} ariaLabel={t("Original statement files", "原始账单文件")}
          options={[{ value: "keep_encrypted", label: t("Keep, encrypted", "加密保存") }, { value: "discard_after_import", label: t("Delete after import", "导入后删除") }]} />
      </SettingRow>
      <SettingRow label={t("Automatic snapshot", "自动快照")} hint={t("Taken in the background while there is data to protect.", "有数据需要保护时在后台自动创建。")}>
        <Select className="w-[180px]" value={d.backup_frequency_hours} onChange={(v) => set("backup_frequency_hours", v)} ariaLabel={t("Automatic snapshot", "自动快照")}
          options={freqs.map((h) => ({ value: String(h), label: freqLabel(h, t) }))} />
      </SettingRow>
      <SettingRow htmlFor="data-keep" label={t("Automatic snapshots to keep", "保留的自动快照数量")}
        hint={!keepOk ? <span className="text-danger">{t("Enter a whole number from 1 to 365", "请输入 1–365 的整数")}</span>
          : t("Older automatic snapshots are removed. Manual, portable and safety snapshots are never removed automatically.", "较早的自动快照会被删除。手动、便携和安全快照不会被自动删除。")}>
        <Input id="data-keep" type="number" inputMode="numeric" min={1} max={365} step={1} className={cn("num w-[90px] text-right", !keepOk && "border-danger")}
          value={d.backup_retention_count} onChange={(e) => set("backup_retention_count", e.target.value)} aria-invalid={!keepOk || undefined} />
      </SettingRow>
    </Section>
  );
}

/* ================================================================== dashboard */
function DashboardSection({ d }: { d: Row }) {
  const t = useT();
  const confirm = useConfirm();
  const save = useSaveSection("dashboard");
  const hidden = (d.hidden_widgets || []).length as number;
  const custom = (d.order || []).length > 0;
  const reset = async () => {
    const ok = await confirm({
      title: t("Reset the dashboard layout?", "重置仪表盘布局？"),
      body: t("All widgets become visible again in their default order. No data is affected.", "所有组件将恢复显示并按默认顺序排列，不影响任何数据。"),
      confirmLabel: t("Reset layout", "重置布局"),
    });
    if (ok) save.mutate({ body: { hidden_widgets: [], order: [] }, msg: t("Dashboard layout reset", "仪表盘布局已重置") });
  };
  return (
    <Section id="dashboard" icon={<LayoutDashboard className="size-4 text-fg-3" />} title={t("Dashboard", "仪表盘")}
      subtitle={t("Widgets are shown, hidden and reordered from the dashboard itself.", "组件的显示、隐藏和排序可在仪表盘中直接调整。")}
      actions={<Button variant="link" size="sm" asChild><Link to="/">{t("Open dashboard", "打开仪表盘")}<ArrowUpRight /></Link></Button>}>
      <SettingRow label={t("Layout", "布局")}
        hint={hidden || custom
          ? [hidden ? t(`${hidden} hidden widget${hidden === 1 ? "" : "s"}`, `${hidden} 个隐藏组件`) : "", custom ? t("custom order", "自定义顺序") : ""].filter(Boolean).join(" · ")
          : t("Default — every widget visible in the standard order.", "默认 — 所有组件按标准顺序显示。")}>
        <Button size="sm" variant="outline" loading={save.isPending} disabled={!hidden && !custom} onClick={reset}><RotateCcw />{t("Reset layout", "重置布局")}</Button>
      </SettingRow>
    </Section>
  );
}
