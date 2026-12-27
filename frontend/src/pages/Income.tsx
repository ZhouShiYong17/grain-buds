/* Income analytics: recognised income only (transfers, refunds and unknown deposits are excluded). */
import { useQuery } from "@tanstack/react-query";
import { Banknote, PiggyBank, TrendingUp, Wallet } from "lucide-react";
import { useMemo } from "react";
import { Link, useNavigate } from "react-router";
import { ChartCard, EChart, axisStyle, baseOption, useChartTheme } from "@/components/chart";
import { CoverageNote, EmptyState, ErrorState, KpiCard, LoadingBlock, LoadingCards, Money, PageHeader } from "@/components/common";
import { Card, CardHeader, Dot } from "@/components/ui/core";
import { api, qs } from "@/lib/api";
import { fmtMoney, fmtMonth, fmtPct, toMajor, fmtAxisMoney } from "@/lib/format";
import { useApp, useFilterParams, useT } from "@/lib/store";

const TYPE_ZH: Record<string, string> = {
  income_salary: "工资收入", income_bonus: "奖金", income_interest: "利息", income_dividend: "股息", income_other: "其他收入",
  income_government: "政府补贴", income_rental: "租金收入", income_business: "经营收入", cashback: "返现",
};

export default function Income() {
  const t = useT();
  const { lang } = useApp();
  const th = useChartTheme();
  const nav = useNavigate();
  const params = useFilterParams();
  const q = useQuery({ queryKey: ["income", params], queryFn: () => api.get("/api/analytics/income", params) });
  const d = q.data;
  const ledger = (extra: Record<string, unknown>) => "/transactions" + qs({ start: params.start, end: params.end, account_ids: params.accounts, ...extra } as any);

  const months = useMemo(() => (d?.monthly || []).filter((m: any) => m.has_data !== false), [d]);
  const trend = useMemo(() => ({
    ...baseOption(th),
    legend: { top: 0, right: 0, itemWidth: 10, itemHeight: 10, textStyle: { color: th.text2, fontSize: 12 } },
    grid: { left: 8, right: 8, top: 34, bottom: 4, containLabel: true },
    tooltip: {
      ...(baseOption(th).tooltip as object), trigger: "axis",
      formatter: (ps: any[]) => {
        const m = months[ps[0].dataIndex];
        return `<b>${fmtMonth(m.month, lang)}</b><br/>` + ps.map((p) => `${p.marker}${p.seriesName}: <b>${p.seriesIndex === 2 ? fmtPct(p.value) : fmtMoney(Math.round(p.value * 100))}</b>`).join("<br/>");
      },
    },
    xAxis: { type: "category", data: months.map((m: any) => fmtMonth(m.month, lang, true)), ...axisStyle(th), splitLine: { show: false } },
    yAxis: [
      { type: "value", ...axisStyle(th), axisLabel: { ...axisStyle(th).axisLabel, formatter: (v: number) => fmtAxisMoney(v) } },
      { type: "value", min: 0, max: 100, ...axisStyle(th), splitLine: { show: false }, axisLabel: { ...axisStyle(th).axisLabel, formatter: "{value}%" } },
    ],
    series: [
      { name: t("Income", "收入"), type: "bar", barMaxWidth: 18, itemStyle: { color: th.income, borderRadius: [3, 3, 0, 0] }, data: months.map((m: any) => toMajor(m.income_minor)) },
      { name: t("Expenses", "支出"), type: "bar", barMaxWidth: 18, itemStyle: { color: th.expense, borderRadius: [3, 3, 0, 0] }, data: months.map((m: any) => toMajor(m.expense_minor)) },
      { name: t("Savings rate", "储蓄率"), type: "line", yAxisIndex: 1, smooth: true, symbolSize: 5, lineStyle: { width: 2, color: th.warning }, itemStyle: { color: th.warning },
        data: months.map((m: any) => (m.savings_rate === null || m.savings_rate === undefined ? null : Math.max(0, Math.min(100, Number(m.savings_rate))))) },
    ],
  }), [months, th, lang, t]);

  const sources: any[] = d?.sources || [];
  const donut = useMemo(() => ({
    ...baseOption(th),
    tooltip: { ...(baseOption(th).tooltip as object), trigger: "item", formatter: (p: any) => `${p.marker}${p.name}<br/><b>${fmtMoney(Math.round(p.value * 100))}</b> · ${fmtPct(p.percent)}` },
    series: [{
      type: "pie", radius: ["58%", "84%"], center: ["50%", "50%"], avoidLabelOverlap: true, label: { show: false }, padAngle: 1.5,
      itemStyle: { borderRadius: 4, borderColor: th.surface, borderWidth: 2 },
      data: sources.map((s, i) => ({ name: lang === "zh" ? s.name_zh || s.name : s.name, value: toMajor(s.amount_minor), itemStyle: { color: th.series[i % th.series.length] }, id: s.category_id })),
    }],
  }), [sources, th, lang]);

  return (
    <div>
      <PageHeader title={t("Income", "收入")} subtitle={t("Recognised income only — transfers between your accounts, refunds and unclassified deposits are excluded.", "仅计入已确认收入 — 本人账户间转账、退款及未分类存款不计入。")} />
      <CoverageNote cov={d?.coverage} className="mb-3" />
      {q.error ? <Card><ErrorState error={q.error} onRetry={() => q.refetch()} /></Card> : !d ? (
        <><LoadingCards /><LoadingBlock className="mt-3" h={300} /></>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
            <KpiCard icon={<Banknote />} label={t("Total income", "总收入")} value={<Money minor={d.total_income_minor} />} onClick={() => nav(ledger({ txn_types: d.by_type.map((row: any) => row.txn_type).join(",") || "income_salary,income_bonus,income_interest,income_dividend,income_other" }))}
              sub={t(`${months.length} month${months.length === 1 ? "" : "s"}`, `${months.length} 个月`)} />
            <KpiCard icon={<TrendingUp />} label={t("Monthly average", "月均收入")} value={<Money minor={d.avg_monthly_income_minor} />}
              hint={t("Coefficient of variation shows how much income changes month to month. Below 0.15 is steady; above 0.4 is irregular.", "变异系数衡量各月收入波动。低于 0.15 为稳定，高于 0.4 为不规律。")}
              sub={d.variability_cv !== null && d.variability_cv !== undefined ? t(`Variability ${Number(d.variability_cv).toFixed(2)} · ${variabilityWord(Number(d.variability_cv), "en")}`, `波动系数 ${Number(d.variability_cv).toFixed(2)} · ${variabilityWord(Number(d.variability_cv), "zh")}`) : d.variability_note} />
            <KpiCard icon={<Wallet />} label={t("Expenses", "支出")} value={<Money minor={d.total_expense_minor} />} onClick={() => nav("/analytics/spending")} />
            <KpiCard icon={<PiggyBank />} label={t("Net savings", "净储蓄")} value={<Money minor={d.net_savings_minor} tone={d.net_savings_minor < 0 ? "expense" : "none"} />}
              sub={d.savings_rate !== null && d.savings_rate !== undefined ? t(`Savings rate ${fmtPct(d.savings_rate)}`, `储蓄率 ${fmtPct(d.savings_rate)}`) : t("No income in period", "期间无收入")} />
          </div>

          {months.length === 0 && sources.length === 0 ? (
            <Card className="mt-3"><EmptyState icon={<Banknote />} title={t("No income in this period", "此期间没有收入")} body={t("Import a bank statement that contains salary or other deposits, or widen the date range.", "请导入包含工资或其他入账的银行账单，或扩大日期范围。")}
              action={<Link to="/import" className="text-[13px] font-medium text-primary hover:underline">{t("Import statements", "导入账单")}</Link>} /></Card>
          ) : (
            <>
              <ChartCard className="mt-3" title={t("Income, expenses and savings rate", "收入、支出与储蓄率")} subtitle={t("Monthly · savings rate on the right axis", "按月 · 右轴为储蓄率")}
                table={{ columns: [t("Month", "月份"), t("Income", "收入"), t("Expenses", "支出"), t("Savings", "储蓄"), t("Rate", "储蓄率")],
                  rows: months.map((m: any) => [fmtMonth(m.month, lang), fmtMoney(m.income_minor), fmtMoney(m.expense_minor), fmtMoney(m.savings_minor), fmtPct(m.savings_rate)]) }}>
                <EChart option={trend} height={290} ariaLabel={t("Monthly income and expenses chart", "月度收入与支出图")}
                  onClick={(p) => { const m = months[p.dataIndex]; if (m) nav(ledger({ start: `${m.month}-01`, end: monthEnd(m.month), direction: p.seriesIndex === 0 ? "in" : "out" })); }} />
              </ChartCard>
              <div className="mt-3 grid gap-3 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
                <ChartCard title={t("Income by source", "收入来源")} subtitle={t("Share of recognised income", "占已确认收入的比例")}>
                  {sources.length ? <EChart option={donut} height={240} ariaLabel={t("Income sources chart", "收入来源图")} onClick={(p) => nav(ledger({ category_ids: p.data.id, direction: "in" }))} /> : <EmptyState compact title={t("No sources", "暂无来源")} />}
                  <ul className="mt-1 space-y-1 px-1">
                    {(d.by_type || []).map((r: any) => (
                      <li key={r.txn_type} className="flex items-center justify-between text-[12.5px]">
                        <Link to={ledger({ txn_types: r.txn_type })} className="text-fg-2 hover:text-primary hover:underline">{lang === "zh" ? TYPE_ZH[r.txn_type] || r.label : r.label}</Link>
                        <Money minor={r.amount_minor} className="font-medium" />
                      </li>
                    ))}
                  </ul>
                </ChartCard>
                <Card className="min-w-0">
                  <CardHeader title={t("Sources", "来源明细")} subtitle={t("Click a source to see its transactions", "点击来源查看交易")} />
                  <div className="overflow-x-auto px-1 pb-2">
                    <table className="data-table w-full text-[13px]">
                      <thead><tr><th className="text-left">{t("Source", "来源")}</th><th className="text-right">{t("Count", "笔数")}</th><th className="text-right">{t("Share", "占比")}</th><th className="text-right">{t("Amount", "金额")}</th></tr></thead>
                      <tbody>
                        {sources.map((s, i) => (
                          <tr key={s.category_id ?? s.name}>
                            <td><Link to={ledger({ category_ids: s.category_id, direction: "in" })} className="inline-flex items-center gap-2 font-medium hover:text-primary hover:underline"><Dot color={th.series[i % th.series.length]} />{lang === "zh" ? s.name_zh || s.name : s.name}</Link>
                              {s.offset_minor ? <span className="ml-2 text-[11px] text-fg-3">{t("net of", "已扣除")} <Money minor={s.offset_minor} /></span> : null}</td>
                            <td className="num text-right text-fg-2">{s.count}</td>
                            <td className="text-right">
                              <span className="inline-flex items-center gap-2"><span className="hidden h-1.5 w-16 overflow-hidden rounded-full bg-surface-3 sm:inline-block"><span className="block h-full rounded-full bg-income" style={{ width: `${Math.min(100, Number(s.share_pct))}%` }} /></span><span className="num w-12 text-fg-2">{fmtPct(s.share_pct)}</span></span>
                            </td>
                            <td className="text-right"><Money minor={s.amount_minor} className="font-semibold" /></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </Card>
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}

function variabilityWord(cv: number, lang: "en" | "zh") {
  if (cv < 0.15) return lang === "zh" ? "稳定" : "steady";
  if (cv < 0.4) return lang === "zh" ? "有波动" : "some variation";
  return lang === "zh" ? "不规律" : "irregular";
}

function monthEnd(ym: string) {
  const [y, m] = ym.split("-").map(Number);
  return `${ym}-${String(new Date(y, m, 0).getDate()).padStart(2, "0")}`;
}
