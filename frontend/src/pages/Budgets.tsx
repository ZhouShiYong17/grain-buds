/* Budgets: limits with their own periods, live status, projection and six-month history; suggested limits from history. */
import { useMutation, useQuery } from "@tanstack/react-query";
import { AlertTriangle, ArrowRight, Pencil, PiggyBank, Plus, Sparkles, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { Link } from "react-router";
import { toast } from "sonner";
import { EmptyState, ErrorState, LoadingBlock, LoadingCards, Money, PageHeader } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Combobox, Segmented, Select, Switch } from "@/components/ui/controls";
import { Badge, Card, CardHeader, Field, Input } from "@/components/ui/core";
import { Dialog, Tip, useConfirm } from "@/components/ui/overlays";
import { api, qs } from "@/lib/api";
import { fmtDate, fmtMonth, fmtPct, isoDate } from "@/lib/format";
import { useCategories, useCategoryOptions, useInvalidateAll, useTags } from "@/lib/queries";
import { useApp, useFilterParams, useT } from "@/lib/store";
import { cn } from "@/lib/utils";

const STATUS: Record<string, { tone: "success" | "warning" | "danger" | "neutral"; bar: string; en: string; zh: string }> = {
  on_track: { tone: "success", bar: "bg-positive", en: "On track", zh: "正常" },
  approaching_limit: { tone: "warning", bar: "bg-warning", en: "Approaching limit", zh: "接近上限" },
  likely_to_exceed: { tone: "warning", bar: "bg-warning", en: "Likely to exceed", zh: "可能超支" },
  exceeded: { tone: "danger", bar: "bg-danger", en: "Over budget", zh: "已超支" },
};
const PERIODS: { value: string; en: string; zh: string }[] = [
  { value: "weekly", en: "Weekly", zh: "每周" }, { value: "monthly", en: "Monthly", zh: "每月" }, { value: "annual", en: "Yearly", zh: "每年" },
  { value: "custom", en: "Custom dates", zh: "自定义日期" }, { value: "event", en: "Event or trip", zh: "活动或旅行" },
];

type Draft = { id?: number; name: string; amount: string; scope: string; category_id: string; tag_id: string; period_type: string; start_date: string; end_date: string; warn_threshold_pct: string; rollover: boolean; is_active: boolean };

export default function Budgets() {
  const t = useT();
  const { lang } = useApp();
  const f = useFilterParams();
  const today = isoDate(new Date());
  const asOf = f.end < today ? f.end : f.start > today ? f.start : undefined;
  const q = useQuery({ queryKey: ["budgets", f, asOf], queryFn: () => api.get<any>("/api/budgets", { ...f, today: asOf }) });
  const cats = useCategories();
  const catName = useMemo(() => new Map((cats.data || []).map((c) => [c.id, lang === "zh" && c.name_zh ? c.name_zh : c.name])), [cats.data, lang]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const d = q.data;
  const active = (d?.budgets || []).filter((b: any) => b.is_active);
  const counts = active.reduce((a: Record<string, number>, b: any) => ({ ...a, [b.status]: (a[b.status] || 0) + 1 }), {});
  const label = (b: any) => (b.scope === "category" && b.category_id && catName.get(b.category_id)) || b.name;

  const open = (b?: any, preset?: Partial<Draft>) => setDraft({
    id: b?.id, name: b?.name || "", amount: b?.amount_minor ? (b.amount_minor / 100).toFixed(2) : "", scope: b?.scope || "total",
    category_id: b?.category_id ? String(b.category_id) : "", tag_id: b?.tag_id ? String(b.tag_id) : "", period_type: b?.period_type || "monthly",
    start_date: b?.period_start || today, end_date: b?.period_end || today, warn_threshold_pct: String(b?.warn_threshold_pct ?? 80),
    rollover: !!b?.rollover, is_active: b?.is_active ?? true, ...preset,
  });

  return (
    <div>
      <PageHeader title={t("Budgets", "预算")}
        subtitle={t("Each budget runs on its own period, regardless of the date range above. Projections assume you keep spending at this period's pace.", "每个预算按自己的周期计算，不受上方日期范围影响。预测假设您按本期速度继续消费。")}
        actions={<Button variant="primary" onClick={() => open()}><Plus />{t("New budget", "新建预算")}</Button>} />

      {q.error ? <Card><ErrorState error={q.error} onRetry={() => q.refetch()} /></Card> : !d ? <><LoadingCards n={3} /><LoadingBlock className="mt-3" h={260} /></> : (
        <>
          {(d.warnings || []).map((w: string) => (
            <p key={w} className="mb-3 flex items-start gap-2 rounded-md border border-warning/30 bg-warning-soft px-3 py-2 text-[12.5px] text-warning"><AlertTriangle className="mt-0.5 size-4 shrink-0" />{w}</p>
          ))}
          {active.length > 0 && (
            <div className="mb-3 flex flex-wrap items-center gap-2 text-[12.5px] text-fg-2">
              <span className="font-medium text-fg">{t(`${active.length} active`, `${active.length} 个生效中`)}</span>
              {Object.entries(STATUS).map(([k, s]) => counts[k] ? <Badge key={k} tone={s.tone}>{counts[k]} · {lang === "zh" ? s.zh : s.en}</Badge> : null)}
            </div>
          )}
          {!d.budgets.length ? (
            <Card><EmptyState icon={<PiggyBank />} title={t("No budgets yet", "尚无预算")}
              body={t("Start with one monthly limit for total spending, or pick a category you want to keep an eye on. Suggested limits based on your history are below.", "可以先为总支出设一个月度上限，或选择一个想关注的分类。下方有基于历史数据的建议额度。")}
              action={<Button size="sm" variant="primary" onClick={() => open()}><Plus />{t("New budget", "新建预算")}</Button>} /></Card>
          ) : (
            <div className="grid gap-3 lg:grid-cols-2 2xl:grid-cols-3">
              {d.budgets.map((b: any) => <BudgetCard key={b.id} b={b} name={label(b)} onEdit={() => open(b)} />)}
            </div>
          )}

          {!!d.suggestions?.length && (
            <Card className="mt-4">
              <CardHeader icon={<Sparkles />} title={t("Suggested limits", "建议额度")} subtitle={t("Median of your last 3 complete months, excluding exceptional purchases. A starting point, not advice.", "基于最近 3 个完整月份的中位数（不含特殊大额消费）。仅供参考，非理财建议。")} />
              <div className="overflow-x-auto px-1 pb-2">
                <table className="data-table w-full text-[13px]">
                  <thead><tr><th className="text-left">{t("Category", "分类")}</th><th className="text-right">{t("Typical month", "典型月份")}</th><th className="text-right">{t("Suggested limit", "建议额度")}</th><th /></tr></thead>
                  <tbody>{d.suggestions.map((x: any) => (
                    <tr key={x.category_id}>
                      <td className="font-medium">{catName.get(x.category_id) || x.name}</td>
                      <td className="text-right"><Money minor={x.median_minor} /></td>
                      <td className="text-right"><Money minor={x.suggested_minor} className="font-semibold" /></td>
                      <td className="text-right"><Button size="xs" variant="outline" onClick={() => open(undefined, { name: x.name, scope: "category", category_id: String(x.category_id), amount: (x.suggested_minor / 100).toFixed(2) })}>{t("Use", "采用")}</Button></td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
            </Card>
          )}
        </>
      )}
      {draft && <BudgetDialog draft={draft} setDraft={setDraft} />}
    </div>
  );
}

function BudgetCard({ b, name, onEdit }: { b: any; name: string; onEdit: () => void }) {
  const t = useT();
  const { lang } = useApp();
  const st = STATUS[b.status] || STATUS.on_track;
  const pct = Number(b.used_pct) || 0;
  const per = PERIODS.find((p) => p.value === b.period_type);
  const hist: any[] = b.history || [];
  const hmax = Math.max(1, ...hist.map((h) => Math.max(h.spent_minor, h.amount_minor)));
  const ledger = "/transactions" + qs({ start: b.period_start, end: b.period_end, category_ids: b.category_id || undefined, tag_id: b.tag_id || undefined });
  return (
    <Card className={cn("flex min-w-0 flex-col", !b.is_active && "opacity-60")}>
      <div className="flex items-start gap-2 px-4 pt-3.5">
        <div className="min-w-0 flex-1">
          <p className="truncate text-[14px] font-semibold">{name}</p>
          <p className="mt-0.5 text-[11.5px] text-fg-3">{per ? (lang === "zh" ? per.zh : per.en) : b.period_type} · {fmtDate(b.period_start, lang)} – {fmtDate(b.period_end, lang)}</p>
        </div>
        {b.is_active ? <Badge tone={st.tone}>{lang === "zh" ? st.zh : st.en}</Badge> : <Badge tone="neutral">{t("Paused", "已暂停")}</Badge>}
        <Button size="icon-sm" variant="ghost" aria-label={t("Edit budget", "编辑预算")} onClick={onEdit}><Pencil /></Button>
      </div>
      <div className="px-4 pt-3">
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-[20px] font-semibold tracking-[-0.01em]"><Money minor={b.spent_minor} /></span>
          <span className="text-[12.5px] text-fg-3">{t("of", "/")} <Money minor={b.available_minor} />{b.rollover_minor ? <span className="ml-1">({t("incl.", "含结转")} <Money minor={b.rollover_minor} />{t(" rolled over", "")})</span> : null}</span>
        </div>
        <div className="relative mt-2 h-2 rounded-full bg-surface-3">
          <div className={cn("h-2 rounded-full", b.is_active ? st.bar : "bg-fg-3")} style={{ width: `${Math.min(100, Math.max(1, pct))}%` }} />
          <Tip content={t(`Warning at ${b.warn_threshold_pct}%`, `${b.warn_threshold_pct}% 时提醒`)}>
            <span className="absolute -top-0.5 h-3 w-0.5 rounded bg-fg-3/60" style={{ left: `${Math.min(100, b.warn_threshold_pct)}%` }} />
          </Tip>
        </div>
        <p className="mt-1 text-[11.5px] text-fg-3">{t(`${fmtPct(pct)} used · ${b.remaining_days} day${b.remaining_days === 1 ? "" : "s"} left`, `已用 ${fmtPct(pct)} · 剩余 ${b.remaining_days} 天`)}</p>
      </div>
      <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 border-t border-border px-4 py-3 text-[12px] sm:grid-cols-4">
        <div><dt className="text-fg-3">{t("Remaining", "剩余")}</dt><dd className={cn("font-semibold", b.remaining_minor < 0 && "text-negative")}><Money minor={b.remaining_minor} /></dd></div>
        <div><dt className="text-fg-3">{t("Per day left", "每日可用")}</dt><dd className="font-semibold"><Money minor={b.daily_available_minor} /></dd></div>
        <div><dt className="text-fg-3">{t("Projected", "预计")}</dt><dd className="font-semibold"><Money minor={b.projected_minor} /></dd></div>
        <div><dt className="text-fg-3">{t("Projected over", "预计超支")}</dt><dd className={cn("font-semibold", b.expected_overspend_minor > 0 && "text-negative")}><Money minor={b.expected_overspend_minor} /></dd></div>
      </dl>
      {hist.length > 0 && (
        <div className="border-t border-border px-4 py-2.5">
          <p className="mb-1.5 text-[11px] font-medium text-fg-3">{t("Last 6 months", "近 6 个月")}</p>
          <div className="flex h-12 items-end gap-1.5" role="img" aria-label={t("Monthly spending against the limit", "每月支出与额度对比")}>
            {hist.map((h) => (
              <Tip key={h.month} content={<span>{fmtMonth(h.month, lang)}: <Money minor={h.spent_minor} /> / <Money minor={h.amount_minor} /></span>}>
                <div className="flex h-full flex-1 flex-col items-center justify-end">
                  <div className={cn("w-full max-w-[28px] rounded-t-sm", h.over ? "bg-danger" : "bg-primary/70")} style={{ height: `${Math.max(3, (h.spent_minor / hmax) * 100)}%` }} />
                </div>
              </Tip>
            ))}
          </div>
          <div className="mt-1 flex gap-1.5">{hist.map((h) => <span key={h.month} className="flex-1 text-center text-[10.5px] text-fg-3">{fmtMonth(h.month, lang, true).split(" ")[0]}</span>)}</div>
        </div>
      )}
      <div className="mt-auto border-t border-border px-4 py-2">
        <Link to={ledger} className="inline-flex items-center gap-1 text-[12.5px] font-medium text-primary hover:underline">{t("View transactions", "查看交易")}<ArrowRight className="size-3.5" /></Link>
      </div>
    </Card>
  );
}

function BudgetDialog({ draft, setDraft }: { draft: Draft; setDraft: (d: Draft | null) => void }) {
  const t = useT();
  const { lang } = useApp();
  const confirm = useConfirm();
  const refresh = useInvalidateAll();
  const cats = useCategoryOptions(["expense"]);
  const tags = useTags();
  const [err, setErr] = useState<string | null>(null);
  const set = (p: Partial<Draft>) => setDraft({ ...draft, ...p });
  const custom = ["custom", "event"].includes(draft.period_type);
  const save = useMutation({
    mutationFn: () => {
      const body: any = {
        name: draft.name.trim() || (draft.scope === "total" ? t("Total spending", "总支出") : cats.find((c) => c.value === draft.category_id)?.label || "Budget"),
        amount: draft.amount, scope: draft.scope, period_type: draft.period_type,
        category_id: draft.scope === "category" ? Number(draft.category_id) : null, tag_id: draft.scope === "tag" ? Number(draft.tag_id) : null,
        warn_threshold_pct: Number(draft.warn_threshold_pct), rollover: draft.period_type === "monthly" && draft.rollover, is_active: draft.is_active,
      };
      if (custom) { body.start_date = draft.start_date; body.end_date = draft.end_date; }
      return draft.id ? api.patch(`/api/budgets/${draft.id}`, body) : api.post("/api/budgets", body);
    },
    onSuccess: () => { toast.success(draft.id ? t("Budget updated", "预算已更新") : t("Budget created", "预算已创建")); void refresh(); setDraft(null); },
    onError: (e: any) => setErr(e.message),
  });
  const del = useMutation({
    mutationFn: () => api.del(`/api/budgets/${draft.id}`),
    onSuccess: () => { toast.success(t("Budget deleted", "预算已删除")); void refresh(); setDraft(null); },
    onError: (e: any) => toast.error(e.message),
  });
  const submit = () => {
    setErr(null);
    if (!(Number(draft.amount) > 0)) return setErr(t("Enter an amount greater than zero.", "请输入大于零的金额。"));
    if (draft.scope === "category" && !draft.category_id) return setErr(t("Choose a category.", "请选择分类。"));
    if (draft.scope === "tag" && !draft.tag_id) return setErr(t("Choose a tag.", "请选择标签。"));
    if (custom && draft.end_date < draft.start_date) return setErr(t("The end date is before the start date.", "结束日期早于开始日期。"));
    const w = Number(draft.warn_threshold_pct);
    if (!(w >= 1 && w <= 100)) return setErr(t("The warning threshold must be between 1 and 100.", "提醒阈值须在 1 到 100 之间。"));
    save.mutate();
  };
  return (
    <Dialog open onOpenChange={(o) => !o && setDraft(null)} title={draft.id ? t("Edit budget", "编辑预算") : t("New budget", "新建预算")}
      footer={
        <div className="flex w-full items-center gap-2">
          {draft.id && <Button variant="danger-outline" disabled={del.isPending} onClick={async () => { if (await confirm({ title: t("Delete this budget?", "删除此预算？"), body: t("Its history is recalculated from transactions, so nothing else is lost.", "历史数据由交易重新计算，其他数据不会丢失。"), danger: true, confirmLabel: t("Delete", "删除"), cancelLabel: t("Cancel", "取消") })) del.mutate(); }}><Trash2 />{t("Delete", "删除")}</Button>}
          <span className="flex-1" />
          <Button variant="outline" onClick={() => setDraft(null)}>{t("Cancel", "取消")}</Button>
          <Button variant="primary" loading={save.isPending} onClick={submit}>{t("Save budget", "保存预算")}</Button>
        </div>
      }>
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <Field label={t("Applies to", "适用范围")}>
          <Segmented value={draft.scope} onChange={(scope) => set({ scope })} options={[{ value: "total", label: t("All spending", "全部支出") }, { value: "category", label: t("A category", "某个分类") }, { value: "tag", label: t("A tag", "某个标签") }]} />
        </Field>
        {draft.scope === "category" && <Field label={t("Category", "分类")}><Combobox value={draft.category_id} onChange={(v: string) => set({ category_id: v })} options={cats} placeholder={t("Choose a category…", "选择分类…")} /></Field>}
        {draft.scope === "tag" && <Field label={t("Tag", "标签")}><Select value={draft.tag_id} onChange={(v) => set({ tag_id: v })} options={(tags.data || []).map((x) => ({ value: String(x.id), label: x.name }))} placeholder={t("Choose a tag…", "选择标签…")} /></Field>}
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={t("Name", "名称")} hint={t("Optional — defaults to the category", "可选 — 默认使用分类名称")}><Input value={draft.name} maxLength={120} onChange={(e) => set({ name: e.target.value })} /></Field>
          <Field label={t("Limit (SGD)", "额度（新元）")}><Input type="number" inputMode="decimal" min="0.01" step="0.01" value={draft.amount} onChange={(e) => set({ amount: e.target.value })} className="num" /></Field>
        </div>
        <Field label={t("Period", "周期")}><Select value={draft.period_type} onChange={(period_type) => set({ period_type })} options={PERIODS.map((p) => ({ value: p.value, label: lang === "zh" ? p.zh : p.en }))} /></Field>
        {custom && (
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t("From", "开始")}><Input type="date" value={draft.start_date} onChange={(e) => set({ start_date: e.target.value })} /></Field>
            <Field label={t("To", "结束")}><Input type="date" value={draft.end_date} onChange={(e) => set({ end_date: e.target.value })} /></Field>
          </div>
        )}
        <Field label={t("Warn me at (% used)", "提醒阈值（已用 %）")}><Input type="number" min={1} max={100} value={draft.warn_threshold_pct} onChange={(e) => set({ warn_threshold_pct: e.target.value })} className="num w-[120px]" /></Field>
        {draft.period_type === "monthly" && (
          <label className="flex items-center justify-between gap-3 text-[13px]"><span>{t("Carry unused amount into next month", "未用额度结转至下月")}</span><Switch checked={draft.rollover} onChange={(rollover) => set({ rollover })} label={t("Rollover", "结转")} /></label>
        )}
        <label className="flex items-center justify-between gap-3 text-[13px]"><span>{t("Active", "生效")}</span><Switch checked={draft.is_active} onChange={(is_active) => set({ is_active })} label={t("Active", "生效")} /></label>
        {err && <p className="text-[12.5px] text-danger">{err}</p>}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}
