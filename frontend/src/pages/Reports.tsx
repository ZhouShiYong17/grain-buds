/* Reports: configure a period and scope, see a live preview of exactly what will be exported, export PDF/Excel/CSV/HTML. */
import { useMutation, useQuery } from "@tanstack/react-query";
import { FileDown, FileSpreadsheet, FileText, Globe, History, Lightbulb, ListOrdered, Sparkles } from "lucide-react";
import { useMemo, useState } from "react";
import { Link } from "react-router";
import { toast } from "sonner";
import { ChartCard, EChart, axisStyle, baseOption, useChartTheme } from "@/components/chart";
import { CoverageNote, Delta, EmptyState, ErrorState, KpiCard, LoadingBlock, LoadingCards, Money, PageHeader } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Combobox, Segmented, Select } from "@/components/ui/controls";
import { Badge, Card, CardHeader, Dot, Field, Input, ProgressBar } from "@/components/ui/core";
import { api, download, qs } from "@/lib/api";
import { fmtAxisMoney, fmtDate, fmtDateTime, fmtMoney, fmtMonth, fmtPct, isoDate, toMajor } from "@/lib/format";
import { useAccountOptions, useCategoryOptions } from "@/lib/queries";
import { useApp, useT } from "@/lib/store";
import { cn } from "@/lib/utils";

const KINDS: { value: string; en: string; zh: string }[] = [
  { value: "monthly", en: "Monthly", zh: "月度" }, { value: "quarterly", en: "Quarterly", zh: "季度" }, { value: "annual", en: "Annual", zh: "年度" },
  { value: "custom", en: "Custom period", zh: "自定义期间" }, { value: "category", en: "Category", zh: "分类" }, { value: "account", en: "Account", zh: "账户" },
  { value: "travel", en: "Travel", zh: "旅行" }, { value: "budget", en: "Budgets", zh: "预算" }, { value: "net_worth", en: "Net worth", zh: "净资产" },
];

function lastDay(y: number, m: number) { return new Date(y, m, 0).getDate(); }

export default function Reports() {
  const t = useT();
  const { filters, lang } = useApp();
  const catOpts = useCategoryOptions();
  const accountOpts = useAccountOptions();
  const now = new Date();
  const initialMonth = filters.end.slice(0,7) > isoDate(now).slice(0,7) ? isoDate(now).slice(0,7) : filters.end.slice(0,7);
  const [kind, setKind] = useState("monthly");
  const [month, setMonth] = useState(initialMonth);
  const [year, setYear] = useState(initialMonth.slice(0,4));
  const [quarter, setQuarter] = useState(String(Math.ceil(Number(initialMonth.slice(5))/3)));
  const [cStart, setCStart] = useState(filters.start);
  const [cEnd, setCEnd] = useState(filters.end);
  const [cats, setCats] = useState<string[]>([]);
  const [accts, setAccts] = useState<string[]>([]);
  const [mode, setMode] = useState("settings");
  const [ai, setAi] = useState(true);
  const providers = useQuery({ queryKey: ["ai-providers"], queryFn: () => api.get("/api/ai/providers"), staleTime: 60_000 });
  const reportsAI = (providers.data?.tasks || []).find((x: any) => x.key === "reports" && x.provider !== "none");

  const [start, end] = useMemo(() => {
    if (kind === "monthly") { const [y, m] = month.split("-").map(Number); return [`${month}-01`, `${month}-${String(lastDay(y, m)).padStart(2, "0")}`]; }
    if (kind === "quarterly") { const q = Number(quarter); const m1 = (q - 1) * 3 + 1; return [`${year}-${String(m1).padStart(2, "0")}-01`, `${year}-${String(m1 + 2).padStart(2, "0")}-${lastDay(Number(year), m1 + 2)}`]; }
    if (kind === "annual") return [`${year}-01-01`, `${year}-12-31`];
    return [cStart, cEnd];
  }, [kind, month, year, quarter, cStart, cEnd]);

  const needs = kind === "category" && !cats.length ? t("Choose at least one category", "请至少选择一个分类") : kind === "account" && !accts.length ? t("Choose at least one account", "请至少选择一个账户") : start > end ? t("Start date is after end date", "开始日期晚于结束日期") : null;
  const body = { kind, start, end, lang, ai_commentary: ai && !!reportsAI, category_ids: cats.map(Number), account_ids: accts.length ? accts.map(Number) : filters.accounts.map(Number) };
  const search = qs({ mode: mode === "settings" ? undefined : mode });
  const preview = useQuery({ queryKey: ["report-preview", body, mode], queryFn: () => api.post("/api/reports/preview" + search, body), enabled: !needs, staleTime: 60_000 });
  const history = useQuery({ queryKey: ["report-history"], queryFn: () => api.get<any[]>("/api/reports/history") });
  const exp = useMutation({
    mutationFn: (format: string) => download("POST", "/api/reports/export" + search, { ...body, format }, `report.${format}`),
    onSuccess: (name) => { toast.success(t(`Saved ${name}`, `已保存 ${name}`)); void history.refetch(); },
    onError: (e: any) => toast.error(e.message),
  });
  const years = Array.from({ length: 6 }, (_, i) => String(now.getFullYear() - i));
  const d = preview.data;

  return (
    <div>
      <PageHeader title={t("Reports", "报告")} subtitle={t("Everything in a report is calculated on this computer. The preview below is exactly what is exported.", "报告中的所有内容均在本机计算。下方预览即为导出内容。")}
        actions={
          <>
            {[["pdf", "PDF", FileText], ["xlsx", "Excel", FileSpreadsheet], ["csv", "CSV", FileDown], ["html", t("Printable HTML", "可打印 HTML"), Globe]].map(([f, label, Icon]: any) => (
              <Button key={f} variant={f === "pdf" ? "primary" : "outline"} disabled={!!needs || exp.isPending} loading={exp.isPending && exp.variables === f} onClick={() => exp.mutate(f)}><Icon />{label}</Button>
            ))}
          </>
        } />

      <Card className="mb-4 p-3">
        <div className="flex flex-wrap items-end gap-3">
          <Field label={t("Report", "报告类型")} className="w-[170px]">
            <Select value={kind} onChange={setKind} options={KINDS.map((k) => ({ value: k.value, label: lang === "zh" ? k.zh : k.en }))} />
          </Field>
          {kind === "monthly" && <Field label={t("Month", "月份")} className="w-[170px]"><Input type="month" value={month} max={isoDate(now).slice(0, 7)} onChange={(e) => e.target.value && setMonth(e.target.value)} /></Field>}
          {(kind === "quarterly" || kind === "annual") && <Field label={t("Year", "年份")} className="w-[110px]"><Select value={year} onChange={setYear} options={years.map((y) => ({ value: y, label: y }))} /></Field>}
          {kind === "quarterly" && <Field label={t("Quarter", "季度")}><Segmented value={quarter} onChange={setQuarter} options={["1", "2", "3", "4"].map((q) => ({ value: q, label: `Q${q}` }))} /></Field>}
          {!["monthly", "quarterly", "annual"].includes(kind) && (
            <>
              <Field label={t("From", "开始")} className="w-[160px]"><Input type="date" value={cStart} onChange={(e) => setCStart(e.target.value)} /></Field>
              <Field label={t("To", "结束")} className="w-[160px]"><Input type="date" value={cEnd} onChange={(e) => setCEnd(e.target.value)} /></Field>
            </>
          )}
          {(kind === "category" || kind === "custom") && <Field label={t("Categories", "分类")} className="w-[220px]"><Combobox multiple value={cats} onChange={setCats} options={catOpts} placeholder={kind === "category" ? t("Choose…", "请选择…") : t("All categories", "全部分类")} /></Field>}
          <Field label={t("Accounts", "账户")} className="w-[220px]"><Combobox multiple value={accts} onChange={setAccts} options={accountOpts} placeholder={filters.accounts.length ? t("As in top bar", "与顶部一致") : t("All accounts", "全部账户")} /></Field>
          <Field label={t("Data", "数据")} className="w-[200px]">
            <Select value={mode} onChange={setMode} options={[{ value: "settings", label: t("As in settings", "按设置") }, { value: "all", label: t("All (incl. unreviewed)", "全部（含未审核）") }, { value: "confirmed", label: t("Reviewed only", "仅已审核") }]} />
          </Field>
          {reportsAI && (
            <label className="mb-2 flex cursor-pointer items-center gap-2 text-[13px] text-fg-2">
              <input type="checkbox" checked={ai} onChange={(e) => setAi(e.target.checked)} className="accent-[var(--primary)]" />
              {t("AI-written commentary (totals only are sent)", "AI 撰写评述（仅发送合计）")}
            </label>
          )}
        </div>
        {needs && <p className="mt-2 text-[12.5px] text-warning">{needs}</p>}
      </Card>

      {needs ? null : preview.error ? <Card><ErrorState error={preview.error} onRetry={() => preview.refetch()} /></Card> : !d ? (
        <><LoadingCards /><LoadingBlock className="mt-3" h={280} /></>
      ) : <ReportPreview d={d} />}

      <Card className="mt-6">
        <CardHeader icon={<History />} title={t("Export history", "导出记录")} subtitle={t("Files are saved to your Downloads folder; they are not kept by the app.", "文件保存到您的下载文件夹，应用不会另行保存。")} />
        {history.isLoading ? <LoadingBlock h={80} className="mx-4 mb-4 w-auto" /> : !(history.data || []).length ? <EmptyState compact title={t("No reports exported yet", "尚未导出报告")} /> : (
          <div className="overflow-x-auto px-1 pb-2">
            <table className="data-table w-full text-[13px]">
              <thead><tr><th className="text-left">{t("Report", "报告")}</th><th className="text-left">{t("Period", "期间")}</th><th className="text-left">{t("Format", "格式")}</th><th className="text-left">{t("Exported", "导出时间")}</th></tr></thead>
              <tbody>{(history.data || []).slice(0, 20).map((h) => (
                <tr key={h.id}><td className="font-medium">{h.title}{h.includes_provisional && <Badge tone="warning" className="ml-2">{t("incl. unreviewed", "含未审核")}</Badge>}</td><td className="text-fg-2">{fmtDate(h.start, lang)} – {fmtDate(h.end, lang)}</td><td className="uppercase text-fg-2">{h.format}</td><td className="text-fg-3">{fmtDateTime(h.generated_at, lang)}</td></tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}

function ReportPreview({ d }: { d: any }) {
  const t = useT();
  const { lang } = useApp();
  const th = useChartTheme();
  const s = d.summary || {};
  const prev = s.previous || {};
  const cats: any[] = d.categories || [];
  const months: any[] = (d.monthly || []).filter((m: any) => m.has_data !== false && m.month >= d.start.slice(0, 7) && m.month <= d.end.slice(0, 7));
  const trend = useMemo(() => ({
    ...baseOption(th),
    legend: { top: 0, right: 0, itemWidth: 10, itemHeight: 10, textStyle: { color: th.text2, fontSize: 12 } },
    grid: { left: 8, right: 8, top: 30, bottom: 4, containLabel: true },
    tooltip: { ...(baseOption(th).tooltip as object), trigger: "axis", valueFormatter: (v: number) => fmtMoney(Math.round(v * 100)) },
    xAxis: { type: "category", data: months.map((m) => fmtMonth(m.month, lang, true)), ...axisStyle(th), splitLine: { show: false } },
    yAxis: { type: "value", ...axisStyle(th), axisLabel: { ...axisStyle(th).axisLabel, formatter: (v: number) => fmtAxisMoney(v) } },
    series: [
      { name: t("Income", "收入"), type: "bar", barMaxWidth: 18, itemStyle: { color: th.income, borderRadius: [3, 3, 0, 0] }, data: months.map((m) => toMajor(m.income_minor)) },
      { name: t("Spending", "支出"), type: "bar", barMaxWidth: 18, itemStyle: { color: th.expense, borderRadius: [3, 3, 0, 0] }, data: months.map((m) => toMajor(m.expense_minor)) },
    ],
  }), [months, th, lang, t]);
  const ledger = "/transactions" + qs({ start: d.start, end: d.end });

  return (
    <div className="space-y-3">
      <Card className="px-4 py-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <h2 className="text-[17px] font-semibold tracking-[-0.01em]">{d.title}</h2>
            <p className="mt-0.5 text-[12.5px] text-fg-3">{fmtDate(d.start, lang)} – {fmtDate(d.end, lang)} · {d.basis} · {t(`${d.statements ?? 0} statements`, `${d.statements ?? 0} 份账单`)}{d.reconciliation?.reconciled ? t(` · ${d.reconciliation.reconciled} reconciled`, ` · ${d.reconciliation.reconciled} 份已核对`) : ""}</p>
          </div>
          <Link to={ledger} className="text-[12.5px] font-medium text-primary hover:underline">{t(`View ${d.transactions_count} transactions`, `查看 ${d.transactions_count} 笔交易`)}</Link>
        </div>
        <CoverageNote cov={d.coverage} className="mt-2" />
        {s.provisional_minor > 0 && <p className="mt-2 text-[12px] text-fg-3">{t(`Includes ${fmtMoney(s.provisional_minor)} of spending not yet reviewed.`, `包含 ${fmtMoney(s.provisional_minor)} 尚未审核的支出。`)}</p>}
      </Card>

      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        <KpiCard label={t("Income", "收入")} value={<Money minor={s.income_minor} />} delta={<Delta cur={s.income_minor} prev={prev.income_minor} goodWhen="up" label={t("vs previous", "较上期")} />} />
        <KpiCard label={t("Spending", "支出")} value={<Money minor={s.expense_minor} />} delta={<Delta cur={s.expense_minor} prev={prev.expense_minor} goodWhen="down" label={t("vs previous", "较上期")} />}
          sub={s.offsets_minor ? t(`after ${fmtMoney(s.offsets_minor)} refunds`, `已扣除 ${fmtMoney(s.offsets_minor)} 退款`) : undefined} />
        <KpiCard label={t("Net savings", "净储蓄")} value={<Money minor={s.net_savings_minor} tone={s.net_savings_minor < 0 ? "expense" : "none"} />} delta={<Delta cur={s.net_savings_minor} prev={prev.net_savings_minor} goodWhen="up" />} />
        <KpiCard label={t("Savings rate", "储蓄率")} value={s.savings_rate_available ? fmtPct(s.savings_rate) : "—"} sub={t(`Avg ${fmtMoney(s.avg_daily_expense_minor)}/day over ${s.days} days`, `${s.days} 天日均 ${fmtMoney(s.avg_daily_expense_minor)}`)} />
      </div>

      {d.commentary && (
        <Card className="flex gap-3 px-4 py-3">
          <Sparkles className="mt-0.5 size-4 shrink-0 text-primary" />
          <div className="min-w-0 text-[13px] leading-relaxed text-fg-2">
            <p>{d.commentary}</p>
            <p className="mt-1 text-[11.5px] text-fg-3">{d.commentary_source === "deterministic" ? t("Written by the app from calculated figures", "由应用根据计算结果生成") : t(`Phrased by ${d.commentary_source}; every figure comes from the app's calculations`, `由 ${d.commentary_source} 组织措辞；所有数字均来自应用计算`)}</p>
          </div>
        </Card>
      )}

      {months.length > 1 && (
        <ChartCard title={t("Month by month", "逐月情况")} table={{ columns: [t("Month", "月份"), t("Income", "收入"), t("Spending", "支出"), t("Savings", "储蓄")], rows: months.map((m) => [fmtMonth(m.month, lang), fmtMoney(m.income_minor), fmtMoney(m.expense_minor), fmtMoney(m.savings_minor)]) }}>
          <EChart option={trend} height={240} ariaLabel={t("Monthly income and spending", "月度收入与支出")} />
        </ChartCard>
      )}

      <div className="grid gap-3 lg:grid-cols-2">
        <Card className="min-w-0">
          <CardHeader title={t("Spending by category", "分类支出")} subtitle={t("Compared with the previous period of the same length", "与上一同长期间比较")} />
          {cats.length === 0 ? <EmptyState compact title={t("No spending in this period", "此期间无支出")} /> : (
            <div className="overflow-x-auto px-1 pb-2">
              <table className="data-table w-full text-[13px]">
                <thead><tr><th className="text-left">{t("Category", "分类")}</th><th className="text-right">{t("Amount", "金额")}</th><th className="text-right">{t("Share", "占比")}</th><th className="text-right">{t("Change", "变化")}</th></tr></thead>
                <tbody>{cats.map((c) => (
                  <tr key={c.category_id ?? c.name}>
                    <td><span className="inline-flex items-center gap-2"><Dot color={c.color} />{lang === "zh" ? c.name_zh || c.name : c.name}</span></td>
                    <td className="text-right"><Money minor={c.amount_minor} className="font-medium" /></td>
                    <td className="num text-right text-fg-2">{fmtPct(c.share_pct)}</td>
                    <td className="text-right"><Delta cur={c.amount_minor} prev={c.previous_minor} goodWhen="down" /></td>
                  </tr>
                ))}</tbody>
              </table>
            </div>
          )}
        </Card>
        <Card className="min-w-0">
          <CardHeader title={t("What changed", "变化原因")} subtitle={d.attribution ? t(`Spending ${d.attribution.change_minor >= 0 ? "up" : "down"} ${fmtMoney(Math.abs(d.attribution.change_minor))} vs previous period`, `支出较上期${d.attribution.change_minor >= 0 ? "增加" : "减少"} ${fmtMoney(Math.abs(d.attribution.change_minor))}`) : undefined} />
          <ul className="divide-y divide-border px-4 pb-2">
            {(d.attribution?.categories || []).filter((c: any) => c.change_minor !== 0).slice(0, 7).map((c: any) => (
              <li key={c.category_id ?? c.name} className="flex items-center gap-3 py-2 text-[13px]">
                <Dot color={c.color} />
                <span className="min-w-0 flex-1"><span className="block truncate font-medium">{c.name}</span><span className="block truncate text-[11.5px] text-fg-3">{c.driver}</span></span>
                <Money minor={c.change_minor} sign="always" className={cn("font-semibold", c.change_minor > 0 ? "text-negative" : "text-positive")} />
              </li>
            ))}
            {!(d.attribution?.categories || []).some((c: any) => c.change_minor !== 0) && <li className="py-4 text-center text-[12.5px] text-fg-3">{t("No change from the previous period", "与上期相比无变化")}</li>}
          </ul>
        </Card>
      </div>

      <div className="grid gap-3 lg:grid-cols-2">
        <Card className="min-w-0">
          <CardHeader title={t("Top merchants", "主要商户")} icon={<ListOrdered />} />
          <ul className="divide-y divide-border px-4 pb-2">
            {(d.merchants || []).slice(0, 8).map((m: any) => (
              <li key={m.merchant_id ?? m.name} className="flex items-center gap-3 py-2 text-[13px]">
                <span className="min-w-0 flex-1 truncate">{m.name}</span>
                <span className="text-[11.5px] text-fg-3">{t(`${m.count}×`, `${m.count} 次`)}</span>
                <Money minor={m.amount_minor} className="w-[100px] text-right font-medium" />
              </li>
            ))}
            {!(d.merchants || []).length && <li className="py-4 text-center text-[12.5px] text-fg-3">{t("None", "无")}</li>}
          </ul>
        </Card>
        <Card className="min-w-0">
          <CardHeader title={t("Largest transactions", "最大额交易")} />
          <ul className="divide-y divide-border px-4 pb-2">
            {(d.largest || []).slice(0, 8).map((x: any) => (
              <li key={x.id} className="flex items-center gap-3 py-2 text-[13px]">
                <span className="w-[76px] shrink-0 text-[12px] text-fg-3">{fmtDate(x.date, lang, false)}</span>
                <span className="min-w-0 flex-1 truncate">{x.merchant || x.description}{x.category ? <span className="text-fg-3"> · {x.category}</span> : null}</span>
                <Money minor={-Math.abs(x.recognised_minor ?? x.base_amount_minor)} className="w-[100px] text-right font-medium" />
              </li>
            ))}
          </ul>
        </Card>
      </div>

      <div className="grid gap-3 lg:grid-cols-3">
        {(d.budgets || []).length > 0 && (
          <Card className="min-w-0">
            <CardHeader title={t("Budgets", "预算")} />
            <ul className="space-y-2.5 px-4 pb-3">
              {(d.budgets as any[]).map((b) => {
                const pct = Number(b.used_pct);
                return (
                  <li key={b.id} className="text-[12.5px]">
                    <div className="flex justify-between gap-2"><span className="truncate font-medium">{b.name}</span><span className="num text-fg-2"><Money minor={b.spent_minor} /> / <Money minor={b.amount_minor} /></span></div>
                    <ProgressBar className="mt-1" value={Math.min(100, pct)} tone={pct > 100 ? "danger" : pct > 85 ? "warning" : "primary"} />
                  </li>
                );
              })}
            </ul>
          </Card>
        )}
        {d.cash_flow && (
          <Card className="min-w-0">
            <CardHeader title={t("Cash flow", "现金流")} />
            <div className="space-y-1 px-4 pb-3 text-[13px]">
              <div className="flex justify-between"><span className="text-fg-2">{t("Money in", "流入")}</span><Money minor={d.cash_flow.cash_received_minor} /></div>
              <div className="flex justify-between"><span className="text-fg-2">{t("Money out", "流出")}</span><Money minor={d.cash_flow.cash_paid_minor} /></div>
              <div className="flex justify-between border-t border-border pt-1 font-semibold"><span>{t("Net", "净额")}</span><Money minor={d.cash_flow.net_cash_flow_minor} sign="always" /></div>
            </div>
          </Card>
        )}
        {d.net_worth && (
          <Card className="min-w-0">
            <CardHeader title={t("Net worth", "净资产")} subtitle={d.net_worth.complete === false ? t("Some balances are estimated or missing", "部分余额为估算或缺失") : undefined} />
            <div className="space-y-1 px-4 pb-3 text-[13px]">
              <div className="flex justify-between"><span className="text-fg-2">{t("Start", "期初")}</span><Money minor={d.net_worth.start} /></div>
              <div className="flex justify-between"><span className="text-fg-2">{t("End", "期末")}</span><Money minor={d.net_worth.end} /></div>
              <div className="flex justify-between border-t border-border pt-1 font-semibold"><span>{t("Change", "变化")}</span><Money minor={d.net_worth.change} sign="always" /></div>
            </div>
          </Card>
        )}
      </div>

      {((d.recurring || []).length > 0 || (d.opportunities || []).length > 0) && (
        <div className="grid gap-3 lg:grid-cols-2">
          {(d.recurring || []).length > 0 && (
            <Card className="min-w-0">
              <CardHeader title={t("Recurring payments", "周期性付款")} subtitle={t(`About ${fmtMoney((d.recurring as any[]).filter((r) => r.is_active).reduce((a, r) => a + (r.monthly_minor || 0), 0))} per month`, `每月约 ${fmtMoney((d.recurring as any[]).filter((r) => r.is_active).reduce((a, r) => a + (r.monthly_minor || 0), 0))}`)} />
              <ul className="divide-y divide-border px-4 pb-2">
                {(d.recurring as any[]).slice(0, 8).map((r) => (
                  <li key={r.id} className="flex items-center gap-3 py-2 text-[13px]"><span className="min-w-0 flex-1 truncate">{r.name}<span className="text-fg-3"> · {r.category}</span></span><Money minor={r.monthly_minor} className="font-medium" /><span className="text-[11px] text-fg-3">/{t("mo", "月")}</span></li>
                ))}
              </ul>
            </Card>
          )}
          {(d.opportunities || []).length > 0 && (
            <Card className="min-w-0">
              <CardHeader title={t("Worth a look", "值得关注")} icon={<Lightbulb />} subtitle={t("Observations from your data — not financial advice", "基于您数据的观察 — 非理财建议")} />
              <ul className="space-y-1.5 px-4 pb-3 text-[13px] text-fg-2">{(d.opportunities as string[]).map((o, i) => <li key={i} className="flex gap-2"><span className="mt-[7px] size-1.5 shrink-0 rounded-full bg-primary" />{o}</li>)}</ul>
            </Card>
          )}
        </div>
      )}
    </div>
  );
}
