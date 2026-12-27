/* Overview building blocks, each answering one question a person asks of their money:
   which period am I looking at · how much do I have · what came in and went out · how did it change over the
   months · where did it go · what should I notice · and month by month, did my money grow. */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle, ArrowRight, CalendarClock, ChevronLeft, ChevronRight, CreditCard, FileClock, Inbox, Receipt,
  RefreshCw, Scale, ShoppingBag, Sparkles, Store, TrendingDown, TrendingUp, Upload,
} from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { toast } from "sonner";
import { EChart, axisStyle, baseOption, useChartTheme } from "@/components/chart";
import { Delta, EmptyState, Money } from "@/components/common";
import { productName } from "@/components/cardface";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/controls";
import { Card, CardBody, CardHeader, Dot } from "@/components/ui/core";
import { Tip } from "@/components/ui/overlays";
import { instColor, useGroupName, type AccountRow, type WealthOverview } from "@/components/wealth";
import { api } from "@/lib/api";
import { addMonths, fmtAxisMoney, fmtDate, fmtMoney, fmtMonth, fmtPct, monthBounds, parseISO, toMajor } from "@/lib/format";
import { presetRange, useApp, useT, type Filters } from "@/lib/store";
import { cn, errMsg, readPref, writePref } from "@/lib/utils";

type Dash = any; // GET /api/dashboard

/** 结余 counts money that actually moved, so a wrong label can't make a month look better or worse than it was. */
export const NET_EXPLAINED = (t: (en: string, zh: string) => string) => t(
  "Money that came into your accounts minus money that went out. Transfers between your own accounts and card repayments are left out (they cancel), and so are fund purchases (the money is still yours). Card purchases count when you make them.",
  "所有账户的钱进减去钱出。自己账户之间的转账和信用卡还款不算（一进一出互相抵消），买基金也不算（钱还是你的）。刷卡消费在刷卡当天算钱出。");

/* ------------------------------------------------------------------ period */
const PRESETS = ["this_month", "last_month", "last_3", "last_12"] as const;

export function matchPreset(f: Pick<Filters, "start" | "end">): Filters["preset"] | null {
  for (const p of PRESETS) {
    const [s, e] = presetRange(p);
    if (s === f.start && e === f.end) return p;
  }
  return null;
}

export function usePeriodLabel() {
  const t = useT();
  const { lang, filters } = useApp();
  const single = filters.start.slice(0, 7) === filters.end.slice(0, 7) && filters.start.endsWith("-01");
  if (single) return fmtMonth(filters.start.slice(0, 7), lang);
  const p = matchPreset(filters);
  if (p === "last_3") return t("The last 3 months", "近 3 个月");
  if (p === "last_12") return t("The last 12 months", "近 12 个月");
  return `${fmtDate(filters.start, lang, false)} – ${fmtDate(filters.end, lang)}`;
}

/** Quick ranges plus a month stepper. Choosing a period here is remembered (no more automatic jumps). */
export function PeriodBar() {
  const t = useT();
  const { lang, filters, setFilters } = useApp();
  const single = filters.start.slice(0, 7) === filters.end.slice(0, 7) && filters.start.endsWith("-01");
  const ym = filters.end.slice(0, 7);
  const thisYm = presetRange("this_month")[0].slice(0, 7);
  const choose = (f: Partial<Filters>) => { writePref("overview.periodChosen", true); setFilters(f); };
  const toMonth = (d: Date) => { const [s, e] = monthBounds(d); choose({ preset: matchPreset({ start: s, end: e }) ?? "custom", start: s, end: e }); };
  const active = matchPreset(filters) ?? "";
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Segmented value={active as any} className="rounded-full [&>*]:rounded-full"
        onChange={(p: any) => { const [s, e] = presetRange(p); choose({ preset: p, start: s, end: e }); }}
        options={[
          { value: "this_month", label: t("This month", "本月") },
          { value: "last_month", label: t("Last month", "上月") },
          { value: "last_3", label: t("3 months", "近3个月") },
          { value: "last_12", label: t("12 months", "近12个月") },
        ]} />
      <div className="glass-card flex items-center rounded-full p-0.5">
        <Button variant="ghost" size="icon-sm" className="rounded-full" aria-label={t("Previous month", "上个月")}
          onClick={() => toMonth(addMonths(parseISO(ym + "-01"), -1))}><ChevronLeft /></Button>
        <label className="relative whitespace-nowrap rounded-full px-1.5 text-[13px] font-semibold focus-within:ring-2 focus-within:ring-ring">
          {single ? fmtMonth(ym, lang) : <span className="font-medium text-fg-2">{t("Pick a month", "选择月份")}</span>}
          <input type="month" aria-label={t("Choose month", "选择月份")} value={ym} max={thisYm}
            className="absolute inset-0 h-full w-full cursor-pointer opacity-0" onClick={(e) => e.currentTarget.showPicker?.()}
            onChange={(e) => { if (e.target.value) toMonth(parseISO(e.target.value + "-01")); }} />
        </label>
        <Button variant="ghost" size="icon-sm" className="rounded-full" aria-label={t("Next month", "下个月")} disabled={ym >= thisYm}
          onClick={() => toMonth(addMonths(parseISO(ym + "-01"), 1))}><ChevronRight /></Button>
      </div>
    </div>
  );
}

/** "Your statements reach 30 Nov" — and the month worth looking at when the chosen one is still empty. */
export function CoverageHint({ w }: { w: WealthOverview }) {
  const t = useT();
  const { filters, setFilters } = useApp();
  const sp = w.suggested_period;
  if (!sp || filters.end <= sp.covered_through) return null;
  const goTo = sp.start !== filters.start || sp.end !== filters.end;
  return (
    <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-[14px] bg-[rgb(118_118_128/0.1)] px-4 py-2.5 text-[13px] text-fg-2">
      <CalendarClock className="size-4 shrink-0 text-fg-3" />
      <span className="min-w-0 flex-1">
        {t(`Your statements reach ${fmtDate(sp.covered_through, "en")}`, `账单数据截至 ${fmtDate(sp.covered_through, "zh")}`)}
        <span className="text-fg-3">{t(` (${sp.limited_by}). Later days look empty until you import newer statements.`, `（${sp.limited_by}）。之后的日子要导入新账单才会有数据。`)}</span>
      </span>
      {goTo && <Button size="xs" variant="soft" className="rounded-full" onClick={() => { writePref("overview.periodChosen", true); setFilters({ preset: matchPreset(sp) ?? "custom", start: sp.start, end: sp.end }); }}>
        {t(`Show ${fmtMonth(sp.start.slice(0, 7), "en")}`, `看${fmtMonth(sp.start.slice(0, 7), "zh")}`)}</Button>}
      <Button asChild size="xs" variant="ghost" className="rounded-full"><Link to="/import"><Upload />{t("Import", "导入账单")}</Link></Button>
    </div>
  );
}

/** Statements read before the parser learnt balances and card terms can be re-read in place. */
export function ReReadBanner({ w }: { w: WealthOverview }) {
  const t = useT();
  const qc = useQueryClient();
  const n = w.outdated_statements.length;
  const m = useMutation({
    mutationFn: () => api.post<{ queued: number }>("/api/statements/reread-outdated"),
    onSuccess: (r) => {
      toast.success(t(`Re-reading ${r.queued} statement${r.queued === 1 ? "" : "s"}. Figures update when it finishes.`, `正在重新读取 ${r.queued} 份账单，完成后数字会自动更新。`));
      for (const k of ["wealth-overview", "dashboard", "imports"]) qc.invalidateQueries({ queryKey: [k] });
    },
    onError: (e) => toast.error(errMsg(e)),
  });
  if (!n) return null;
  return (
    <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-[14px] border border-primary/15 bg-primary-soft/70 px-4 py-2.5 text-[13px] text-primary-soft-fg">
      <FileClock className="size-4 shrink-0" />
      <span className="min-w-0 flex-1">
        {t(`${n} imported statement${n === 1 ? " can" : "s can"} be read again to pick up balances, credit limits and due dates.`,
          `有 ${n} 份已导入的账单可以重新读取，补上余额、信用额度和还款日。`)}
        <span className="opacity-75">{t(" Your category corrections are kept.", "你改过的分类会保留。")}</span>
      </span>
      <Button size="xs" variant="primary" className="rounded-full" disabled={m.isPending || m.isSuccess} onClick={() => m.mutate()}>
        <RefreshCw className={cn(m.isPending && "animate-spin")} />{m.isSuccess ? t("Re-reading…", "读取中…") : t("Re-read now", "重新读取")}
      </Button>
    </div>
  );
}

/* ------------------------------------------------------------------ the header: have, and in/out */
export type BalanceTarget = { account_id: number; name: string; liability: boolean; currency: string; balance_minor?: number | null };

/** False when the comparison period starts before some account's statements do: "vs last month" would then
 *  compare this period with months the app knows little or nothing about. */
export function prevCovered(w?: WealthOverview, d?: Dash, ids?: number[]): boolean {
  const start: string | undefined = d?.kpis?.period?.comparison_start;
  if (!w || !start) return true;
  const slack = new Date(Date.parse(start) + 10 * 86400000).toISOString().slice(0, 10);
  const firsts = w.groups.flatMap((g) => g.accounts)
    .filter((a) => !ids?.length || ids.includes(a.account_id))
    .map((a) => a.coverage?.first_date).filter(Boolean) as string[];
  return firsts.every((f) => f <= slack);
}

/** Income lands in bank accounts. When no bank account's statements reach into a period (only card statements),
 *  its income is unknown rather than zero, and "kept" would just be minus the spending. */
export function incomeCovered(w: WealthOverview | undefined, start: string, end: string): boolean {
  if (!w) return true;
  const banks = w.groups.flatMap((g) => g.accounts).filter((a) => a.type !== "credit_card" && a.coverage?.first_date);
  return banks.some((a) => a.coverage.first_date! <= end && (a.coverage.last_txn_date ?? a.coverage.last_date ?? a.coverage.first_date!) >= start);
}

export function Hero({ w, d, onFix }: { w: WealthOverview; d?: Dash; onFix: (a: BalanceTarget) => void }) {
  const t = useT();
  const groupName = useGroupName();
  const tot = w.totals;
  const segs = w.groups.filter((g) => g.assets_minor > 0)
    .map((g) => ({ key: g.key, name: groupName(g), value: g.assets_minor, color: instColor(g.code, g.kind) }));
  const assets = segs.reduce((a, s) => a + s.value, 0);
  const change = tot.change_vs_last_month_minor;
  const unknown = w.groups.flatMap((g) => g.accounts.filter((a) => a.include_in_net_worth && a.balance_minor == null));
  const owed = tot.liabilities_minor;
  return (
    <section aria-label={t("Summary", "概览")} className="glass-card overflow-hidden rounded-[24px] lg:grid lg:grid-cols-[minmax(0,1.3fr)_minmax(340px,1fr)]">
      <div className="min-w-0 px-5 py-6 md:px-8 md:py-7">
        <div className="flex items-start justify-between gap-6">
          <div className="min-w-0">
            <h2 className="text-[13.5px] font-medium text-fg-2">{t("Net worth", "我的净资产")}
              <span className="ml-1.5 font-normal text-fg-3">{t("after card debts", "已扣信用卡欠款")}</span></h2>
            <p className="figure-xl mt-2 text-fg sensitive">{fmtMoney(tot.net_worth_minor)}</p>
            <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[13px]">
              {change != null && change !== 0 && (
                <span className={cn("inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-medium num sensitive", change > 0 ? "bg-success-soft text-positive" : "bg-danger-soft text-negative")}>
                  {change > 0 ? <TrendingUp className="size-3.5" /> : <TrendingDown className="size-3.5" />}
                  {fmtMoney(change, { sign: "always" })} {t("since last month", "较上月")}
                </span>
              )}
              {!tot.complete && (
                <span className="inline-flex items-center gap-1.5 text-warning">
                  <AlertTriangle className="size-3.5" />
                  {t(`${tot.unknown.length} without a balance, not counted`, `${tot.unknown.length} 项没有余额，未计入`)}
                  {unknown[0] && <button className="font-semibold underline underline-offset-2" onClick={() => onFix(unknown[0])}>{t("Set balance", "设置余额")}</button>}
                </span>
              )}
            </div>
          </div>
          <NetWorthSpark history={w.history} />
        </div>
        <div className="mt-6">
          <div className="flex h-3 w-full gap-[2px] overflow-hidden rounded-full bg-[rgb(118_118_128/0.12)]" role="img"
            aria-label={segs.map((s) => `${s.name} ${fmtMoney(s.value)}`).join(", ")}>
            {segs.map((s, i) => (
              <Tip key={s.key} content={<span>{s.name}: <b className="num">{fmtMoney(s.value)}</b> ({fmtPct((s.value / assets) * 100, 0)})</span>}>
                <span className="ribbon-seg block h-full first:rounded-l-full last:rounded-r-full" style={{ width: `${(s.value / assets) * 100}%`, background: s.color, animationDelay: `${i * 90}ms` }} />
              </Tip>
            ))}
          </div>
          <ul className="mt-3.5 flex flex-wrap gap-x-7 gap-y-2.5">
            {segs.map((s) => (
              <li key={s.key} className="min-w-0">
                <span className="flex items-center gap-1.5 text-[12px] text-fg-3"><span className="size-2 rounded-full" style={{ background: s.color }} />{s.name}
                  <span className="num">{fmtPct((s.value / assets) * 100, 0)}</span></span>
                <Money minor={s.value} className="mt-0.5 block text-[15px] font-semibold tracking-[-0.02em] text-fg" />
              </li>
            ))}
            {owed > 0 && (
              <li className="min-w-0">
                <span className="flex items-center gap-1.5 text-[12px] text-fg-3">
                  <span className="size-2 rounded-full bg-[repeating-linear-gradient(135deg,var(--text-3)_0_1.5px,transparent_1.5px_3px)] ring-1 ring-inset ring-[var(--text-3)]" />
                  {tot.loans_minor ? t("Cards and loans owed", "信用卡和贷款欠款") : t("Cards to pay", "信用卡待还")}
                </span>
                <Money minor={-owed} className="mt-0.5 block text-[15px] font-semibold tracking-[-0.02em] text-fg" />
              </li>
            )}
            {!segs.length && <li className="text-[13px] text-fg-3">{t("Set a balance on an account or add a fund to see where your money is.", "为账户设置余额或添加基金后，这里会显示资金分布。")}</li>}
          </ul>
        </div>
      </div>
      <PeriodLedger d={d} comparable={prevCovered(w, d)}
        incomeKnown={!d || d.kpis.current.income_minor > 0 || incomeCovered(w, d.kpis.period.start, d.kpis.period.end)} />
    </section>
  );
}

/** What came in and went out in the chosen period, read like the summary box of a statement. */
function PeriodLedger({ d, comparable, incomeKnown }: { d?: Dash; comparable: boolean; incomeKnown: boolean }) {
  const t = useT();
  const { lang } = useApp();
  const label = usePeriodLabel();
  if (!d) return <div className="border-t border-[var(--glass-edge)] p-6 lg:border-l lg:border-t-0"><div className="h-[220px] animate-pulse rounded-[14px] bg-[rgb(118_118_128/0.08)]" /></div>;
  const k = d.kpis, c = k.current, inv = d.investment;
  const basis = !comparable ? t("No statements for the period before, so no comparison", "之前没有账单，暂不对比")
    : k.period.comparison_start
    ? t(`vs ${fmtDate(k.period.comparison_start, "en", false)} – ${fmtDate(k.period.comparison_end, "en", false)}`, `对比 ${fmtDate(k.period.comparison_start, "zh", false)}–${fmtDate(k.period.comparison_end, "zh", false)}`)
    : t("vs previous period", "较上期");
  const unknown = <span className="text-fg-3">—</span>;
  const rows: { label: string; icon: ReactNode; amount: number; to: string; sub: ReactNode; delta?: ReactNode; tone?: string; display?: ReactNode; title?: string }[] = [
    incomeKnown ? { label: t("Net", "结余"), icon: <Scale />, amount: c.net_flow_minor, to: "#money-flow",
      display: fmtMoney(c.net_flow_minor, { sign: "always" }),
      sub: t(`In ${fmtMoney(c.money_in_minor)} − out ${fmtMoney(c.money_out_minor)}`, `钱进 ${fmtMoney(c.money_in_minor)} − 钱出 ${fmtMoney(c.money_out_minor)}`),
      title: NET_EXPLAINED(t),
      tone: c.net_flow_minor < 0 ? "text-negative" : c.net_flow_minor > 0 ? "text-positive" : undefined }
    : { label: t("Net", "结余"), icon: <Scale />, amount: 0, to: "/import", display: unknown, title: NET_EXPLAINED(t),
      sub: <span className="text-warning">{t("Import a bank account statement to see this", "导入银行账户的账单后才能算")}</span> },
    { label: t("Spent", "花费"), icon: <ShoppingBag />, amount: c.expense_minor, to: c.provisional_minor > 0 ? "/review" : "/analytics/spending",
      sub: c.provisional_minor > 0
        ? <span className="text-warning">{t(`incl. ${fmtMoney(c.provisional_minor)} still to review`, `含 ${fmtMoney(c.provisional_minor)} 待审核的款项`)}</span>
        : c.expense_txn_count ? t(`${c.expense_txn_count} purchases · ${fmtMoney(c.avg_daily_expense_minor)} a day`, `${c.expense_txn_count} 笔 · 日均 ${fmtMoney(c.avg_daily_expense_minor)}`) : t("No spending recorded", "没有消费记录"),
      delta: comparable ? <Delta cur={c.expense_minor} prev={k.expense.previous} goodWhen="down" /> : undefined },
    incomeKnown ? { label: t("Income", "收入"), icon: <TrendingUp />, amount: c.income_minor, to: "/analytics/income",
      sub: c.income_minor ? t("Salary, interest and other money in", "工资、利息等收入") : t("No income recorded", "没有收入记录"),
      delta: comparable ? <Delta cur={c.income_minor} prev={k.income.previous} goodWhen="up" /> : undefined }
    : { label: t("Income", "收入"), icon: <TrendingUp />, amount: 0, to: "/import", display: unknown,
      sub: <span className="text-warning">{t("No bank account statement for this period", "这段时间没有银行账户的账单")}</span> },
    { label: t("Invested", "投资买入"), icon: <Sparkles />, amount: inv.buys, to: "/investments",
      sub: inv.buys || inv.sales ? t(`Sold ${fmtMoney(inv.sales)}`, `卖出 ${fmtMoney(inv.sales)}`) : t("No fund purchases", "没有买入基金") },
  ];
  return (
    <div className="flex min-w-0 flex-col border-t border-[var(--glass-edge)] bg-[color-mix(in_srgb,var(--surface)_35%,transparent)] px-5 py-5 md:px-7 lg:border-l lg:border-t-0">
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="text-[15px] font-semibold tracking-[-0.015em] text-fg">{label}</h2>
        <span className="truncate text-[11.5px] text-fg-3">{basis}</span>
      </div>
      <ul className="mt-2 divide-y divide-[var(--glass-edge)]">
        {rows.map((r) => (
          <li key={r.label}>
            <Link to={r.to} title={r.title} onClick={r.to.startsWith("#") ? (e) => { e.preventDefault(); document.getElementById(r.to.slice(1))?.scrollIntoView({ behavior: "smooth" }); } : undefined}
              className="metric group -mx-2 flex items-center gap-3 rounded-[12px] px-2 py-3 hover:bg-[rgb(118_118_128/0.08)]">
              <span className="grid size-8 shrink-0 place-items-center rounded-full bg-[rgb(118_118_128/0.12)] text-fg-2 [&_svg]:size-4">{r.icon}</span>
              <span className="min-w-0 flex-1">
                <span className="block text-[13px] font-medium text-fg">{r.label}</span>
                <span className="block truncate text-[11.5px] text-fg-3 sensitive">{r.sub}</span>
              </span>
              <span className="text-right">
                <span className={cn("amount block text-[19px] font-semibold tracking-[-0.025em] num sensitive", r.tone || "text-fg")}>{r.display ?? fmtMoney(r.amount)}</span>
                {r.delta && <span className="block">{r.delta}</span>}
              </span>
            </Link>
          </li>
        ))}
      </ul>
      {k.period.partial && <p className="mt-auto pt-2 text-[11.5px] text-fg-3">{t(`So far: ${k.period.elapsed_days} days`, `截至目前：已过 ${k.period.elapsed_days} 天`)}{lang === "en" ? "" : ""}</p>}
    </div>
  );
}

/** 12-month net worth line. Hidden until there are at least two different values. */
export function NetWorthSpark({ history }: { history: WealthOverview["history"] }) {
  const t = useT();
  const { lang } = useApp();
  // Start where the months knew as many balances as today; earlier points would draw a fake climb from zero.
  const now = history[history.length - 1]?.unknown ?? 0;
  const firstReal = history.findIndex((h) => h.net_worth_minor !== 0 && (h.unknown ?? 0) <= now);
  const shown = firstReal < 0 ? [] : history.slice(firstReal);
  if (shown.length < 2 || new Set(shown.map((h) => h.net_worth_minor)).size < 2) return null;
  const W = 220, H = 72, P = 4;
  const vals = shown.map((h) => h.net_worth_minor);
  const lo = Math.min(...vals), hi = Math.max(...vals);
  const x = (i: number) => P + (i * (W - 2 * P)) / (shown.length - 1);
  const y = (v: number) => H - P - ((v - lo) / (hi - lo || 1)) * (H - 2 * P - 10);
  const line = vals.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  const area = `${line} L${x(vals.length - 1)},${H} L${x(0)},${H} Z`;
  return (
    <figure className="hidden shrink-0 xl:block" aria-label={t("Net worth over the last months", "近几个月净资产走势")}>
      <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} className="overflow-visible">
        <defs><linearGradient id="nw-fill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="var(--primary)" stopOpacity=".2" /><stop offset="1" stopColor="var(--primary)" stopOpacity="0" /></linearGradient></defs>
        <path d={area} fill="url(#nw-fill)" />
        <path d={line} fill="none" stroke="var(--primary)" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
        <circle cx={x(vals.length - 1)} cy={y(vals[vals.length - 1])} r="4" fill="var(--primary)" stroke="var(--surface)" strokeWidth="2" />
        {shown.map((h, i) => (
          <Tip key={h.date} content={<span>{fmtMonth(h.date.slice(0, 7), lang)}: <b className="num">{fmtMoney(h.net_worth_minor)}</b>{!h.complete && t(" (incomplete)", "（不完整）")}</span>}>
            <rect x={x(i) - (W / shown.length) / 2} y={0} width={W / shown.length} height={H} fill="transparent" />
          </Tip>
        ))}
      </svg>
      <figcaption className="mt-1 flex justify-between text-[11px] text-fg-3">
        <span>{fmtMonth(shown[0].date.slice(0, 7), lang, true)}</span><span>{t("Now", "现在")}</span>
      </figcaption>
    </figure>
  );
}

/* ------------------------------------------------------------------ spending over time */
export function SpendHistory({ d, w, onMonth }: { d: Dash; w?: WealthOverview; onMonth: (ym: string) => void }) {
  const t = useT();
  const th = useChartTheme();
  const { lang, filters } = useApp();
  const [view, setView] = useState<"months" | "pace">("months");
  const trend: any[] = d.trend || [];
  const first = trend.findIndex((m) => m.has_data);
  const shown = first < 0 ? trend.slice(-6) : trend.slice(Math.max(0, Math.min(first, trend.length - 6)));
  const inRange = (ym: string) => ym >= filters.start.slice(0, 7) && ym <= filters.end.slice(0, 7);
  const days = useMemo(() => paceSeries(w), [w]);
  const canPace = days.cur.length > 1 && days.cur.length <= 93;

  const monthsOpt = {
    ...baseOption(th),
    grid: { left: 4, right: 8, top: 34, bottom: 4, containLabel: true },
    legend: { top: 0, left: 0, icon: "roundRect", itemWidth: 10, itemHeight: 10, textStyle: { color: th.text2, fontSize: 12 },
      selected: { [t("Income", "收入")]: false } },
    tooltip: { ...(baseOption(th) as any).tooltip, trigger: "axis", axisPointer: { type: "shadow", shadowStyle: { color: th.dark ? "rgba(255,255,255,0.04)" : "rgba(0,0,0,0.035)" } },
      formatter: (ps: any[]) => {
        const m = shown[ps[0]?.dataIndex];
        if (!m) return "";
        if (!m.has_data) return `${fmtMonth(m.month, lang)}<br/>${t("No statements", "没有账单")}`;
        return `<b>${fmtMonth(m.month, lang)}</b><br/>${t("Spent", "花费")} <b>${fmtMoney(m.expense_minor)}</b><br/>${t("Income", "收入")} <b>${fmtMoney(m.income_minor)}</b><br/>${t("Net", "结余")} <b>${fmtMoney(m.net_flow_minor, { sign: "always" })}</b>`;
      } },
    xAxis: { type: "category", data: shown.map((m) => fmtMonth(m.month, lang, true)), ...axisStyle(th), splitLine: { show: false } },
    yAxis: { type: "value", ...axisStyle(th), axisLabel: { ...axisStyle(th).axisLabel, formatter: (v: number) => fmtAxisMoney(v) } },
    series: [
      { name: t("Spent", "花费"), type: "bar", barMaxWidth: 26, barCategoryGap: "38%",
        data: shown.map((m) => ({ value: m.has_data ? toMajor(m.expense_minor) : null,
          itemStyle: { color: inRange(m.month) ? th.primary : th.primary + (th.dark ? "55" : "40"), borderRadius: [5, 5, 0, 0] } })) },
      { name: t("Income", "收入"), type: "line", symbol: "circle", symbolSize: 6, smooth: 0.2, connectNulls: false,
        lineStyle: { width: 2, color: th.income }, itemStyle: { color: th.income },
        data: shown.map((m) => (m.has_data ? toMajor(m.income_minor) : null)) },
    ],
  };

  const paceOpt = {
    ...baseOption(th),
    grid: { left: 4, right: 8, top: 34, bottom: 4, containLabel: true },
    legend: { top: 0, left: 0, icon: "roundRect", itemWidth: 10, itemHeight: 3, textStyle: { color: th.text2, fontSize: 12 } },
    tooltip: { ...(baseOption(th) as any).tooltip, trigger: "axis",
      formatter: (ps: any[]) => {
        const i = ps[0]?.dataIndex ?? 0;
        const cur = days.cur[i], prev = days.prev[i];
        return `${t(`Day ${i + 1}`, `第 ${i + 1} 天`)}${cur ? ` · ${fmtDate(cur[0], lang, false)}` : ""}<br/>`
          + (cur ? `${t("This period", "本期")} <b>${fmtMoney(cur[1])}</b><br/>` : "")
          + (prev ? `${t("Before", "上期")} <b>${fmtMoney(prev[1])}</b>` : "");
      } },
    xAxis: { type: "category", data: days.labels, ...axisStyle(th), splitLine: { show: false }, axisLabel: { ...axisStyle(th).axisLabel, interval: Math.ceil(days.labels.length / 8) - 1 } },
    yAxis: { type: "value", ...axisStyle(th), axisLabel: { ...axisStyle(th).axisLabel, formatter: (v: number) => fmtAxisMoney(v) } },
    series: [
      { name: t("Before (same days)", "上期同期"), type: "line", symbol: "none", lineStyle: { width: 2, type: [4, 4], color: th.text3 }, itemStyle: { color: th.text3 },
        data: days.prev.map((p) => toMajor(p[1])) },
      { name: t("This period", "本期累计"), type: "line", symbol: "none", lineStyle: { width: 2.5, color: th.primary }, itemStyle: { color: th.primary },
        areaStyle: { color: { type: "linear", x: 0, y: 0, x2: 0, y2: 1, colorStops: [{ offset: 0, color: th.primary + "40" }, { offset: 1, color: th.primary + "02" }] } },
        data: days.cur.map((p) => toMajor(p[1])) },
    ],
  };

  return (
    <Card className="h-full min-w-0">
      <CardHeader title={view === "months" ? t("Spending over the months", "每月花了多少") : t("Spending pace", "花钱的速度")}
        subtitle={view === "months" ? t("Tap a month to open it. Tap “Income” to compare.", "点一个月份查看那个月；点“收入”可以叠加对比。")
          : t("Running total for this period against the same days before it.", "本期累计花费，对比上一期同样的天数。")}
        actions={canPace ? <Segmented size="xs" value={view} onChange={setView}
          options={[{ value: "months", label: t("Months", "按月") }, { value: "pace", label: t("Pace", "累计") }]} /> : undefined} />
      <CardBody>
        {view === "pace" && canPace
          ? <EChart option={paceOpt as any} height={250} ariaLabel={t("Cumulative spending this period and before", "本期与上期累计花费")} />
          : first < 0 ? <EmptyState compact icon={<Receipt />} title={t("No spending yet", "还没有消费记录")} body={t("Import a statement to see your months.", "导入账单后，这里会显示每个月的花费。")} />
            : <EChart option={monthsOpt as any} height={250} onClick={(p) => shown[p.dataIndex]?.has_data && onMonth(shown[p.dataIndex].month)}
              ariaLabel={t("Monthly spending and income", "每月花费与收入")} />}
      </CardBody>
    </Card>
  );
}

function paceSeries(w?: WealthOverview) {
  if (!w) return { cur: [] as [string, number][], prev: [] as [string, number][], labels: [] as string[] };
  const end = w.period.end < w.as_of ? w.period.end : w.as_of;
  const run = (from: string, to: string, rows: [string, number][]) => {
    const by = new Map(rows);
    const out: [string, number][] = [];
    let sum = 0;
    for (let d = parseISO(from); isoOf(d) <= to; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)) {
      sum += by.get(isoOf(d)) || 0;
      out.push([isoOf(d), sum]);
    }
    return out;
  };
  const cur = w.period.start <= end ? run(w.period.start, end, w.spending.daily) : [];
  const prev = run(w.period.prev_start, w.period.prev_end, w.spending.daily_prev);
  const n = Math.max(cur.length, prev.length);
  return { cur, prev, labels: Array.from({ length: n }, (_, i) => String(i + 1)) };
}
const isoOf = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/* ------------------------------------------------------------------ where it went */
export function WhereItWent({ d, onPick, comparable = true }: { d: Dash; onPick: (id: number) => void; comparable?: boolean }) {
  const t = useT();
  const { lang } = useApp();
  const cats: any[] = d.categories || [];
  const name = (c: any) => (lang === "zh" && c.name_zh ? c.name_zh : c.name);
  const top = cats.slice(0, 7);
  const rest = cats.slice(7).reduce((a, c) => a + c.amount_minor, 0);
  const max = Math.max(1, ...top.map((c) => c.amount_minor));
  return (
    <Card className="h-full min-w-0">
      <CardHeader title={t("Where it went", "钱花在哪")} subtitle={cats.length ? (comparable ? t("By category, with the change from before", "按分类，以及和上期相比的变化") : t("By category", "按分类")) : undefined}
        actions={<Button asChild variant="link" size="sm"><Link to="/analytics/spending">{t("Details", "详情")}</Link></Button>} />
      <CardBody>
        {!cats.length ? <EmptyState compact icon={<ShoppingBag />} title={t("No spending in this period", "这段时间没有花费")} /> : (
          <ul className="space-y-1">
            {top.map((c) => (
              <li key={c.category_id}>
                <button onClick={() => onPick(c.category_id)} className="group w-full rounded-[10px] px-2 py-1.5 text-left hover:bg-[rgb(118_118_128/0.08)]">
                  <span className="flex items-baseline gap-2 text-[13px]">
                    <Dot color={c.color} />
                    <span className="min-w-0 flex-1 truncate text-fg">{name(c)}</span>
                    {comparable && c.change_pct != null && Math.abs(Number(c.change_pct)) >= 1 && (
                      <span className={cn("num text-[11.5px]", Number(c.change_pct) > 0 ? "text-negative" : "text-positive")}>
                        {Number(c.change_pct) > 0 ? "↑" : "↓"}{fmtPct(Math.abs(Number(c.change_pct)), 0)}</span>
                    )}
                    <Money minor={c.amount_minor} className="w-[92px] text-right font-semibold text-fg" />
                  </span>
                  <span className="mt-1 flex items-center gap-2">
                    <span className="h-[5px] flex-1 overflow-hidden rounded-full bg-[rgb(118_118_128/0.12)]">
                      <span className="block h-full rounded-full" style={{ width: `${(c.amount_minor / max) * 100}%`, background: c.color || "var(--primary)" }} />
                    </span>
                    <span className="num w-9 text-right text-[11px] text-fg-3">{fmtPct(c.share_pct, 0)}</span>
                  </span>
                </button>
              </li>
            ))}
            {rest > 0 && <li className="flex justify-between px-2 pt-1 text-[12.5px] text-fg-3"><span>{t(`${cats.length - 7} more categories`, `另外 ${cats.length - 7} 个分类`)}</span><Money minor={rest} /></li>}
          </ul>
        )}
      </CardBody>
    </Card>
  );
}

/* ------------------------------------------------------------------ findings in plain words */
type Finding = { key: string; icon: ReactNode; tone?: "warning" | "good" | "bad"; text: ReactNode; to?: string; action?: string };

export function useFindings(d?: Dash, w?: WealthOverview): Finding[] {
  const t = useT();
  const { lang } = useApp();
  if (!d || !w) return [];
  const out: Finding[] = [];
  const k = d.kpis, c = k.current;
  const comparable = prevCovered(w, d);
  const cards = w.groups.flatMap((g) => g.accounts).filter((a) => a.type === "credit_card");
  for (const a of cards) {
    const b = a.bill, nm = productName(a);
    if (b?.status === "unverified") {
      out.push({ key: `bill${a.account_id}`, icon: <CreditCard />, tone: "warning", to: "/cards",
        text: t(`${nm} payment unverified. Import a newer statement.`, `${nm} 还款待核实，请导入后续账单。`) });
    } else if ((b?.status === "due" || b?.status === "overdue") && !b.due_date) {
      out.push({ key: `bill${a.account_id}`, icon: <CreditCard />, to: "/cards",
        text: <>{t(`${nm}: the latest bill asks for `, `${nm}：最新账单待还 `)}<Money minor={b.remaining_minor} className="font-semibold" />{t(".", "。")}</> });
    } else if (b?.status === "due" || b?.status === "overdue") {
      const days = b.days_to_due ?? 0;
      out.push({ key: `bill${a.account_id}`, icon: <CreditCard />, tone: b.status === "overdue" || days <= 5 ? "warning" : undefined, to: "/cards",
        text: b.status === "overdue"
          ? <>{t(`${nm}: the bill of `, `${nm}：账单 `)}<Money minor={b.remaining_minor} className="font-semibold" />{t(` was due ${fmtDate(b.due_date, "en", false)}.`, ` 已于 ${fmtDate(b.due_date, "zh", false)}到期。`)}</>
          : <>{t(`${nm}: pay `, `${nm}：需在 ${fmtDate(b.due_date, "zh", false)}前还 `)}<Money minor={b.remaining_minor} className="font-semibold" />
            {t(` by ${fmtDate(b.due_date, "en", false)} (${days} days).`, `（还剩 ${days} 天）`)}{b.minimum_payment_minor ? <span className="text-fg-3">{t(" Minimum ", " 最低还款 ")}<Money minor={b.minimum_payment_minor} /></span> : null}</> });
    } else if ((a.balance_minor ?? 0) > 0) {
      out.push({ key: `credit${a.account_id}`, icon: <CreditCard />, tone: "good", to: "/cards",
        text: <>{t(`${nm} is `, `${nm} 有 `)}<Money minor={a.balance_minor!} className="font-semibold" />{t(" in credit — nothing to pay this cycle.", " 溢缴款，本期无需还款。")}</> });
    }
  }
  if (comparable && c.expense_minor > 0 && k.expense.previous > 0) {
    const diff = c.expense_minor - k.expense.previous;
    const pct = (Math.abs(diff) / k.expense.previous) * 100;
    if (pct >= 5) out.push({ key: "change", icon: diff > 0 ? <TrendingUp /> : <TrendingDown />, tone: diff > 0 ? "bad" : "good",
      text: <>{diff > 0 ? t("You spent ", "比上一期多花了 ") : t("You spent ", "比上一期少花了 ")}<Money minor={Math.abs(diff)} className="font-semibold" />
        {t(` ${diff > 0 ? "more" : "less"} than the period before (${diff > 0 ? "+" : "−"}${fmtPct(pct, 0)}).`, `（${diff > 0 ? "+" : "−"}${fmtPct(pct, 0)}）。`)}</> });
  }
  if (c.provisional_minor > 0) {
    const share = c.expense_minor > 0 ? (c.provisional_minor / c.expense_minor) * 100 : 0;
    out.unshift({ key: "provisional", icon: <Inbox />, tone: share >= 30 ? "warning" : undefined, to: "/review", action: t("Confirm", "去确认"),
      text: <>{t("", "花费中有 ")}<Money minor={c.provisional_minor} className="font-semibold" />
        {t(` of this is still waiting for your review (transfers with no confirmed purpose, uncategorised purchases) and is counted as spending for now. Confirm them — transfers to your own accounts drop out — and the total gets accurate.`,
          `还在待审核（未确认用途的转账、未分类的消费等），暂时算作花费。确认之后（比如转给自己账户的会被剔除），花费就准确了。`)}
        {share >= 1 && <span className="text-fg-3">{t(` (${fmtPct(share, 0)} of spending)`, `（占花费 ${fmtPct(share, 0)}）`)}</span>}</> });
  }
  const cats: any[] = d.categories || [];
  if (cats[0]) {
    const top = cats[0], nm = lang === "zh" && top.name_zh ? top.name_zh : top.name;
    out.push({ key: "topcat", icon: <ShoppingBag />, to: `/transactions?category_ids=${top.category_id}&start=${k.period.start}&end=${k.period.effective_end}`,
      text: <>{t(`Most went on ${nm}: `, `花得最多的是${nm}：`)}<Money minor={top.amount_minor} className="font-semibold" />{t(`, ${fmtPct(top.share_pct, 0)} of spending.`, `，占 ${fmtPct(top.share_pct, 0)}。`)}</> });
    const riser = !comparable ? undefined : cats.filter((x) => x.change_pct != null && Number(x.change_pct) >= 25 && x.amount_minor >= 3000 && x !== top)
      .sort((a, b) => Number(b.change_pct) - Number(a.change_pct))[0];
    if (riser) {
      const rn = lang === "zh" && riser.name_zh ? riser.name_zh : riser.name;
      out.push({ key: "riser", icon: <TrendingUp />, tone: "bad", to: `/transactions?category_ids=${riser.category_id}&start=${k.period.start}&end=${k.period.effective_end}`,
        text: <>{t(`${rn} rose ${fmtPct(Number(riser.change_pct), 0)} to `, `${rn}涨了 ${fmtPct(Number(riser.change_pct), 0)}，到 `)}<Money minor={riser.amount_minor} className="font-semibold" />{t(".", "。")}</> });
    }
  }
  const m = (d.merchants || [])[0];
  if (m && m.count >= 3) out.push({ key: "merchant", icon: <Store />, to: `/transactions?merchant_id=${m.merchant_id}&start=${k.period.start}&end=${k.period.effective_end}`,
    text: <>{t(`Most often: ${m.name}, ${m.count} times, `, `最常去：${m.name}，${m.count} 次，共 `)}<Money minor={m.amount_minor} className="font-semibold" />{t(" in total.", "。")}</> });
  const big = (d.largest || [])[0];
  if (big) out.push({ key: "largest", icon: <Receipt />,
    text: <>{t("Largest single spend: ", "最大一笔：")}{big.merchant || big.description} <Money minor={big.recognised_minor} className="font-semibold" />
      <span className="text-fg-3">{t(` on ${fmtDate(big.date, "en", false)}`, `（${fmtDate(big.date, "zh", false)}）`)}</span></> });
  if (c.money_in_minor > 0 && (c.income_minor > 0 || incomeCovered(w, k.period.start, k.period.end))) out.push({
    key: "saved", icon: <Scale />, tone: c.net_flow_minor >= 0 ? "good" : "bad", to: "/analytics/cashflow",
    text: c.net_flow_minor >= 0
      ? <>{t("More came in than went out: ", "钱进比钱出多 ")}<Money minor={c.net_flow_minor} className="font-semibold" />{t(".", "，这段时间你的钱变多了。")}</>
      : <>{t("More went out than came in: ", "钱出比钱进多 ")}<Money minor={-c.net_flow_minor} className="font-semibold" />{t(".", "，这段时间你的钱变少了。")}</> });
  else if (c.expense_minor > 0 && !c.income_minor) out.push({ key: "noincome", icon: <Inbox />, to: "/import", action: t("Import", "导入"),
    tone: incomeCovered(w, k.period.start, k.period.end) ? undefined : "warning",
    text: incomeCovered(w, k.period.start, k.period.end)
      ? t("No income recorded in this period — your salary may arrive in an account whose statement isn't imported yet.", "这段时间没有记录到收入——工资可能进了还没导入账单的账户。")
      : t("Only card statements cover this period, so income and what you kept can't be worked out yet. Import the statement of the account your salary goes into.",
          "这段时间只有信用卡账单，所以算不出收入和结余。导入工资入账账户的账单后就能算了。") });
  if (d.investment?.buys > 0 && !w.groups.some((g) => g.kind === "investments")) out.push({ key: "fund", icon: <Sparkles />, to: "/investments", action: t("Add fund", "添加基金"),
    text: <>{t("You bought funds for ", "这段时间买入基金 ")}<Money minor={d.investment.buys} className="font-semibold" />{t(" — add them to track their value.", "，添加后可以跟踪它们的价值。")}</> });
  if (d.review_open > 0) out.push({ key: "review", icon: <Inbox />, to: "/review", action: t("Review", "去确认"),
    text: t(`${d.review_open} transactions need a quick check (category or transfer).`, `有 ${d.review_open} 笔交易需要你确认分类或是否为转账。`) });
  return out.slice(0, 7);
}

export function Findings({ items }: { items: Finding[] }) {
  const t = useT();
  return (
    <Card className="h-full min-w-0">
      <CardHeader title={t("Worth knowing", "值得注意")} subtitle={t("Worked out from your statements", "根据你的账单算出")} />
      <CardBody>
        {!items.length ? <EmptyState compact icon={<Sparkles />} title={t("Nothing stands out yet", "暂时没有特别的发现")} body={t("Findings appear once a period has spending.", "这段时间有消费后，这里会列出发现。")} /> : (
          <ul className="space-y-1">
            {items.map((f) => {
              const body = (
                <>
                  <span className={cn("mt-0.5 grid size-7 shrink-0 place-items-center rounded-full [&_svg]:size-3.5",
                    f.tone === "warning" ? "bg-warning-soft text-warning" : f.tone === "good" ? "bg-success-soft text-positive" : f.tone === "bad" ? "bg-danger-soft text-negative" : "bg-[rgb(118_118_128/0.12)] text-fg-2")}>{f.icon}</span>
                  <span className="min-w-0 flex-1 text-[13px] leading-relaxed text-fg-2 sensitive">{f.text}</span>
                  {f.to && <span className="mt-1 shrink-0 text-[12px] font-medium text-primary">{f.action || <ArrowRight className="size-3.5 text-fg-3 group-hover:text-primary" />}</span>}
                </>
              );
              return (
                <li key={f.key}>
                  {f.to ? <Link to={f.to} className="group flex items-start gap-3 rounded-[12px] px-2 py-2 hover:bg-[rgb(118_118_128/0.08)]">{body}</Link>
                    : <div className="flex items-start gap-3 px-2 py-2">{body}</div>}
                </li>
              );
            })}
          </ul>
        )}
      </CardBody>
    </Card>
  );
}

/* ------------------------------------------------------------------ money in and out */
const FLOW_LINE: Record<string, { l: [string, string]; sub?: [string, string] }> = {
  transfers_in: { l: ["Transfers in", "转账转入"], sub: ["PayNow / FAST from people or accounts not imported", "别人或未导入的账户经 PayNow / FAST 转给你"] },
  salary: { l: ["Salary and bonus", "工资和奖金"] },
  interest: { l: ["Interest and dividends", "利息和分红"] },
  refunds: { l: ["Refunds and reimbursements", "退款和报销"] },
  other_in: { l: ["Other money in", "其他进账"] },
  transfers_out: { l: ["Transfers out", "转账转出"], sub: ["PayNow / FAST to people or accounts not imported", "经 PayNow / FAST 转给别人或未导入的账户"] },
  card_spending: { l: ["Card purchases", "刷卡消费"] },
  bank_payments: { l: ["Paid from bank accounts", "银行账户直接付款"], sub: ["GIRO, debit card and bill payments", "GIRO、借记卡、账单付款"] },
  cash: { l: ["Cash and e-wallet top-ups", "取现和电子钱包充值"] },
  tax: { l: ["Tax and government", "税费和政府款项"], sub: ["e.g. CPF, IRAS", "如 CPF、IRAS"] },
  other_out: { l: ["Other money out", "其他支出"] },
};
const RECON: Record<string, [string, string]> = {
  reconciled: ["Balances match", "余额对上"], partially_reconciled: ["Partly checked", "部分核对"],
  mismatch: ["Balances don't match", "余额对不上"], requires_review: ["Needs a look", "需要检查"],
  unavailable: ["No balances on statement", "账单上没有余额，无法核对"],
};

/** 结余 line by line, so every figure on the overview can be traced to rows on a statement. */
export function MoneyFlowCard({ d }: { d: Dash }) {
  const t = useT();
  const { lang } = useApp();
  const label = usePeriodLabel();
  const f = d.flow;
  if (!f) return null;
  const p = d.kpis.period;
  const href = (dir: "in" | "out", x: any) => `/transactions?start=${p.start}&end=${p.effective_end}&flag=counted&direction=${dir}`
    + `&txn_types=${x.txn_types.join(",")}&account_ids=${x.account_ids.join(",")}`;
  const balance = (minor: number | null, card: boolean) => minor == null ? "—" : !card ? fmtMoney(minor)
    : minor < 0 ? t(`owed ${fmtMoney(-minor)}`, `欠 ${fmtMoney(-minor)}`) : minor > 0 ? t(`${fmtMoney(minor)} in credit`, `多还 ${fmtMoney(minor)}`) : t("nothing owed", "无欠款");
  const nc = f.not_counted;
  const left = [
    nc.own_transfers_count > 0 && t(`between your own accounts ${fmtMoney(nc.own_transfers_minor)} (${nc.own_transfers_count})`, `自己账户之间转账 ${fmtMoney(nc.own_transfers_minor)}（${nc.own_transfers_count} 笔）`),
    nc.card_repayments_count > 0 && t(`card repayments ${fmtMoney(nc.card_repayments_minor)} (${nc.card_repayments_count})`, `信用卡还款 ${fmtMoney(nc.card_repayments_minor)}（${nc.card_repayments_count} 笔）`),
    nc.investment_buys_minor > 0 && t(`funds bought ${fmtMoney(nc.investment_buys_minor)} (still yours)`, `买基金 ${fmtMoney(nc.investment_buys_minor)}（钱还是你的）`),
    nc.investment_sales_minor > 0 && t(`funds sold ${fmtMoney(nc.investment_sales_minor)}`, `卖基金 ${fmtMoney(nc.investment_sales_minor)}`),
  ].filter(Boolean) as string[];
  const column = (dir: "in" | "out", title: string, total: number, rows: any[]) => (
    <div className="min-w-0">
      <div className="flex items-baseline justify-between border-b border-[var(--glass-edge)] pb-2">
        <span className="text-[13px] font-semibold text-fg">{title}</span>
        <span className="num sensitive text-[15px] font-semibold text-fg">{fmtMoney(total)}</span>
      </div>
      {!rows.length ? <p className="py-3 text-[12.5px] text-fg-3">{t("Nothing in this period", "这段时间没有")}</p> : (
        <ul>
          {rows.map((x) => {
            const meta = FLOW_LINE[x.key] || { l: [x.key, x.key] };
            return (
              <li key={x.key}>
                <Link to={href(dir, x)} className="group -mx-2 flex items-center gap-3 rounded-[10px] px-2 py-2 hover:bg-[rgb(118_118_128/0.08)]">
                  <span className="min-w-0 flex-1">
                    <span className="block text-[13px] text-fg">{t(...meta.l)} <span className="text-[11.5px] text-fg-3">{t(`${x.count} rows`, `${x.count} 笔`)}</span></span>
                    {meta.sub && <span className="block truncate text-[11.5px] text-fg-3">{t(...meta.sub)}</span>}
                  </span>
                  <span className="num sensitive text-[13.5px] font-medium text-fg">{fmtMoney(x.minor)}</span>
                  <ArrowRight className="size-3.5 shrink-0 text-fg-3 opacity-0 group-hover:opacity-100" />
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
  return (
    <Card id="money-flow" className="min-w-0 scroll-mt-4">
      <CardHeader title={t(`Where the money came from and went · ${label}`, `钱从哪来、到哪去 · ${label}`)}
        subtitle={t("Every amount that actually moved in your accounts, whatever its category. Tap a line to see its transactions.",
          "按账单里每一笔实际进出的钱算，和分类无关。点任意一行可以看到对应的交易。")} />
      <CardBody className="space-y-4">
        <div className="grid gap-x-8 gap-y-5 md:grid-cols-2">
          {column("in", t("Money in", "钱进"), f.money_in_minor, f.in)}
          {column("out", t("Money out", "钱出"), f.money_out_minor, f.out)}
        </div>
        <div className="flex flex-wrap items-baseline justify-between gap-2 rounded-[12px] bg-[rgb(118_118_128/0.08)] px-4 py-3">
          <span className="text-[13px] text-fg-2">
            {t("Net = money in − money out", "结余 = 钱进 − 钱出")}
            <span className="ml-2 num sensitive text-fg-3">{fmtMoney(f.money_in_minor)} − {fmtMoney(f.money_out_minor)}</span>
          </span>
          <span className="text-right">
            <span className={cn("num sensitive text-[19px] font-semibold tracking-[-0.02em]", f.net_flow_minor < 0 ? "text-negative" : f.net_flow_minor > 0 ? "text-positive" : "text-fg")}>
              {fmtMoney(f.net_flow_minor, { sign: "always" })}</span>
            <span className="ml-2 text-[12.5px] text-fg-3">{f.net_flow_minor >= 0 ? t("your money grew", "钱变多了") : t("your money shrank", "钱变少了")}</span>
          </span>
        </div>
        {left.length > 0 && <p className="text-[12px] leading-relaxed text-fg-3">
          {t("Not counted, because the money stayed yours: ", "不算在内（钱还是你的）：")}{left.join(t(" · ", " · "))}</p>}
        {(f.statements.length > 0 || f.gaps.length > 0) && (
          <div className="border-t border-[var(--glass-edge)] pt-3">
            <p className="mb-1.5 text-[12.5px] font-medium text-fg-2">{t("Checked against your statements", "和银行账单核对")}</p>
            <ul className="space-y-1">
              {f.statements.map((st: any) => {
                const card = st.account_type === "credit_card";
                const ok = st.status === "reconciled";
                return (
                  <li key={st.statement_id} className="flex flex-wrap items-baseline gap-x-2 text-[12px] text-fg-3">
                    <span className={cn("font-medium", ok ? "text-positive" : "text-warning")}>{ok ? "✓" : "!"}</span>
                    <span className="text-fg-2">{st.account}</span>
                    <span>{fmtDate(st.period_start, lang, false)} – {fmtDate(st.period_end, lang, false)}</span>
                    <span className="num sensitive">{balance(st.opening_minor, card)} → {balance(st.closing_minor, card)}</span>
                    <span>· {t(`${st.records} rows`, `${st.records} 笔`)} · {t(...(RECON[st.status] || [st.status, st.status]))}</span>
                  </li>
                );
              })}
              {f.gaps.map((g: any) => (
                <li key={g.account + g.start} className="flex flex-wrap items-baseline gap-x-2 text-[12px] text-warning">
                  <span className="font-medium">!</span>
                  <span>{t(`${g.account}: ${fmtDate(g.start, lang, false)} – ${fmtDate(g.end, lang, false)} is outside the statements imported, so money from those days may be missing.`,
                    `${g.account}：${fmtDate(g.start, lang, false)}–${fmtDate(g.end, lang, false)} 不在已导入的账单期内，这几天可能有进出还没算进来。`)}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </CardBody>
    </Card>
  );
}

/* ------------------------------------------------------------------ month by month */
export function MonthTable({ d, w, onMonth }: { d: Dash; w?: WealthOverview; onMonth: (ym: string) => void }) {
  const t = useT();
  const { lang, filters } = useApp();
  const rows = (d.trend || []).filter((m: any) => m.has_data || m.investment).slice().reverse();
  const inRange = (ym: string) => ym >= filters.start.slice(0, 7) && ym <= filters.end.slice(0, 7);
  const noBank = <span className="text-fg-3" title={t("No bank account statement", "没有银行账户账单")}>—</span>;
  return (
    <Card className="min-w-0">
      <CardHeader title={t("Month by month", "每月收支")} subtitle={t("Money in, money out, and whether your money grew", "每月钱进、钱出，以及钱是变多还是变少了")} />
      <div className="overflow-x-auto px-2 pb-3">
        {!rows.length ? <EmptyState compact title={t("No months with statements yet", "还没有带账单的月份")} /> : (
          <table className="w-full min-w-[560px] text-right text-[13px]">
            <thead><tr className="text-[12px] text-fg-3">
              <th className="px-3 py-2 text-left font-medium">{t("Month", "月份")}</th>
              <th className="px-3 py-2 font-medium">{t("Money in", "钱进")}</th>
              <th className="px-3 py-2 font-medium">{t("Money out", "钱出")}</th>
              <th className="px-3 py-2 font-medium" title={NET_EXPLAINED(t)}>{t("Net", "结余")}</th>
              <th className="px-3 py-2 font-medium">{t("of which spent", "其中花费")}</th>
              <th className="px-3 py-2 font-medium">{t("Invested", "投资买入")}</th>
            </tr></thead>
            <tbody>
              {rows.map((m: any) => {
                const [ms, me] = monthBounds(parseISO(m.month + "-01"));
                const known = m.income_minor > 0 || incomeCovered(w, ms, me);
                return (
                  <tr key={m.month} className={cn("border-t border-[var(--glass-edge)]", inRange(m.month) && "bg-primary-soft/50")}>
                    <td className="text-left"><button className="whitespace-nowrap rounded-md px-3 py-2.5 font-medium text-primary hover:underline" onClick={() => onMonth(m.month)}>{fmtMonth(m.month, lang)}</button></td>
                    <td className="num sensitive whitespace-nowrap px-3">{known ? fmtMoney(m.money_in_minor) : noBank}</td>
                    <td className="num sensitive whitespace-nowrap px-3">{known ? fmtMoney(m.money_out_minor) : noBank}</td>
                    <td className={cn("num sensitive whitespace-nowrap px-3 font-medium", !known ? "" : m.net_flow_minor < 0 ? "text-negative" : m.net_flow_minor > 0 ? "text-positive" : "text-fg")}>
                      {known ? fmtMoney(m.net_flow_minor, { sign: "always" }) : noBank}</td>
                    <td className="num sensitive whitespace-nowrap px-3 text-fg-2">{fmtMoney(m.expense_minor)}</td>
                    <td className="num sensitive whitespace-nowrap px-3 text-fg-2">{m.investment?.buys ? fmtMoney(m.investment.buys) : "—"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        {rows.some((m: any) => { const [ms, me] = monthBounds(parseISO(m.month + "-01")); return !(m.income_minor > 0 || incomeCovered(w, ms, me)); }) && (
          <p className="px-3 pt-2 text-[12px] text-fg-3">{t("— means only card statements cover that month: money in, money out and net aren't known yet.", "— 表示那个月只有信用卡账单，钱进、钱出和结余暂时算不出来。")}</p>
        )}
      </div>
    </Card>
  );
}

export function SelectedAccountsChip({ w }: { w?: WealthOverview }) {
  const t = useT();
  const { filters, setFilters } = useApp();
  if (!filters.accounts.length) return null;
  const names = (w?.groups || []).flatMap((g) => g.accounts).filter((a) => filters.accounts.includes(a.account_id)).map((a) => productName(a));
  return (
    <button onClick={() => setFilters({ accounts: [] })} className="inline-flex items-center gap-1.5 rounded-full bg-primary px-3 py-1 text-[12.5px] font-medium text-white">
      {t("Only ", "只看 ")}{names.join(", ") || t(`${filters.accounts.length} accounts`, `${filters.accounts.length} 个账户`)}
      <span aria-hidden className="text-white/80">✕</span><span className="sr-only">{t("Show all", "显示全部")}</span>
    </button>
  );
}

export type { AccountRow };

/** Statements arrive monthly, so the current month is usually still empty: open once on the latest month the
 *  statements fully cover. After that the period the person picks is kept (shared by Overview and Cards). */
export function useOpenOnSuggestedPeriod(w?: WealthOverview, skip = false) {
  const { filters, setFilters } = useApp();
  const sp = w?.suggested_period;
  useEffect(() => {
    if (!sp || skip || readPref("overview.periodChosen", false)) return;
    writePref("overview.periodChosen", true);
    if (sp.start !== filters.start || sp.end !== filters.end) setFilters({ preset: matchPreset(sp) ?? "custom", start: sp.start, end: sp.end });
  }, [sp?.start, sp?.end]); // eslint-disable-line react-hooks/exhaustive-deps
}
