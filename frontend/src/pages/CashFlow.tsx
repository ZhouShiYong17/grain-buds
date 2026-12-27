/* Cash flow: money actually moving in and out of bank accounts, wallets and deposits — distinct from recognised spending. */
import { useQuery } from "@tanstack/react-query";
import { ArrowDownLeft, ArrowUpRight, CalendarClock, Info, Scale, Wallet } from "lucide-react";
import { useMemo } from "react";
import { Link, useNavigate } from "react-router";
import { ChartCard, EChart, axisStyle, baseOption, useChartTheme } from "@/components/chart";
import { EmptyState, ErrorState, KpiCard, LoadingBlock, LoadingCards, Money, PageHeader, StatRow } from "@/components/common";
import { Badge, Card, CardHeader } from "@/components/ui/core";
import { api } from "@/lib/api";
import { fmtDate, fmtMoney, fmtMonth, toMajor, fmtAxisMoney } from "@/lib/format";
import { useApp, useFilterParams, useT } from "@/lib/store";

const CLASS: Record<string, { en: string; zh: string; hintEn: string; hintZh: string }> = {
  operating: { en: "Everyday income & spending", zh: "日常收支", hintEn: "Salary, purchases, bills paid directly from bank accounts", hintZh: "工资、消费及从银行账户直接支付的账单" },
  transfer: { en: "Transfers between your accounts", zh: "本人账户间转账", hintEn: "Moves money without changing your wealth", hintZh: "仅转移资金，不改变财富" },
  card_settlement: { en: "Credit card repayments", zh: "信用卡还款", hintEn: "Pays off card purchases already counted as spending", hintZh: "偿还已计入支出的信用卡消费" },
  investing: { en: "Investing & savings products", zh: "投资与储蓄产品", hintEn: "Brokerage, fixed deposits, CPF top-ups, redemptions", hintZh: "证券、定期存款、公积金填补及赎回" },
  financing: { en: "Loans & financing", zh: "贷款与融资", hintEn: "Loan drawdowns and repayments", hintZh: "贷款发放与还款" },
  other: { en: "Other", zh: "其他", hintEn: "", hintZh: "" },
};

export default function CashFlow() {
  const t = useT();
  const { lang } = useApp();
  const th = useChartTheme();
  const nav = useNavigate();
  const params = useFilterParams();
  const q = useQuery({ queryKey: ["cashflow", params], queryFn: () => api.get("/api/analytics/cashflow", params) });
  const d = q.data;
  const months: any[] = d?.monthly || [];

  const chart = useMemo(() => ({
    ...baseOption(th),
    legend: { top: 0, right: 0, itemWidth: 10, itemHeight: 10, textStyle: { color: th.text2, fontSize: 12 } },
    grid: { left: 8, right: 8, top: 34, bottom: 4, containLabel: true },
    tooltip: {
      ...(baseOption(th).tooltip as object), trigger: "axis",
      formatter: (ps: any[]) => `<b>${fmtMonth(months[ps[0].dataIndex].month, lang)}</b><br/>` + ps.map((p) => `${p.marker}${p.seriesName}: <b>${fmtMoney(Math.round(Math.abs(p.value) * 100) * (p.seriesIndex === 2 ? Math.sign(p.value) : 1))}</b>`).join("<br/>"),
    },
    xAxis: { type: "category", data: months.map((m) => fmtMonth(m.month, lang, true)), ...axisStyle(th), splitLine: { show: false } },
    yAxis: { type: "value", ...axisStyle(th), axisLabel: { ...axisStyle(th).axisLabel, formatter: (v: number) => fmtAxisMoney(v) } },
    series: [
      { name: t("Money in", "流入"), type: "bar", stack: "f", barMaxWidth: 22, itemStyle: { color: th.income, borderRadius: [3, 3, 0, 0] }, data: months.map((m) => toMajor(m.in_minor)) },
      { name: t("Money out", "流出"), type: "bar", stack: "f", barMaxWidth: 22, itemStyle: { color: th.expense, borderRadius: [0, 0, 3, 3] }, data: months.map((m) => -toMajor(m.out_minor)) },
      { name: t("Net", "净额"), type: "line", symbolSize: 6, lineStyle: { width: 2, color: th.text }, itemStyle: { color: th.text }, data: months.map((m) => toMajor(m.net_minor)) },
    ],
  }), [months, th, lang, t]);

  const fc = d?.forecast;
  const svc = d?.spending_vs_cash;

  return (
    <div>
      <PageHeader title={t("Cash flow", "现金流")} subtitle={t("Money that actually moved through your bank accounts, wallets and deposits. Credit card purchases appear here only when the card is repaid.", "实际流经银行账户、钱包和存款的资金。信用卡消费仅在还款时计入此处。")} />
      {q.error ? <Card><ErrorState error={q.error} onRetry={() => q.refetch()} /></Card> : !d ? (
        <><LoadingCards /><LoadingBlock className="mt-3" h={300} /></>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
            <KpiCard icon={<Scale />} label={t("Net cash movement", "现金净变动")} value={<Money minor={d.net_cash_flow_minor} tone={d.net_cash_flow_minor < 0 ? "expense" : "none"} sign="always" />}
              sub={t(`${d.accounts_included} cash account${d.accounts_included === 1 ? "" : "s"}`, `${d.accounts_included} 个现金账户`)} />
            <KpiCard icon={<ArrowDownLeft />} label={t("Money in", "流入")} value={<Money minor={d.cash_received_minor} />} />
            <KpiCard icon={<ArrowUpRight />} label={t("Money out", "流出")} value={<Money minor={d.cash_paid_minor} />} />
            <KpiCard icon={<Wallet />} label={t("Recognised spending", "确认支出")} value={<Money minor={svc?.recognised_expense_minor} />} onClick={() => nav("/analytics/spending")}
              hint={t("Spending is counted when you buy (including on credit cards); cash out is counted when money leaves a bank account. They differ because of card timing, transfers and investments.", "支出在消费时计入（包括信用卡）；现金流出在资金离开银行账户时计入。两者因信用卡还款时间、转账和投资而不同。")} />
          </div>

          {d.accounts_included === 0 ? (
            <Card className="mt-3"><EmptyState icon={<Wallet />} title={t("No bank or cash accounts yet", "尚无银行或现金账户")} body={t("Cash flow uses savings, current and wallet accounts. Import a bank statement to see it.", "现金流基于储蓄、活期和钱包账户。导入银行账单后即可查看。")}
              action={<Link to="/import" className="text-[13px] font-medium text-primary hover:underline">{t("Import statements", "导入账单")}</Link>} /></Card>
          ) : (
            <>
              <ChartCard className="mt-3" title={t("Monthly money in and out", "每月资金流入与流出")} subtitle={t("Bars: in above, out below · line: net", "柱：上为流入、下为流出 · 线：净额")}
                table={{ columns: [t("Month", "月份"), t("In", "流入"), t("Out", "流出"), t("Net", "净额")], rows: months.map((m) => [fmtMonth(m.month, lang), fmtMoney(m.in_minor), fmtMoney(m.out_minor), fmtMoney(m.net_minor)]) }}>
                <EChart option={chart} height={290} ariaLabel={t("Monthly cash flow chart", "月度现金流图")} />
              </ChartCard>

              <div className="mt-3 grid gap-3 lg:grid-cols-2">
                <Card className="min-w-0">
                  <CardHeader title={t("Where cash went, by activity", "按活动分类的资金流向")} subtitle={t("Transfers net to zero; card repayments are not new spending", "转账净额为零；信用卡还款不是新增支出")} />
                  <div className="overflow-x-auto px-1 pb-2">
                    <table className="data-table w-full text-[13px]">
                      <thead><tr><th className="text-left">{t("Activity", "活动")}</th><th className="text-right">{t("In", "流入")}</th><th className="text-right">{t("Out", "流出")}</th><th className="text-right">{t("Net", "净额")}</th></tr></thead>
                      <tbody>
                        {Object.entries(d.by_class as Record<string, any>).map(([k, r]) => {
                          const c = CLASS[k] || { en: k.replaceAll("_", " "), zh: k, hintEn: "", hintZh: "" };
                          return (
                            <tr key={k}>
                              <td><span className="font-medium">{lang === "zh" ? c.zh : c.en}</span>{(c.hintEn || c.hintZh) && <span className="block text-[11.5px] text-fg-3">{lang === "zh" ? c.hintZh : c.hintEn}</span>}</td>
                              <td className="text-right"><Money minor={r.in_minor} tone={r.in_minor ? "none" : "muted"} /></td>
                              <td className="text-right"><Money minor={r.out_minor} tone={r.out_minor ? "none" : "muted"} /></td>
                              <td className="text-right"><Money minor={r.net_minor} sign="always" className="font-semibold" tone={r.net_minor < 0 ? "expense" : r.net_minor > 0 ? "income" : "muted"} /></td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                  {d.explanation && <p className="flex gap-2 border-t border-border px-4 py-2.5 text-[12px] text-fg-3"><Info className="mt-px size-3.5 shrink-0" />{d.explanation}</p>}
                </Card>

                {fc && (
                  <Card className="min-w-0">
                    <CardHeader title={t("This month's spending outlook", "本月支出预测")} icon={<CalendarClock />}
                      subtitle={t(`Day ${fc.elapsed_days} of ${fc.days_in_month} · all accounts`, `第 ${fc.elapsed_days}/${fc.days_in_month} 天 · 全部账户`)}
                      actions={<Badge tone={fc.confidence === "high" ? "success" : fc.confidence === "medium" ? "info" : "warning"}>{t(`${fc.confidence} confidence`, `置信度：${{ high: "高", medium: "中", low: "低" }[fc.confidence as string] || fc.confidence}`)}</Badge>} />
                    <div className="px-4 pb-3">
                      <div className="flex items-end justify-between gap-3">
                        <div>
                          <p className="text-[12px] text-fg-3">{t("Estimated month-end spending", "预计月底支出")}</p>
                          <Money minor={fc.projection_minor} className="text-[24px] font-semibold tracking-[-0.02em]" />
                        </div>
                        {fc.range_low_minor !== undefined && <p className="pb-1 text-right text-[12px] text-fg-3">{t("Likely range", "可能区间")}<br /><Money minor={fc.range_low_minor} className="text-fg-2" /> – <Money minor={fc.range_high_minor} className="text-fg-2" /></p>}
                      </div>
                      <ForecastBar spent={fc.spent_to_date_minor} projection={fc.projection_minor} high={fc.range_high_minor} />
                      <div className="mt-2 divide-y divide-border">
                        <StatRow label={t("Spent so far", "至今已支出")} value={<Money minor={fc.spent_to_date_minor} />} />
                        <StatRow label={t("Current run rate (full month)", "当前速度（整月）")} value={<Money minor={fc.run_rate_minor} />} />
                        <StatRow label={t("Expected recurring bills still to come", "尚未到期的周期性账单")} value={<Money minor={fc.upcoming_obligations_minor} />} />
                        {fc.historical_minor !== undefined && <StatRow label={t("Typical month (history)", "历史典型月份")} value={<Money minor={fc.historical_minor} />} />}
                      </div>
                      {fc.note && <p className="mt-2 text-[12px] text-warning">{fc.note}</p>}
                      {(fc.assumptions || []).length > 0 && (
                        <details className="mt-2 text-[12px] text-fg-3">
                          <summary className="cursor-pointer hover:text-fg-2">{t(`How this is estimated (${fc.method})`, `估算方法（${fc.method}）`)}</summary>
                          <ul className="mt-1 list-disc space-y-0.5 pl-5">{fc.assumptions.map((a: string, i: number) => <li key={i}>{a}</li>)}</ul>
                        </details>
                      )}
                    </div>
                  </Card>
                )}
              </div>

              <Card className="mt-3 min-w-0">
                <CardHeader title={t("Upcoming payments", "即将到期的付款")} subtitle={t("Next 45 days, from detected recurring payments", "未来 45 天，基于识别出的周期性付款")}
                  actions={<Link to="/recurring" className="text-[12.5px] font-medium text-primary hover:underline">{t("Manage recurring", "管理周期性付款")}</Link>} />
                {(d.upcoming || []).length === 0 ? <EmptyState compact icon={<CalendarClock />} title={t("Nothing expected", "暂无预期付款")} body={t("Recurring payments appear here once at least three occurrences are detected.", "检测到至少三次付款后，周期性付款会显示在这里。")} /> : (
                  <ul className="divide-y divide-border px-4 pb-2">
                    {(d.upcoming as any[]).map((u, i) => (
                      <li key={`${u.pattern_id}-${u.date}-${i}`} className="flex items-center gap-3 py-2 text-[13px]">
                        <span className="w-[88px] shrink-0 text-fg-3">{fmtDate(u.date, lang)}</span>
                        <span className="min-w-0 flex-1 truncate font-medium">{u.name}</span>
                        {!u.confirmed && <Badge tone="neutral">{t("Predicted", "预测")}</Badge>}
                        <Money minor={-Math.abs(u.amount_minor)} className="w-[96px] text-right font-medium" />
                      </li>
                    ))}
                  </ul>
                )}
              </Card>
            </>
          )}
        </>
      )}
    </div>
  );
}

function ForecastBar({ spent, projection, high }: { spent: number; projection: number; high?: number }) {
  const max = Math.max(spent, projection, high || 0, 1);
  return (
    <div className="relative mt-3 h-2.5 w-full overflow-hidden rounded-full bg-surface-3" aria-hidden>
      <div className="absolute inset-y-0 left-0 rounded-full bg-primary/30" style={{ width: `${(projection / max) * 100}%` }} />
      <div className="absolute inset-y-0 left-0 rounded-full bg-primary" style={{ width: `${(spent / max) * 100}%` }} />
    </div>
  );
}
