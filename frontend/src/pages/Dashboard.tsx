import { MonthlyBrief } from "@/components/Subscription";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle, ArrowRight, CalendarClock, ChevronDown, ChevronUp, Inbox, LayoutGrid, PiggyBank, Plus, RefreshCw, Scale, Sparkles, Target,
  TrendingDown, TrendingUp, Upload, Wallet, Landmark,
} from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { Link, useNavigate, useLocation } from "react-router";
import { toast } from "sonner";
import { Wallet as WalletStrip } from "@/components/cardface";
import { CoverageNote, Delta, EmptyState, ErrorState, KpiCard, LoadingBlock, Money, PageHeader, SectionTitle } from "@/components/common";
import {
  CoverageHint, Findings, Hero, MoneyFlowCard, MonthTable, PeriodBar, ReReadBanner, SelectedAccountsChip, SpendHistory, WhereItWent, matchPreset, prevCovered, useOpenOnSuggestedPeriod,
  NET_EXPLAINED, useFindings, usePeriodLabel, type BalanceTarget,
} from "@/components/overview";
import { TransactionDrawer } from "@/components/txn/TransactionDrawer";
import { CategoryBadge } from "@/components/txn/badges";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/controls";
import { Badge, Card, CardBody, CardHeader, ProgressBar, Skeleton } from "@/components/ui/core";
import { Dialog, Tip } from "@/components/ui/overlays";
import { AddFundDialog, SetBalanceDialog, SpendByAccountList, useWealthOverview } from "@/components/wealth";
import { api } from "@/lib/api";
import { monthBounds, fmtDate, fmtMoney, fmtPct, parseISO } from "@/lib/format";
import { useApp, useFilterParams, useT } from "@/lib/store";
import { cn, writePref } from "@/lib/utils";

const WIDGETS: { id: string; en: string; zh: string }[] = [
  { id: "attention", en: "Needs attention", zh: "待处理事项" },
  { id: "heatmap", en: "Spending calendar", zh: "支出日历" },
  { id: "budgets", en: "Budget progress", zh: "预算进度" },
  { id: "upcoming", en: "Upcoming payments", zh: "即将到期的付款" },
  { id: "goals", en: "Financial goals", zh: "财务目标" },
  { id: "insights", en: "Insights & monthly summary", zh: "洞察与月度总结" },
];


export default function Dashboard() {
  const t = useT();
  const { lang, filters, setFilters } = useApp();
  const params = useFilterParams(useMemo(() => ({ trend_months: "12" }), []));
  const q = useQuery({ queryKey: ["dashboard", params], queryFn: () => api.get("/api/dashboard", params),
    refetchInterval: (query) => ((query.state.data as any)?.imports_active ? 3000 : false) });
  const busy = !!(q.data as any)?.imports_active;
  const wq = useWealthOverview(useFilterParams(), busy);
  const [txnId, setTxnId] = useState<number | null>(null);
  const [customise, setCustomise] = useState(false);
  const [balanceFor, setBalanceFor] = useState<BalanceTarget | null>(null);
  const [addFund, setAddFund] = useState(false);
  const nav = useNavigate();
  const d = q.data;
  const w = wq.data;
  const imported = useLocation().state?.imported;
  const [dismissed, setDismissed] = useState(false);
  const findings = useFindings(d, w);
  const periodLabel = usePeriodLabel();
  const toMonth = (ym: string) => {
    const [start, end] = monthBounds(parseISO(ym + "-01"));
    writePref("overview.periodChosen", true);
    setFilters({ preset: matchPreset({ start, end }) ?? "custom", start, end });
    setDismissed(true);
  };
  // Statements arrive monthly, so the current month is usually still empty: open once on the latest month
  // the statements fully cover. After that the period the person picks is kept.
  useOpenOnSuggestedPeriod(w, !!imported);

  const hidden: string[] = d?.settings?.hidden_widgets || [];
  const savedOrder: string[] = d?.settings?.order?.length ? d.settings.order : [];
  const order = [...savedOrder.filter((id) => WIDGETS.some((x) => x.id === id)), ...WIDGETS.map((x) => x.id).filter((id) => !savedOrder.includes(id))];
  const visible = (id: string) => !hidden.includes(id);

  if (q.error) return <ErrorState error={q.error} onRetry={() => q.refetch()} />;
  if (wq.error) return <ErrorState error={wq.error} onRetry={() => wq.refetch()} />;
  if (d && w && !d.has_data && !w.groups.length) return <EmptyDashboard onAddFund={() => setAddFund(true)} addFund={addFund} closeFund={() => setAddFund(false)} />;

  const period = d?.kpis?.period;
  const txnsFor = (extra: string) => nav(`/transactions?${extra}&start=${period.start}&end=${period.effective_end}`);
  const widgets: Record<string, ReactNode> = d ? {
    heatmap: <HeatmapCard key="heatmap" days={d.heatmap} onDay={(day) => nav(`/transactions?start=${day}&end=${day}&direction=out`)} />,
    attention: <AttentionCard key="attention" d={d} />,
    budgets: <BudgetsCard key="budgets" budgets={d.budgets} />,
    upcoming: <UpcomingCard key="upcoming" items={d.upcoming} />,
    goals: <GoalsCard key="goals" goals={d.goals} />,
    insights: <InsightsCard key="insights" insights={d.insights} summary={d.summary} />,
  } : {};
  const wide = new Set(["heatmap"]);
  const ordered = order.filter((id) => widgets[id] && visible(id));
  const monthMode = filters.start.slice(0, 7) === filters.end.slice(0, 7) && filters.start.endsWith("-01");

  return (
    <div>
      <PageHeader title={t("Overview", "总览")}
        subtitle={w ? t(`Your banks, cards and investments, as of ${fmtDate(w.as_of, lang)}.`, `你的银行、信用卡和投资，截至 ${fmtDate(w.as_of, lang)}。`) : " "}
        actions={<PeriodBar />} />
      {d?.kpis?.current?.missing_fx > 0 && (
        <p role="status" className="mb-4 text-sm text-warning">
          {t(`Totals are incomplete. ${d.kpis.current.missing_fx} transactions have no exchange rate.`,
             `合计不完整。本期有 ${d.kpis.current.missing_fx} 笔交易缺少汇率，尚未计入。`)}
        </p>
      )}
      {imported && !dismissed && filters.start === imported.start && <div role="status" className="mb-4 flex flex-wrap items-center gap-3 rounded-[14px] border border-primary/15 bg-primary-soft/80 px-4 py-3 text-sm text-primary-soft-fg">
        <span className="flex-1 font-medium">{imported.banks && imported.banks + ": "}{t(`imported ${imported.files} statements with ${imported.count} new transactions across all months.`, `已导入 ${imported.files} 份账单，各月共新增 ${imported.count} 笔交易。`)}</span>
        <Link to="/history" className="underline">{t("Import details", "导入详情")}</Link>
        <Button size="sm" variant="ghost" onClick={() => setDismissed(true)}>{t("Dismiss", "关闭")}</Button>
      </div>}
      {w && (w.outdated_statements.length > 0 || w.suggested_period) && <div className="mb-4 space-y-2.5">
        <ReReadBanner w={w} />
        <CoverageHint w={w} />
      </div>}

      {!w ? <Skeleton className="h-[300px] rounded-[24px]" /> : <Hero w={w} d={d} onFix={setBalanceFor} />}
      {d?.flow && <div className="mt-4"><MoneyFlowCard d={d} /></div>}

      <SectionTitle actions={<>
        <SelectedAccountsChip w={w} />
        <Button asChild variant="ghost" size="sm"><Link to="/cards">{t("Card bills", "信用卡账单")}</Link></Button>
        <Button asChild variant="ghost" size="sm"><Link to="/accounts">{t("Manage", "管理")}</Link></Button>
      </>}>
        {t("Cards and accounts", "卡与账户")}
        <span className="ml-2 hidden text-[12.5px] font-normal tracking-normal text-fg-3 sm:inline">{t("tap one to see only its spending", "点一张卡，下面只看它的消费")}</span>
      </SectionTitle>
      {!w ? <div className="flex gap-4">{[0, 1, 2].map((i) => <Skeleton key={i} className="aspect-[1.586] w-[236px] rounded-[15px]" />)}</div>
        : <WalletStrip w={w} selected={filters.accounts} onSelect={(ids) => setFilters({ accounts: ids })} onSetBalance={(a) => setBalanceFor(a)} />}

      <SectionTitle actions={<SelectedAccountsChip w={w} />}>
        {t(`Spending · ${periodLabel}`, `消费 · ${periodLabel}`)}
      </SectionTitle>
      {d?.coverage && <CoverageNote cov={d.coverage} className="mb-4" />}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1.55fr)_minmax(0,1fr)]">
        {!d ? <LoadingBlock h={340} /> : <SpendHistory d={d} w={w} onMonth={toMonth} />}
        {!d ? <LoadingBlock h={340} /> : <WhereItWent d={d} comparable={prevCovered(w, d)} onPick={(id) => txnsFor(`category_ids=${id}`)} />}
      </div>
      <div className="mt-4 grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
        <Card className="min-w-0">
          <CardHeader title={t("By card and account", "按卡和账户")}
            subtitle={w ? <span>{t("Total", "合计")} <Money minor={w.spending.total_minor} className="font-semibold text-fg" />
              {prevCovered(w, d) && <span className="ml-1.5"><Delta cur={w.spending.total_minor} prev={w.spending.prev_total_minor} goodWhen="down" label={t("vs before", "较上期")} /></span>}</span> : undefined} />
          <CardBody>{!w ? <LoadingBlock h={180} /> : <SpendByAccountList data={w} />}</CardBody>
        </Card>
        {!d || !w ? <LoadingBlock h={260} /> : <Findings items={findings} />}
      </div>
      {d && <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-3">
        <MerchantsCard items={d.merchants} onPick={(id) => txnsFor(`merchant_id=${id}`)} />
        <LargestCard items={d.largest} onPick={setTxnId} />
        <RecentCard items={d.recent} onPick={setTxnId} />
      </div>}
      {d && <div className="mt-4"><MonthTable d={d} w={w} onMonth={toMonth} /></div>}
      {d && !filters.accounts.length && monthMode && <div className="mt-4"><MonthlyBrief month={filters.end.slice(0, 7)} /></div>}

      {d && ordered.length > 0 && <>
        <SectionTitle actions={<Button variant="ghost" size="sm" onClick={() => setCustomise(true)}><LayoutGrid />{t("Customise", "自定义")}</Button>}>
          {t("More", "更多")}
        </SectionTitle>
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
          {ordered.map((id) => <div key={id} className={cn("min-w-0", wide.has(id) ? "xl:col-span-2" : "")}>{widgets[id]}</div>)}
        </div>
      </>}
      {d && <details className="mt-5">
        <summary className="py-2 text-sm font-medium text-primary">{t("More figures and comparisons", "更多指标与同期对比")}</summary>
        <Kpis d={d} />
      </details>}
      <TransactionDrawer id={txnId} onClose={() => setTxnId(null)} />
      {d && <CustomiseDialog open={customise} onOpenChange={setCustomise} hidden={hidden} order={order} />}
      <SetBalanceDialog account={balanceFor} onClose={() => setBalanceFor(null)} />
      <AddFundDialog open={addFund} onClose={() => setAddFund(false)} />
      <p className="mt-8 text-center text-[12px] text-fg-3">
        {filters.accounts.length ? t("Spending is filtered to the selected cards and accounts. ", "消费已按所选的卡和账户筛选。") : ""}
        {t("Balances come from your statements and the values you enter. Transfers, card repayments and investments are not counted as spending.", "余额来自账单和你手动填写的数值。转账、信用卡还款和投资不计入消费。")}
      </p>
    </div>
  );
}

function EmptyDashboard({ onAddFund, addFund, closeFund }: { onAddFund: () => void; addFund: boolean; closeFund: () => void }) {
  const t = useT();
  return (
    <div>
      <PageHeader title={t("Overview", "总览")} />
      <Card className="rounded-[26px]">
        <EmptyState icon={<Upload />} title={t("Start with your bank and card statements", "从银行和信用卡账单开始")}
          body={t("Import DBS and OCBC statements together. Each account and card then shows its balance and what it spent, and your total appears at the top.", "一起导入 DBS 和 OCBC 的账单。每个账户和卡都会显示余额和消费，顶部会显示你的总资产。")}
          action={<div className="flex flex-wrap justify-center gap-2">
            <Button asChild variant="primary" className="rounded-full"><Link to="/import"><Upload />{t("Import statements", "导入账单")}</Link></Button>
            <Button variant="soft" className="rounded-full" onClick={onAddFund}><Plus />{t("Add a unit trust", "添加 UT 基金")}</Button>
            <Button asChild variant="ghost" className="rounded-full"><Link to="/settings#demo">{t("Try demo data", "试用演示数据")}</Link></Button>
          </div>} />
      </Card>
      <AddFundDialog open={addFund} onClose={closeFund} />
    </div>
  );
}

function Kpis({ d }: { d: any }) {
  const t = useT();
  const k = d.kpis;
  const c = k.current;
  const partial = k.period.partial;
  const prevLabel = partial ? t("vs same days last month", "较上月同期") : t("vs last month", "较上月");
  const compareTip = (field: "income" | "expense", lowerIsBetter: boolean) => (
    <div className="space-y-0.5">
      <div>{t("Previous period", "上一期间")}: <b>{fmtMoney(k[field].previous)}</b></div>
      <div>{t("Same period last year", "去年同期")}: <b>{fmtMoney(k[field].last_year)}</b>{k[field].last_year_change_pct != null && ` (${fmtPct(k[field].last_year_change_pct, 1, true)})`}</div>
      {field === "expense" && <div>{t("3-month average (full months)", "近 3 个完整月平均")}: <b>{fmtMoney(k.rolling_3m_avg_expense_minor)}</b></div>}
      {field === "income" && <div>{t("3-month average (full months)", "近 3 个完整月平均")}: <b>{fmtMoney(k.rolling_3m_avg_income_minor)}</b></div>}
      {lowerIsBetter && c.provisional_minor > 0 && <div className="pt-1 opacity-80">{t("Includes provisional (unconfirmed) spending of ", "含待确认支出 ")}{fmtMoney(c.provisional_minor)}</div>}
    </div>
  );
  const nw = d.net_worth;
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <KpiCard label={t("Income", "收入")} icon={<TrendingUp />} value={<Money minor={c.income_minor} />}
          delta={<Delta cur={c.income_minor} prev={k.income.previous} goodWhen="up" />} sub={prevLabel} hint={compareTip("income", false)} />
        <KpiCard label={t("Expenses", "支出")} icon={<TrendingDown />} value={<Money minor={c.expense_minor} />}
          delta={<Delta cur={c.expense_minor} prev={k.expense.previous} goodWhen="down" />} sub={prevLabel} hint={compareTip("expense", true)}
          footnote={c.offsets_minor > 0 ? t(`After ${fmtMoney(c.offsets_minor)} of refunds/reimbursements`, `已扣除退款/报销 ${fmtMoney(c.offsets_minor)}`) : undefined} />
        <KpiCard label={t("Net", "结余")} icon={<Scale />} tone={c.net_flow_minor >= 0 ? "primary" : "default"}
          value={<span className={cn("num", c.net_flow_minor < 0 && "text-negative")}>{fmtMoney(c.net_flow_minor, { sign: "always" })}</span>}
          sub={t(`In ${fmtMoney(c.money_in_minor)} − out ${fmtMoney(c.money_out_minor)}`, `钱进 ${fmtMoney(c.money_in_minor)} − 钱出 ${fmtMoney(c.money_out_minor)}`)}
          hint={NET_EXPLAINED(t)} />
        <KpiCard label={t("Invested", "投资买入")} icon={<Target />} value={<Money minor={d.investment?.buys ?? 0} />}
          sub={t("Not counted as money out — it is still yours", "不算钱出——钱还是你的")} />
      </div>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <KpiCard label={t("Available budget", "可用预算")} icon={<Wallet />}
          value={d.available_budget_minor == null ? <span className="text-fg-3 text-base font-medium">{t("No budgets", "未设置预算")}</span> : <Money minor={d.available_budget_minor} />}
          sub={d.available_budget_minor != null ? t("left this period", "本期剩余") : undefined} />
        <KpiCard label={t("Average daily spending", "日均支出")} icon={<CalendarClock />} value={<Money minor={c.avg_daily_expense_minor} />}
          sub={t(`over ${c.days} days`, `共 ${c.days} 天`)} />
        <KpiCard label={t("Projected month-end spending", "预计月末支出")} icon={<TrendingDown />}
          value={d.forecast ? <Money minor={d.forecast.projection_minor} /> : <span className="text-fg-3">—</span>}
          sub={d.forecast ? `${fmtMoney(d.forecast.range_low_minor, { compact: true })} – ${fmtMoney(d.forecast.range_high_minor, { compact: true })}` : t("Only for the current month", "仅适用于当月")}
          hint={d.forecast ? <div>{d.forecast.assumptions?.map((a: string, i: number) => <div key={i}>• {a}</div>)}</div> : undefined} />
        <KpiCard label={t("Net worth", "净资产")} icon={<Landmark />} value={<Money minor={nw.net_worth_minor} />}
          sub={nw.complete ? `${t("Assets", "资产")} ${fmtMoney(nw.assets_minor, { compact: true })} · ${t("Debts", "负债")} ${fmtMoney(nw.liabilities_minor, { compact: true })}` : t("Some balances unknown", "部分余额未知")} />
      </div>
    </div>
  );
}

function HeatmapCard({ days, onDay }: { days: any[]; onDay: (d: string) => void }) {
  const t = useT();
  const { lang } = useApp();
  const max = Math.max(1, ...days.filter((d) => d.status !== "future").map((d) => d.amount_minor));
  const level = (v: number) => (v <= 0 ? 0 : Math.min(5, 1 + Math.floor((Math.sqrt(v / max)) * 4.999)));
  const first = days[0] ? parseISO(days[0].date) : new Date();
  const lead = (first.getDay() + 6) % 7; // Monday-first
  const multiMonth = days.length > 45;
  const dows = lang === "zh" ? ["一", "二", "三", "四", "五", "六", "日"] : ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const cell = (d: any) => {
    const st = d.status;
    const lv = level(d.amount_minor);
    const label = st === "future" ? t("Future date", "未来日期")
      : st === "missing" ? t("No statement coverage", "无账单覆盖")
        : d.count === 0 ? t("No spending", "无支出")
          : `${fmtMoney(d.amount_minor)} · ${d.count} ${t("transactions", "笔")}`;
    const tip = (
      <div>
        <b>{fmtDate(d.date, lang)}</b><br />
        {label}
        {d.count > 0 && <><br />{t("Largest", "最大")}: {fmtMoney(d.largest_minor)}<br />{t("Mostly", "主要")}: {d.dominant_category}</>}
        {st === "partial" && <><br /><span className="opacity-80">{t("Partial coverage", "部分覆盖")}</span></>}
      </div>
    );
    return (
      <Tip key={d.date} content={tip}>
        <button disabled={st === "future"} onClick={() => onDay(d.date)} aria-label={`${fmtDate(d.date, lang)}: ${label}`}
          className={cn("relative rounded-[4px] transition-transform hover:scale-[1.08] focus-visible:z-10 disabled:hover:scale-100",
            multiMonth ? "size-[13px]" : "h-[34px] w-full",
            st === "future" && "border border-dashed border-border-strong bg-transparent",
            st === "missing" && "bg-[repeating-linear-gradient(135deg,var(--surface-3)_0_3px,transparent_3px_6px)] ring-1 ring-inset ring-border-strong")}
          style={st === "future" || st === "missing" ? undefined : { background: `var(--heat-${lv})` }}>
          {!multiMonth && <span className={cn("absolute left-1 top-0.5 text-[10px] num", lv >= 4 ? "text-white/90" : "text-fg-3")}>{parseISO(d.date).getDate()}</span>}
        </button>
      </Tip>
    );
  };
  const legend = (
    <div className="flex flex-wrap items-center gap-3 text-[11px] text-fg-3">
      <span className="flex items-center gap-1">{t("Less", "少")}{[0, 1, 2, 3, 4, 5].map((i) => <span key={i} className="size-2.5 rounded-[3px]" style={{ background: `var(--heat-${i})` }} />)}{t("More", "多")}</span>
      <span className="flex items-center gap-1"><span className="size-2.5 rounded-[3px] bg-[repeating-linear-gradient(135deg,var(--surface-3)_0_2px,transparent_2px_4px)] ring-1 ring-inset ring-border-strong" />{t("No coverage", "无账单")}</span>
      <span className="flex items-center gap-1"><span className="size-2.5 rounded-[3px] border border-dashed border-border-strong" />{t("Future", "未来")}</span>
    </div>
  );
  return (
    <Card className="h-full">
      <CardHeader title={t("Spending calendar", "支出日历")} subtitle={t("Daily spending intensity — click a day for its transactions", "每日支出强度 — 点击日期查看交易")} actions={<div className="hidden sm:block">{legend}</div>} />
      <div className="px-4 pb-2 sm:hidden">{legend}</div>
      <CardBody>
        {multiMonth ? (
          <div className="overflow-x-auto pb-1">
            <div className="grid w-max grid-flow-col grid-rows-7 gap-[3px]">
              {Array.from({ length: lead }).map((_, i) => <span key={`l${i}`} className="size-[13px]" />)}
              {days.map(cell)}
            </div>
          </div>
        ) : (
          <div className="mx-auto max-w-[430px]">
            <div className="mb-1 grid grid-cols-7 gap-1.5 text-center text-[11px] text-fg-3">{dows.map((x) => <span key={x}>{x}</span>)}</div>
            <div className="grid grid-cols-7 gap-1.5">
              {Array.from({ length: lead }).map((_, i) => <span key={`l${i}`} />)}
              {days.map(cell)}
            </div>
          </div>
        )}
      </CardBody>
    </Card>
  );
}

function AttentionCard({ d }: { d: any }) {
  const t = useT();
  const items: { icon: ReactNode; text: ReactNode; to: string; tone: string }[] = [];
  if (d.review_open > 0) items.push({ icon: <Inbox />, text: t(`${d.review_open} transactions need your review`, `${d.review_open} 笔交易需要您审核`), to: "/review", tone: "warning" });
  if (d.coverage?.status === "incomplete") {
    const m = d.coverage.missing_days || 0, p = d.coverage.partial_days || 0;
    items.push({ icon: <AlertTriangle />, to: "/history", tone: "warning",
      text: m ? t(`No statement at all for ${m} day(s) in this period`, `本期有 ${m} 天没有任何账单`)
        : t(`Some accounts have no statement for ${p} day(s) in this period`, `本期有 ${p} 天部分账户缺少账单`) });
  }
  for (const b of (d.budgets || []).filter((b: any) => b.status === "exceeded" || b.status === "likely_to_exceed"))
    items.push({ icon: <PiggyBank />, text: b.status === "exceeded" ? t(`${b.name} budget exceeded`, `${b.name}预算已超支`) : t(`${b.name} budget likely to be exceeded`, `${b.name}预算可能超支`), to: "/budgets", tone: b.status === "exceeded" ? "danger" : "warning" });
  for (const u of d.unusual || []) items.push({ icon: <Sparkles />, text: u.title, to: "/insights", tone: "info" });
  if (d.imports_active > 0) items.push({ icon: <RefreshCw />, text: t(`${d.imports_active} import(s) processing`, `${d.imports_active} 个导入正在处理`), to: "/import", tone: "info" });
  return (
    <Card className="h-full">
      <CardHeader title={t("Needs attention", "待处理事项")} />
      <CardBody>
        {items.length === 0 ? <EmptyState compact icon={<Sparkles />} title={t("All clear", "一切正常")} body={t("Nothing needs your attention right now.", "目前没有需要处理的事项。")} /> : (
          <ul className="space-y-1.5">
            {items.slice(0, 7).map((it, i) => (
              <li key={i}>
                <Link to={it.to} className="flex items-center gap-2.5 rounded-md border border-border px-3 py-2 text-[13px] hover:bg-surface-2">
                  <span className={cn("[&_svg]:size-4", { warning: "text-warning", danger: "text-danger", info: "text-info" }[it.tone])}>{it.icon}</span>
                  <span className="min-w-0 flex-1">{it.text}</span>
                  <ArrowRight className="size-3.5 text-fg-3" />
                </Link>
              </li>
            ))}
          </ul>
        )}
      </CardBody>
    </Card>
  );
}

const BUDGET_TONE: Record<string, "danger" | "warning" | "primary"> = { exceeded: "danger", likely_to_exceed: "warning", approaching_limit: "warning", on_track: "primary" };

function BudgetsCard({ budgets }: { budgets: any[] }) {
  const t = useT();
  return (
    <Card className="h-full">
      <CardHeader title={t("Budgets", "预算")} actions={<Button asChild variant="link" size="sm"><Link to="/budgets">{t("Manage", "管理")}</Link></Button>} />
      <CardBody>
        {budgets.length === 0 ? <EmptyState compact icon={<PiggyBank />} title={t("No budgets yet", "尚未设置预算")} action={<Button asChild size="sm"><Link to="/budgets">{t("Create a budget", "创建预算")}</Link></Button>} /> : (
          <ul className="space-y-3">
            {budgets.slice(0, 5).map((b) => (
              <li key={b.id}>
                <div className="mb-1 flex items-baseline justify-between gap-2 text-[13px]">
                  <span className="min-w-0 truncate font-medium">{b.name}</span>
                  <span className="shrink-0 text-xs text-fg-3"><Money minor={b.spent_minor} className="text-fg" /> / <Money minor={b.available_minor} /></span>
                </div>
                <ProgressBar value={parseFloat(b.used_pct)} tone={BUDGET_TONE[b.status]} />
                <p className="mt-0.5 text-[11.5px] text-fg-3">
                  {b.remaining_minor >= 0 ? t(`${fmtMoney(b.remaining_minor)} left · ${b.remaining_days} days`, `剩余 ${fmtMoney(b.remaining_minor)} · ${b.remaining_days} 天`) : t(`${fmtMoney(-b.remaining_minor)} over`, `超支 ${fmtMoney(-b.remaining_minor)}`)}
                  {b.expected_overspend_minor > 0 && <span className="text-warning"> · {t(`projected over by ${fmtMoney(b.expected_overspend_minor)}`, `预计超支 ${fmtMoney(b.expected_overspend_minor)}`)}</span>}
                </p>
              </li>
            ))}
          </ul>
        )}
      </CardBody>
    </Card>
  );
}

function UpcomingCard({ items }: { items: any[] }) {
  const t = useT();
  const { lang } = useApp();
  return (
    <Card className="h-full">
      <CardHeader title={t("Upcoming payments", "即将到期的付款")} subtitle={t("Next 30 days, from recurring patterns", "未来 30 天（基于周期性规律）")} actions={<Button asChild variant="link" size="sm"><Link to="/recurring">{t("All", "全部")}</Link></Button>} />
      <CardBody>
        {items.length === 0 ? <EmptyState compact icon={<CalendarClock />} title={t("Nothing expected", "暂无预计付款")} /> : (
          <ul className="divide-y divide-border">
            {items.map((u, i) => (
              <li key={i} className="flex items-center gap-3 py-2 text-[13px]">
                <span className="w-14 shrink-0 text-xs text-fg-3">{fmtDate(u.date, lang, false)}</span>
                <span className="min-w-0 flex-1 truncate">{u.name}</span>
                {!u.confirmed && <Tip content={t("Detected automatically — confirm on the Recurring page", "自动检测 — 可在周期性支出页面确认")}><Badge tone="outline">{t("est.", "预估")}</Badge></Tip>}
                <Money minor={u.amount_minor} className="font-medium" />
              </li>
            ))}
          </ul>
        )}
      </CardBody>
    </Card>
  );
}

function MerchantsCard({ items, onPick }: { items: any[]; onPick: (id: number) => void }) {
  const t = useT();
  const max = Math.max(1, ...items.map((m) => m.amount_minor));
  return (
    <Card className="h-full">
      <CardHeader title={t("Top merchants", "主要商户")} />
      <CardBody>
        {items.length === 0 ? <EmptyState compact title={t("No merchant spending", "无商户支出")} /> : (
          <ul className="space-y-2">
            {items.slice(0, 7).map((m) => (
              <li key={m.merchant_id}>
                <button onClick={() => onPick(m.merchant_id)} className="w-full text-left">
                  <div className="flex items-baseline justify-between gap-2 text-[13px]">
                    <span className="min-w-0 truncate">{m.name}<span className="ml-1.5 text-[11px] text-fg-3">×{m.count}</span></span>
                    <Money minor={m.amount_minor} className="font-medium" />
                  </div>
                  <div className="mt-1 h-1 rounded-full bg-surface-3"><div className="h-1 rounded-full bg-primary/70" style={{ width: `${(m.amount_minor / max) * 100}%` }} /></div>
                </button>
              </li>
            ))}
          </ul>
        )}
      </CardBody>
    </Card>
  );
}

function TxnList({ items, onPick, recognised }: { items: any[]; onPick: (id: number) => void; recognised?: boolean }) {
  const { lang } = useApp();
  return (
    <ul className="divide-y divide-border">
      {items.map((r) => (
        <li key={r.id}>
          <button onClick={() => onPick(r.id)} className="flex w-full items-center gap-3 py-2 text-left text-[13px] hover:bg-surface-2">
            <span className="w-12 shrink-0 text-xs text-fg-3">{fmtDate(r.date, lang, false)}</span>
            <span className="min-w-0 flex-1">
              <span className="block truncate">{r.merchant || r.description}</span>
              <span className="block truncate"><CategoryBadge name={r.category} nameZh={r.category_zh} color={r.category_color} /></span>
            </span>
            <Money minor={recognised ? -r.recognised_minor : r.amount_minor} currency={recognised ? "SGD" : r.currency} tone="auto" className="font-medium" />
          </button>
        </li>
      ))}
    </ul>
  );
}

function LargestCard({ items, onPick }: { items: any[]; onPick: (id: number) => void }) {
  const t = useT();
  return (
    <Card className="h-full">
      <CardHeader title={t("Largest expenses", "最大支出")} />
      <CardBody>{items.length ? <TxnList items={items} onPick={onPick} recognised /> : <EmptyState compact title={t("No expenses", "无支出")} />}</CardBody>
    </Card>
  );
}

function RecentCard({ items, onPick }: { items: any[]; onPick: (id: number) => void }) {
  const t = useT();
  return (
    <Card className="h-full">
      <CardHeader title={t("Recent transactions", "最近交易")} actions={<Button asChild variant="link" size="sm"><Link to="/transactions">{t("View all", "查看全部")}</Link></Button>} />
      <CardBody><TxnList items={items.slice(0, 6)} onPick={onPick} /></CardBody>
    </Card>
  );
}

function GoalsCard({ goals }: { goals: any[] }) {
  const t = useT();
  return (
    <Card className="h-full">
      <CardHeader title={t("Goals", "财务目标")} actions={<Button asChild variant="link" size="sm"><Link to="/goals">{t("Manage", "管理")}</Link></Button>} />
      <CardBody>
        {goals.length === 0 ? <EmptyState compact icon={<Target />} title={t("No goals yet", "尚未设置目标")} action={<Button asChild size="sm"><Link to="/goals">{t("Add a goal", "添加目标")}</Link></Button>} /> : (
          <ul className="space-y-3">
            {goals.map((g) => (
              <li key={g.id}>
                <div className="mb-1 flex items-baseline justify-between gap-2 text-[13px]">
                  <span className="min-w-0 truncate font-medium">{g.name}</span>
                  <span className="text-xs text-fg-3 num">{fmtPct(Math.min(100, parseFloat(g.progress_pct)), 0)}</span>
                </div>
                <ProgressBar value={parseFloat(g.progress_pct)} tone={g.on_track ? "success" : "warning"} />
                <p className="mt-0.5 text-[11.5px] text-fg-3"><Money minor={g.current_minor} /> {t("of", "/")} <Money minor={g.target_minor} />{!g.on_track && g.target_date && ` · ${t("behind schedule", "落后于计划")}`}</p>
              </li>
            ))}
          </ul>
        )}
      </CardBody>
    </Card>
  );
}

function InsightsCard({ insights, summary }: { insights: any[]; summary: any }) {
  const t = useT();
  const { lang } = useApp();
  const params = useFilterParams(useMemo(() => ({ lang }), [lang]));
  const qc = useQueryClient();
  const gen = useMutation({
    mutationFn: () => api.post(`/api/dashboard/summary?start=${params.start}&end=${params.end}&lang=${lang}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["dashboard"] }),
    onError: (e: any) => toast.error(e.message),
  });
  return (
    <Card className="h-full">
      <CardHeader title={t("Insights", "洞察")} actions={<Button asChild variant="link" size="sm"><Link to="/insights">{t("All", "全部")}</Link></Button>} />
      <CardBody className="space-y-3">
        <div className="rounded-md border border-border bg-surface-2 p-3">
          <div className="mb-1 flex items-center justify-between">
            <span className="flex items-center gap-1.5 text-xs font-medium text-fg-3"><Sparkles className="size-3.5" />{t("Monthly summary", "月度总结")}</span>
            <Button variant="ghost" size="xs" loading={gen.isPending} onClick={() => gen.mutate()}><RefreshCw />{summary ? t("Refresh", "刷新") : t("Generate", "生成")}</Button>
          </div>
          {summary ? <p className="whitespace-pre-line text-[13px] leading-relaxed text-fg-2">{summary.text}</p>
            : <p className="text-[12.5px] text-fg-3">{t("Generate a plain-language summary of this period. Figures are computed exactly; AI (if enabled) only rewords them.", "生成本期的简明总结。数字均精确计算；AI（如已启用）只负责措辞。")}</p>}
          {summary && <p className="mt-1 text-[11px] text-fg-3">{summary.provider === "deterministic" ? t("Written from computed figures (no AI)", "根据计算结果生成（未使用 AI）") : t(`Phrased by ${summary.provider}; numbers verified`, `由 ${summary.provider} 措辞；数字已校验`)}</p>}
        </div>
        {insights.length === 0 ? <p className="text-[12.5px] text-fg-3">{t("No new insights for this period.", "本期暂无新洞察。")}</p> : (
          <ul className="space-y-2">
            {insights.slice(0, 4).map((i) => (
              <li key={i.id} className="text-[13px]">
                <p className="font-medium">{i.title}</p>
                <p className="text-[12.5px] text-fg-3">{i.body}</p>
              </li>
            ))}
          </ul>
        )}
      </CardBody>
    </Card>
  );
}

function CustomiseDialog({ open, onOpenChange, hidden, order }: { open: boolean; onOpenChange: (o: boolean) => void; hidden: string[]; order: string[] }) {
  const t = useT();
  const { lang } = useApp();
  const qc = useQueryClient();
  const full = [...order.filter((id) => WIDGETS.some((w) => w.id === id)), ...WIDGETS.map((w) => w.id).filter((id) => !order.includes(id))];
  const [o, setO] = useState(full);
  const [h, setH] = useState(hidden);
  const save = useMutation({
    mutationFn: () => api.put("/api/settings/dashboard", { hidden_widgets: h, order: o }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["dashboard"] }); onOpenChange(false); },
  });
  const move = (i: number, dir: -1 | 1) => {
    const j = i + dir;
    if (j < 0 || j >= o.length) return;
    const n = [...o];
    [n[i], n[j]] = [n[j], n[i]];
    setO(n);
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title={t("Customise dashboard", "自定义仪表盘")} description={t("Show, hide and reorder sections. KPI cards always stay at the top.", "显示、隐藏或调整版块顺序。KPI 卡片始终置顶。")}
      footer={<><Button variant="ghost" onClick={() => { setO(WIDGETS.map((w) => w.id)); setH([]); }}>{t("Reset", "重置")}</Button><Button variant="primary" loading={save.isPending} onClick={() => save.mutate()}>{t("Save", "保存")}</Button></>}>
      <ul className="space-y-1">
        {o.map((id, i) => {
          const w = WIDGETS.find((x) => x.id === id)!;
          return (
            <li key={id} className="flex items-center gap-3 rounded-md border border-border px-3 py-1.5">
              <Checkbox checked={!h.includes(id)} onChange={(v) => setH(v ? h.filter((x) => x !== id) : [...h, id])} label={w[lang]} />
              <span className="flex-1 text-[13px]">{w[lang]}</span>
              <Button variant="ghost" size="icon-sm" aria-label="Move up" onClick={() => move(i, -1)} disabled={i === 0}><ChevronUp /></Button>
              <Button variant="ghost" size="icon-sm" aria-label="Move down" onClick={() => move(i, 1)} disabled={i === o.length - 1}><ChevronDown /></Button>
            </li>
          );
        })}
      </ul>
    </Dialog>
  );
}
