/* Insights: evidence-backed observations per month (category changes, anomalies, subscriptions, budgets). */
import { useMutation, useQuery } from "@tanstack/react-query";
import { AlertTriangle, ArrowRight, Check, Eye, EyeOff, Info, Lightbulb, RefreshCw, ThumbsUp, TrendingDown } from "lucide-react";
import { useMemo, useState } from "react";
import { Link } from "react-router";
import { toast } from "sonner";
import { EmptyState, ErrorState, LoadingBlock, Money, PageHeader } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/controls";
import { Badge, Card } from "@/components/ui/core";
import { api, qs } from "@/lib/api";
import { fmtMonth } from "@/lib/format";
import { useInvalidateAll } from "@/lib/queries";
import { useApp, useT } from "@/lib/store";
import { cn } from "@/lib/utils";

const KIND: Record<string, [string, string]> = {
  anomaly: ["Unusual transaction", "异常交易"], category_change: ["Category change", "分类变化"], merchant_change: ["Merchant change", "商户变化"],
  subscription: ["Subscription", "订阅"], price_increase: ["Price increase", "涨价"], budget: ["Budget", "预算"], income: ["Income", "收入"],
  savings: ["Savings", "储蓄"], duplicate_subscription: ["Possible duplicate subscription", "疑似重复订阅"], new_merchant: ["New merchant", "新商户"],
  recurring: ["Recurring payment", "周期性付款"], fees: ["Fees", "费用"], cash_flow: ["Cash flow", "现金流"],
};
const SEV: Record<string, { tone: string; en: string; zh: string; icon: typeof Info }> = {
  attention: { tone: "warning", en: "Worth checking", zh: "值得核查", icon: AlertTriangle },
  warning: { tone: "warning", en: "Worth checking", zh: "值得核查", icon: AlertTriangle },
  positive: { tone: "success", en: "Good news", zh: "好消息", icon: TrendingDown },
  info: { tone: "info", en: "For information", zh: "供参考", icon: Info },
};

export default function Insights() {
  const t = useT();
  const { lang } = useApp();
  const refresh = useInvalidateAll();
  const [showDismissed, setShowDismissed] = useState(false);
  const [kind, setKind] = useState("");
  const all = useQuery({ queryKey: ["insights", showDismissed], queryFn: () => api.get<any[]>("/api/insights", { include_dismissed: showDismissed }) });
  const periods = useMemo(() => [...new Set((all.data || []).map((i) => i.period))].sort().reverse(), [all.data]);
  const now = new Date();
  const thisMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  const [period, setPeriod] = useState<string>("");
  const current = period || periods[0] || thisMonth;
  const items = (all.data || []).filter((i) => i.period === current && (!kind || i.kind === kind));
  const kinds = [...new Set((all.data || []).filter((i) => i.period === current).map((i) => i.kind))];
  const gen = useMutation({
    mutationFn: (month: string) => api.post("/api/insights/generate", { month }),
    onSuccess: (r: any, month) => { toast.success(t(`Insights refreshed for ${fmtMonth(month, "en")}`, `已刷新 ${fmtMonth(month, "zh")} 的洞察`)); setPeriod(month); void refresh(); void all.refetch(); if (Array.isArray(r) && r.length === 0) toast.info(t("Nothing notable found", "未发现值得注意的事项")); },
    onError: (e: any) => toast.error(e.message),
  });
  const patch = useMutation({
    mutationFn: ({ id, status }: { id: number; status: string }) => api.patch(`/api/insights/${id}`, { status }),
    onSuccess: () => all.refetch(),
    onError: (e: any) => toast.error(e.message),
  });
  const monthOptions = useMemo(() => {
    const set = new Set(periods);
    for (let i = 0; i < 12; i++) { const d = new Date(now.getFullYear(), now.getMonth() - i, 1); set.add(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`); }
    return [...set].sort().reverse().map((p) => ({ value: p, label: fmtMonth(p, lang) + (periods.includes(p) ? "" : t(" · not generated", " · 未生成")) }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [periods, lang]);

  return (
    <div>
      <PageHeader title={t("Insights", "洞察")}
        subtitle={t("Observations calculated from your own data, each with the evidence behind it. They are prompts to look, not financial advice.", "根据您自己的数据计算得出的观察，并附有依据。它们只是提示，不构成理财建议。")}
        actions={
          <>
            <Select className="w-[200px]" value={current} onChange={(v) => { setPeriod(v); setKind(""); }} options={monthOptions} ariaLabel={t("Month", "月份")} />
            <Button variant="primary" loading={gen.isPending} onClick={() => gen.mutate(current)}><RefreshCw />{periods.includes(current) ? t("Refresh", "刷新") : t("Generate", "生成")}</Button>
          </>
        } />
      <div className="mb-3 flex flex-wrap items-center gap-1.5">
        <button onClick={() => setKind("")} className={cn("rounded-full border px-2.5 py-0.5 text-[12px]", !kind ? "border-primary bg-primary-soft text-primary-soft-fg" : "border-border text-fg-2 hover:bg-surface-2")}>{t("All", "全部")}</button>
        {kinds.map((k) => (
          <button key={k} onClick={() => setKind(kind === k ? "" : k)} className={cn("rounded-full border px-2.5 py-0.5 text-[12px]", kind === k ? "border-primary bg-primary-soft text-primary-soft-fg" : "border-border text-fg-2 hover:bg-surface-2")}>
            {KIND[k] ? t(KIND[k][0], KIND[k][1]) : k.replaceAll("_", " ")}
          </button>
        ))}
        <label className="ml-auto flex cursor-pointer items-center gap-2 text-[12.5px] text-fg-3">
          <input type="checkbox" checked={showDismissed} onChange={(e) => setShowDismissed(e.target.checked)} className="accent-[var(--primary)]" />{t("Show dismissed", "显示已忽略")}
        </label>
      </div>
      {all.error ? <Card><ErrorState error={all.error} onRetry={() => all.refetch()} /></Card> : all.isLoading ? <LoadingBlock h={300} /> : items.length === 0 ? (
        <Card><EmptyState icon={<Lightbulb />} title={periods.includes(current) ? t("Nothing to show for this month", "本月暂无可显示内容") : t("No insights generated for this month yet", "本月尚未生成洞察")}
          body={t("Insights compare the month with your history: category and merchant changes, unusual amounts, subscriptions and budgets.", "洞察会将该月与您的历史数据比较：分类与商户变化、异常金额、订阅和预算。")}
          action={<Button size="sm" variant="outline" loading={gen.isPending} onClick={() => gen.mutate(current)}><RefreshCw />{t("Generate now", "立即生成")}</Button>} /></Card>
      ) : (
        <div className="grid gap-3 lg:grid-cols-2">
          {items.map((i) => {
            const sev = SEV[i.severity] || SEV.info;
            const ids: number[] = i.evidence?.transaction_ids || [];
            const dismissed = i.status === "dismissed";
            return (
              <Card key={i.id} className={cn("flex min-w-0 flex-col", dismissed && "opacity-60")}>
                <div className="flex items-start gap-3 px-4 pt-3.5">
                  <span className={cn("mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-md", sev.tone === "warning" ? "bg-warning-soft text-warning" : sev.tone === "success" ? "bg-success-soft text-success" : "bg-info-soft text-info")}>
                    <sev.icon className="size-4" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge tone={sev.tone}>{lang === "zh" ? sev.zh : sev.en}</Badge>
                      <span className="text-[11.5px] text-fg-3">{KIND[i.kind] ? t(KIND[i.kind][0], KIND[i.kind][1]) : i.kind}</span>
                      {i.status === "useful" && <Badge tone="primary"><ThumbsUp className="size-3" />{t("Useful", "有用")}</Badge>}
                    </div>
                    <p className="mt-1 text-[14px] font-semibold leading-snug">{i.title}</p>
                    <p className="mt-1 text-[13px] leading-relaxed text-fg-2">{i.body}</p>
                  </div>
                  {i.impact_minor ? <Money minor={i.impact_minor} sign="always" className={cn("shrink-0 text-[14px] font-semibold", i.severity === "positive" ? "text-positive" : "text-fg")} /> : null}
                </div>
                <div className="mt-auto flex flex-wrap items-center gap-2 px-4 pb-3 pt-3">
                  {ids.length > 0 && <Link to={"/transactions" + qs({ ids: ids.join(",") })} className="inline-flex items-center gap-1 text-[12.5px] font-medium text-primary hover:underline">{t(`View ${ids.length} transaction${ids.length === 1 ? "" : "s"}`, `查看 ${ids.length} 笔交易`)}<ArrowRight className="size-3.5" /></Link>}
                  {!ids.length && i.evidence?.category_id && <Link to={"/transactions" + qs({ category_ids: i.evidence.category_id, start: `${i.period}-01`, end: monthEnd(i.period) })} className="inline-flex items-center gap-1 text-[12.5px] font-medium text-primary hover:underline">{t("View category transactions", "查看该分类交易")}<ArrowRight className="size-3.5" /></Link>}
                  <span className="ml-auto flex gap-1">
                    {!dismissed && i.status !== "useful" && <Button size="xs" variant="ghost" onClick={() => patch.mutate({ id: i.id, status: "useful" })}><Check />{t("Useful", "有用")}</Button>}
                    {dismissed ? <Button size="xs" variant="ghost" onClick={() => patch.mutate({ id: i.id, status: "new" })}><Eye />{t("Restore", "恢复")}</Button>
                      : <Button size="xs" variant="ghost" onClick={() => patch.mutate({ id: i.id, status: "dismissed" })}><EyeOff />{t("Dismiss", "忽略")}</Button>}
                  </span>
                </div>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}

function monthEnd(ym: string) {
  const [y, m] = ym.split("-").map(Number);
  return `${ym}-${String(new Date(y, m, 0).getDate()).padStart(2, "0")}`;
}
