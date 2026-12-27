/* Review Center: prioritised queue of items that genuinely need the user's judgement. */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlarmClock, ArrowRightLeft, Check, CheckCheck, ChevronDown, ChevronRight, CircleHelp, Copy, FileWarning, Keyboard,
  PencilLine, Receipt, RotateCcw, Sparkles, Tags, X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router";
import { toast } from "sonner";
import { EmptyState, ErrorState, LoadingBlock, Money, PageHeader } from "@/components/common";
import { TransactionDrawer } from "@/components/txn/TransactionDrawer";
import { CategoryBadge } from "@/components/txn/badges";
import { Button } from "@/components/ui/button";
import { Checkbox, Combobox, Segmented, Select } from "@/components/ui/controls";
import { Badge, Card, Kbd } from "@/components/ui/core";
import { Popover, Tip } from "@/components/ui/overlays";
import { api } from "@/lib/api";
import { fmtDate, fmtDateTime } from "@/lib/format";
import { useCategoryOptions, usePurposeOptions, useTxnTypeOptions, useTypeLabel } from "@/lib/queries";
import { useApp, useT } from "@/lib/store";
import { cn } from "@/lib/utils";

const GROUPS: { id: string; en: string; zh: string; icon: typeof Tags }[] = [
  { id: "", en: "All", zh: "全部", icon: CheckCheck },
  { id: "categories", en: "Categories", zh: "分类与商户", icon: Tags },
  { id: "transfers", en: "Transfers", zh: "转账与用途", icon: ArrowRightLeft },
  { id: "duplicates", en: "Duplicates", zh: "疑似重复", icon: Copy },
  { id: "refunds", en: "Refunds", zh: "退款", icon: Receipt },
  { id: "statements", en: "Statements", zh: "账单问题", icon: FileWarning },
  { id: "currency", en: "Currency", zh: "币种", icon: CircleHelp },
  { id: "unusual", en: "Unusual", zh: "异常", icon: Sparkles },
  { id: "recurring", en: "Recurring", zh: "周期性", icon: AlarmClock },
];

const KIND_ZH: Record<string, string> = {
  possible_duplicate: "疑似重复", possible_transfer: "疑似转账", possible_cc_payment: "疑似信用卡还款", unclear_purpose: "转账用途不明",
  unmatched_refund: "未匹配退款", refund_suggestion: "疑似退款", unknown_merchant: "未知商户", uncategorised: "未分类",
  low_confidence: "置信度低", reconciliation_mismatch: "对账不符", missing_account: "新账户", missing_date: "缺少日期",
  missing_amount: "缺少金额", low_confidence_ocr: "OCR 置信度低", currency_ambiguity: "缺少汇率", unusual_transaction: "异常交易",
  suspicious_content: "可疑指令文本", recurring_suggestion: "周期性付款",
};

const ACK_KINDS = new Set(["unusual_transaction", "suspicious_content", "low_confidence_ocr", "reconciliation_mismatch", "missing_account",
  "currency_ambiguity", "missing_date", "missing_amount"]);
const LINK_KINDS = new Set(["possible_transfer", "possible_cc_payment", "refund_suggestion"]);
const EDITABLE_KINDS = new Set(["unknown_merchant", "uncategorised", "low_confidence", "unclear_purpose", "unmatched_refund", "unusual_transaction", "suspicious_content", "low_confidence_ocr"]);

function priorityTone(p: number) {
  return p >= 70 ? { tone: "danger", en: "High", zh: "高" } : p >= 45 ? { tone: "warning", en: "Medium", zh: "中" } : { tone: "neutral", en: "Low", zh: "低" };
}

export default function Review() {
  const t = useT();
  const { lang } = useApp();
  const qc = useQueryClient();
  const [sp, setSp] = useSearchParams();
  const status = sp.get("status") || "open";
  const group = sp.get("group") || "";
  const kind = sp.get("kind") || "";
  const statementId = sp.get("statement_id") || "";
  const minPriority = sp.get("min_priority") || "0";
  const setParam = (k: string, v: string) => {
    const n = new URLSearchParams(sp);
    if (v) n.set(k, v); else n.delete(k);
    if (k === "group") n.delete("kind");
    setSp(n, { replace: true });
  };
  const params = { status, group: group || undefined, kind: kind || undefined, statement_id: statementId || undefined, min_priority: minPriority, limit: 200 };
  const q = useQuery({ queryKey: ["review", params], queryFn: () => api.get("/api/review", params) });
  const all = useQuery({ queryKey: ["review", "counts", status], queryFn: () => api.get("/api/review", { status, limit: 1 }) });
  const stmts = useQuery({ queryKey: ["statements"], queryFn: () => api.get<any[]>("/api/statements"), staleTime: 60_000 });
  const [selected, setSelected] = useState<number[]>([]);
  const [focus, setFocus] = useState(0);
  const [editing, setEditing] = useState<number | null>(null);
  const [txnId, setTxnId] = useState<number | null>(null);
  const items: any[] = q.data?.items || [];
  useEffect(() => { setSelected([]); setFocus(0); setEditing(null); }, [status, group, kind, statementId, minPriority]);

  const refresh = useCallback(() => {
    for (const k of ["review", "review-count", "transactions", "dashboard", "spending", "budgets", "txn"]) qc.invalidateQueries({ queryKey: [k] });
  }, [qc]);

  const lastUndo = useRef<number | null>(null);
  const act = useMutation({
    mutationFn: async ({ id, action, body }: { id: number; action: string; body?: unknown }) => api.post(`/api/review/${id}/${action}`, body ?? {}),
    onSuccess: (_r, v) => {
      if (v.action !== "undo") {
        lastUndo.current = v.id;
        const label = { accept: t("Accepted", "已接受"), reject: t("Rejected", "已拒绝"), snooze: t("Snoozed for 7 days", "已推迟 7 天"), edit: t("Saved", "已保存") }[v.action] || t("Done", "完成");
        toast.success(label, { action: { label: t("Undo", "撤销"), onClick: () => undo(v.id) } });
      } else toast.success(t("Undone", "已撤销"));
      setEditing(null);
      refresh();
    },
    onError: (e: any) => toast.error(e.message),
  });
  const undo = (id: number) => act.mutate({ id, action: "undo" });
  const batch = useMutation({
    mutationFn: (body: any) => api.post("/api/review/batch", body),
    onSuccess: (r: any) => {
      toast.success(t(`${r.done ?? r.ok ?? selected.length} items updated`, `已处理 ${r.done ?? r.ok ?? selected.length} 项`));
      if (r.failed?.length) toast.warning(t(`${r.failed.length} could not be applied`, `${r.failed.length} 项无法处理`));
      setSelected([]);
      refresh();
    },
    onError: (e: any) => toast.error(e.message),
  });

  // Keyboard shortcuts: j/k navigate, a accept, e edit, r reject, l later, x select, o open, u undo last.
  useEffect(() => {
    const fn = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || (e.target as HTMLElement)?.isContentEditable || e.ctrlKey || e.metaKey || e.altKey) return;
      if (document.querySelector("[role=dialog]")) return;
      const it = items[focus];
      const k = e.key.toLowerCase();
      if (k === "j" || e.key === "ArrowDown") { setFocus((f) => Math.min(items.length - 1, f + 1)); e.preventDefault(); }
      else if (k === "k" || e.key === "ArrowUp") { setFocus((f) => Math.max(0, f - 1)); e.preventDefault(); }
      else if (!it) return;
      else if (k === "a" && status === "open") act.mutate({ id: it.id, action: "accept" });
      else if (k === "r" && status === "open") act.mutate({ id: it.id, action: "reject" });
      else if (k === "l" && status === "open") act.mutate({ id: it.id, action: "snooze", body: { days: 7 } });
      else if (k === "e" && status === "open") setEditing(it.id);
      else if (k === "x") setSelected((s) => (s.includes(it.id) ? s.filter((x) => x !== it.id) : [...s, it.id]));
      else if (k === "o" && it.transaction) setTxnId(it.transaction.id);
      else if (k === "u" && lastUndo.current) undo(lastUndo.current);
    };
    window.addEventListener("keydown", fn);
    return () => window.removeEventListener("keydown", fn);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, focus, status]);
  useEffect(() => {
    document.getElementById(`review-${items[focus]?.id}`)?.scrollIntoView({ block: "nearest" });
  }, [focus, items]);

  const counts = all.data?.counts_by_group || {};
  const total = all.data?.status_total ?? 0;
  const openTotal = all.data?.open_total ?? 0;
  const allSelected = items.length > 0 && selected.length === items.length;

  return (
    <div>
      <PageHeader title={t("Review Center", "审核中心")}
        subtitle={status === "open"
          ? (openTotal ? t(`${openTotal} item${openTotal === 1 ? "" : "s"} need your judgement — highest financial impact first`, `${openTotal} 项需要您判断 — 按财务影响从高到低排列`) : t("You're all caught up", "已全部处理完毕"))
          : status === "snoozed" ? t("Items you postponed. They return to the queue after 7 days.", "已推迟的项目，7 天后会回到待处理队列。")
          : t("Most recent first. Items you handled here can be undone.", "按时间倒序。在此处理的项目可以撤销。")}
        actions={
          <>
            <Segmented value={status} onChange={(v) => setParam("status", v === "open" ? "" : v)} options={[
              { value: "open", label: t("Open", "待处理") }, { value: "snoozed", label: t("Later", "稍后") }, { value: "resolved", label: t("Resolved", "已处理") }, { value: "dismissed", label: t("Rejected", "已拒绝") },
            ]} />
            <ShortcutHelp />
          </>
        } />
      <div className="grid gap-4 lg:grid-cols-[220px_minmax(0,1fr)]">
        <aside className="space-y-3">
          <Card className="p-1.5">
            <nav aria-label={t("Review reasons", "审核原因")}>
              {GROUPS.map((g) => {
                const n = g.id ? counts[g.id] || 0 : total;
                if (g.id && !n && group !== g.id) return null;
                return (
                  <button key={g.id || "all"} onClick={() => setParam("group", g.id)}
                    className={cn("flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[13px]", group === g.id ? "bg-primary-soft text-primary-soft-fg font-medium" : "text-fg-2 hover:bg-surface-3")}>
                    <g.icon className="size-4 shrink-0 opacity-80" />
                    <span className="min-w-0 flex-1 truncate">{lang === "zh" ? g.zh : g.en}</span>
                    <span className="text-xs num opacity-80">{n}</span>
                  </button>
                );
              })}
            </nav>
          </Card>
          {group && q.data?.counts_by_kind && Object.keys(q.data.counts_by_kind).length > 1 && (
            <Card className="p-1.5">
              <p className="px-2.5 pb-1 pt-1.5 text-[11px] font-semibold text-fg-3">{t("Reason", "原因")}</p>
              {Object.entries(q.data.counts_by_kind as Record<string, number>).map(([k, n]) => (
                <button key={k} onClick={() => setParam("kind", kind === k ? "" : k)}
                  className={cn("flex w-full items-center justify-between rounded-md px-2.5 py-1 text-[12.5px]", kind === k ? "bg-surface-3 font-medium text-fg" : "text-fg-2 hover:bg-surface-3")}>
                  <span className="truncate">{lang === "zh" ? KIND_ZH[k] || k : items.find((i) => i.kind === k)?.kind_label || k}</span><span className="num text-fg-3">{n}</span>
                </button>
              ))}
            </Card>
          )}
          <Card className="space-y-2.5 p-3">
            <div>
              <p className="mb-1 text-[11.5px] font-medium text-fg-3">{t("Statement", "账单")}</p>
              <Combobox size="sm" value={statementId} onChange={(v: string) => setParam("statement_id", v === statementId ? "" : v)} placeholder={t("All statements", "全部账单")}
                options={(stmts.data || []).map((s) => ({ value: String(s.id), label: s.file_name, hint: s.period_end ? fmtDate(s.period_end, lang, false) : undefined }))} />
            </div>
            <div>
              <p className="mb-1 text-[11.5px] font-medium text-fg-3">{t("Priority", "优先级")}</p>
              <Select size="sm" value={minPriority} onChange={(v) => setParam("min_priority", v === "0" ? "" : v)} options={[
                { value: "0", label: t("All priorities", "全部") }, { value: "45", label: t("Medium and high", "中及以上") }, { value: "70", label: t("High only", "仅高") },
              ]} />
            </div>
            {(statementId || minPriority !== "0" || kind) && <Button variant="link" size="sm" onClick={() => setSp(new URLSearchParams(status !== "open" ? { status } : {}), { replace: true })}>{t("Clear filters", "清除筛选")}</Button>}
          </Card>
        </aside>

        <section className="min-w-0">
          {items.length > 0 && (
            <div className="sticky top-0 z-10 -mx-1 mb-2 flex flex-wrap items-center gap-2 rounded-lg bg-bg/95 px-1 py-1.5 backdrop-blur">
              <label className="flex items-center gap-2 px-2 text-[12.5px] text-fg-3">
                <Checkbox checked={allSelected ? true : selected.length ? "indeterminate" : false} onChange={(v) => setSelected(v ? items.map((i) => i.id) : [])} label={t("Select all", "全选")} />
                {selected.length ? t(`${selected.length} selected`, `已选 ${selected.length} 项`) : t(`${q.data?.total ?? items.length} items`, `${q.data?.total ?? items.length} 项`)}
              </label>
              {selected.length > 0 && status === "open" && (
                <>
                  <Button size="sm" variant="primary" loading={batch.isPending} onClick={() => batch.mutate({ ids: selected, action: "accept" })}><Check />{t("Accept suggestions", "接受建议")}</Button>
                  <BatchCategorise disabled={batch.isPending} onApply={(cid) => batch.mutate({ ids: selected, action: "edit", changes: { category_id: cid }, scope: "single" })} />
                  <Button size="sm" variant="outline" onClick={() => batch.mutate({ ids: selected, action: "snooze" })}><AlarmClock />{t("Later", "稍后")}</Button>
                  <Button size="sm" variant="ghost" onClick={() => batch.mutate({ ids: selected, action: "reject" })}><X />{t("Reject", "拒绝")}</Button>
                </>
              )}
            </div>
          )}
          {q.error ? <ErrorState error={q.error} onRetry={() => q.refetch()} /> : q.isLoading ? <LoadingBlock h={420} /> : items.length === 0 ? (
            <Card>
              <EmptyState icon={<CheckCheck />} title={status === "open" ? t("Nothing to review", "暂无待审核项目") : t("Nothing here", "暂无内容")}
                body={status === "open" ? t("Everything that needed clarification has been handled. New items appear here after imports.", "需要确认的事项都已处理。导入新账单后，新项目会出现在这里。") : undefined} />
            </Card>
          ) : (
            <ul className="space-y-2.5" aria-label={t("Review items", "审核项目")}>
              {items.map((it, idx) => (
                <ReviewCard key={it.id} it={it} focused={idx === focus} selected={selected.includes(it.id)} status={status}
                  onFocus={() => setFocus(idx)} onSelect={(v) => setSelected((s) => (v ? [...s, it.id] : s.filter((x) => x !== it.id)))}
                  onAct={(action, body) => act.mutate({ id: it.id, action, body })} busy={act.isPending && act.variables?.id === it.id}
                  editing={editing === it.id} setEditing={(v) => setEditing(v ? it.id : null)} onOpen={(id) => setTxnId(id)} />
              ))}
            </ul>
          )}
        </section>
      </div>
      <TransactionDrawer id={txnId} onClose={() => setTxnId(null)} />
    </div>
  );
}

function BatchCategorise({ onApply, disabled }: { onApply: (cid: number) => void; disabled?: boolean }) {
  const t = useT();
  const opts = useCategoryOptions();
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen} className="w-[280px]" trigger={<Button size="sm" variant="outline" disabled={disabled}><Tags />{t("Set category", "设置分类")}</Button>}>
      <p className="mb-2 text-xs text-fg-3">{t("Apply one category to all selected items", "为所选项目统一设置分类")}</p>
      <Combobox value="" options={opts} placeholder={t("Choose category…", "选择分类…")} onChange={(v: string) => { setOpen(false); onApply(Number(v)); }} />
    </Popover>
  );
}

function ShortcutHelp() {
  const t = useT();
  const rows: [string, string, string][] = [["J / K", "Next / previous", "下一项/上一项"], ["A", "Accept suggestion", "接受建议"], ["E", "Edit and confirm", "编辑并确认"], ["R", "Reject", "拒绝"], ["L", "Later (7 days)", "稍后（7 天）"], ["X", "Select", "选择"], ["O", "Open transaction", "打开交易"], ["U", "Undo last action", "撤销上一步"]];
  return (
    <Popover align="end" className="w-[260px]" trigger={<Button variant="ghost" size="sm" aria-label={t("Keyboard shortcuts", "快捷键")}><Keyboard />{t("Shortcuts", "快捷键")}</Button>}>
      <ul className="space-y-1.5 text-[12.5px]">
        {rows.map(([k, en, zh]) => <li key={k} className="flex items-center justify-between gap-3"><span className="text-fg-2">{t(en, zh)}</span><Kbd>{k}</Kbd></li>)}
      </ul>
    </Popover>
  );
}

function suggestionText(it: any, t: (a: string, b: string) => string, typeLabel: (k?: string | null) => string, catName: (id: number) => string) {
  const s = it.suggestion || {};
  if (it.kind === "possible_duplicate") return t("Merge with the matching transaction (it is the same movement imported twice)", "与匹配交易合并（同一笔交易被导入两次）");
  if (it.kind === "possible_transfer") return t("Confirm as a transfer between your own accounts — not income or spending", "确认为本人账户间转账 — 不计收入或支出");
  if (it.kind === "possible_cc_payment") return t("Confirm as a credit card repayment — the purchases were already counted", "确认为信用卡还款 — 消费已计入");
  if (it.kind === "refund_suggestion") return t("Link as a refund of the original purchase (reduces that spending)", "关联为原消费的退款（冲减该支出）");
  if (it.kind === "unclear_purpose") return t("Tell us what this transfer was for (e.g. family support, shared meal, gift)", "说明这笔转账的用途（如家庭支持、聚餐分摊、礼物）");
  if (ACK_KINDS.has(it.kind)) return t("Confirm you have checked it", "确认已检查");
  const parts = [];
  if (s.category_id) parts.push(catName(s.category_id));
  if (s.txn_type) parts.push(typeLabel(s.txn_type));
  if (parts.length) return t(`Classify as ${parts.join(" · ")}`, `归类为 ${parts.join(" · ")}`);
  if (it.transaction?.category) return t(`Keep as ${it.transaction.category}`, `保留为 ${it.transaction.category}`);
  return t("Choose a category", "选择分类");
}

function ReviewCard({ it, focused, selected, status, onFocus, onSelect, onAct, busy, editing, setEditing, onOpen }: {
  it: any; focused: boolean; selected: boolean; status: string; onFocus: () => void; onSelect: (v: boolean) => void;
  onAct: (action: string, body?: unknown) => void; busy: boolean; editing: boolean; setEditing: (v: boolean) => void; onOpen: (id: number) => void;
}) {
  const t = useT();
  const { lang } = useApp();
  const typeLabel = useTypeLabel();
  const catOpts = useCategoryOptions();
  const catName = (id: number) => (catOpts.find((o) => o.value === String(id))?.label as string) || "";
  const [showEvidence, setShowEvidence] = useState(false);
  const p = priorityTone(it.priority);
  const tx = it.transaction;
  const canAccept = !(it.kind === "unclear_purpose" || ((it.kind === "unknown_merchant" || it.kind === "uncategorised") && !it.suggestion?.category_id && !tx?.category_id));
  const similar = it.evidence?.similar_count;
  return (
    <li id={`review-${it.id}`} onClick={onFocus}>
      <Card className={cn("overflow-hidden transition-shadow", focused && "ring-2 ring-ring/50", selected && "border-primary/50")}>
        <div className="flex items-start gap-3 px-4 pt-3">
          {status === "open" && <div className="pt-0.5" onClick={(e) => e.stopPropagation()}><Checkbox checked={selected} onChange={onSelect} label={t("Select item", "选择项目")} /></div>}
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge tone="primary">{lang === "zh" ? KIND_ZH[it.kind] || it.kind_label : it.kind_label}</Badge>
              <Tip content={t(`Priority score ${it.priority} — based on amount and how uncertain the item is`, `优先级 ${it.priority} — 依据金额和不确定程度`)}>
                <span><Badge tone={p.tone}>{lang === "zh" ? `${p.zh}优先级` : `${p.en} priority`}</Badge></span>
              </Tip>
              {similar > 1 && <Badge tone="info">{t(`${similar} similar transactions`, `${similar} 笔类似交易`)}</Badge>}
              {it.statement && <span className="min-w-0 truncate text-[11.5px] text-fg-3" title={it.statement.file_name}>· {it.statement.file_name}</span>}
            </div>
            <p className="mt-1.5 text-[13px] text-fg-2">{it.reason}</p>
            {it.evidence?.model_match && <span className="text-xs font-medium text-primary">{t("AI found a likely match · check both entries", "AI 发现可能匹配的转账，请核对两边记录")}</span>}
          </div>
          {it.status !== "open" && it.resolved_at && <span className="text-[11px] text-fg-3">{fmtDateTime(it.resolved_at, lang)}</span>}
        </div>

        {tx && (
          <button onClick={() => onOpen(tx.id)} className="mx-4 mt-2.5 flex w-[calc(100%-2rem)] items-center gap-3 rounded-md border border-border bg-surface-2 px-3 py-2 text-left hover:border-border-strong">
            <span className="w-[74px] shrink-0 text-xs text-fg-3">{fmtDate(tx.date, lang)}</span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13.5px] font-medium">{tx.merchant || tx.description}</span>
              <span className="block truncate text-[11.5px] text-fg-3">{tx.description}</span>
            </span>
            <span className="hidden min-w-0 max-w-[180px] shrink text-right sm:block">
              <span className="block truncate text-xs text-fg-2">{tx.account}</span>
              <span className="block truncate text-[11px]"><CategoryBadge name={tx.category} color={tx.category_color} /></span>
            </span>
            <Money minor={tx.amount_minor} currency={tx.currency} tone="auto" className="w-[100px] shrink-0 text-right text-[14px] font-semibold" />
          </button>
        )}
        {it.related && (
          <div className="mx-4 mt-1.5 flex items-center gap-3 rounded-md border border-dashed border-border-strong px-3 py-2 text-[13px]">
            <ArrowRightLeft className="size-3.5 shrink-0 text-fg-3" />
            <span className="w-[74px] shrink-0 text-xs text-fg-3">{fmtDate(it.related.date, lang)}</span>
            <button className="min-w-0 flex-1 truncate text-left hover:underline" onClick={() => onOpen(it.related.id)}>{it.related.merchant || it.related.description}<span className="text-fg-3"> · {it.related.account}</span></button>
            <Money minor={it.related.amount_minor} currency={it.related.currency} tone="auto" className="w-[100px] shrink-0 text-right font-medium" />
          </div>
        )}
        {(it.candidates || []).length > 0 && !it.related && (
          <div className="mx-4 mt-1.5 space-y-1">
            {it.candidates.slice(0, 3).map((c: any) => (
              <div key={c.id} className="flex items-center gap-3 rounded-md border border-dashed border-border-strong px-3 py-1.5 text-[12.5px]">
                <span className="w-[74px] shrink-0 text-xs text-fg-3">{fmtDate(c.date, lang)}</span>
                <button className="min-w-0 flex-1 truncate text-left hover:underline" onClick={() => onOpen(c.id)}>{c.merchant || c.description}<span className="text-fg-3"> · {c.account}</span></button>
                <Money minor={c.amount_minor} currency={c.currency} tone="auto" className="w-[100px] shrink-0 text-right" />
              </div>
            ))}
          </div>
        )}

        <div className="mt-2.5 flex flex-wrap items-center gap-2 border-t border-border px-4 py-2.5">
          <span className="mr-auto flex min-w-0 items-center gap-1.5 text-[12.5px] text-fg-2">
            <Sparkles className="size-3.5 shrink-0 text-primary" />
            <span className="min-w-0">{status === "open" ? suggestionText(it, t, typeLabel, catName) : resolutionText(it, t)}</span>
          </span>
          {Object.keys(it.evidence || {}).length > 0 && (
            <Button variant="ghost" size="xs" onClick={() => setShowEvidence((v) => !v)} aria-expanded={showEvidence}>
              {showEvidence ? <ChevronDown /> : <ChevronRight />}{t("Evidence", "依据")}
            </Button>
          )}
          {status === "open" ? (
            <>
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => onAct("snooze", { days: 7 })} title={t("Later (L)", "稍后 (L)")}><AlarmClock />{t("Later", "稍后")}</Button>
              {!ACK_KINDS.has(it.kind) && <Button variant="ghost" size="sm" disabled={busy} onClick={() => onAct("reject")} title={t("Reject (R)", "拒绝 (R)")}><X />{it.kind === "possible_duplicate" ? t("Keep both", "保留两笔") : LINK_KINDS.has(it.kind) ? t("Not linked", "无关联") : t("Reject", "拒绝")}</Button>}
              {EDITABLE_KINDS.has(it.kind) && <Button variant="outline" size="sm" disabled={busy} onClick={() => setEditing(!editing)} title={t("Edit (E)", "编辑 (E)")}><PencilLine />{t("Edit", "编辑")}</Button>}
              {canAccept && <Button variant="primary" size="sm" loading={busy} onClick={() => onAct("accept")} title={t("Accept (A)", "接受 (A)")}><Check />{ACK_KINDS.has(it.kind) ? t("Looks right", "确认无误") : LINK_KINDS.has(it.kind) || it.kind === "possible_duplicate" ? t("Confirm", "确认") : t("Accept", "接受")}</Button>}
            </>
          ) : it.can_undo ? (
            <Button variant="outline" size="sm" disabled={busy} onClick={() => onAct("undo")}><RotateCcw />{t("Undo", "撤销")}</Button>
          ) : null}
        </div>
        {showEvidence && <Evidence ev={it.evidence} />}
        {editing && status === "open" && <EditPanel it={it} onSave={(changes, scope) => onAct("edit", { changes, scope })} onCancel={() => setEditing(false)} busy={busy} />}
      </Card>
    </li>
  );
}

function resolutionText(it: any, t: (a: string, b: string) => string) {
  const a = it.resolution?.action;
  const map: Record<string, [string, string]> = {
    matched_transfer: ["Matched automatically to the other side of the transfer", "已自动匹配转账另一方"],
    user_correction: ["Resolved by your edit to the transaction", "已通过修改交易解决"], kept_both: ["Kept both transactions", "已保留两笔交易"],
    confirm_duplicate: ["Duplicate confirmed", "已确认重复"], set_purpose: ["Purpose set", "已设置用途"],
    accepted: ["Suggestion accepted", "已接受建议"], edited: ["Edited and confirmed", "已编辑并确认"], rejected: ["Suggestion rejected", "已拒绝建议"],
    link_confirmed: ["Link confirmed", "已确认关联"], merged: ["Duplicate merged", "重复项已合并"], acknowledged: ["Checked", "已检查"],
    accepted_via: ["Accepted with a similar item", "随类似项目一并接受"], edited_via: ["Updated with a similar item", "随类似项目一并更新"],
  };
  if (it.status === "snoozed") return t("Snoozed", "已推迟");
  if (it.status === "dismissed") return a === "kept_both" ? t("Kept both transactions", "已保留两笔交易") : t("Suggestion rejected", "已拒绝建议");
  return a && map[a] ? t(map[a][0], map[a][1]) : t("Handled", "已处理");
}

function Evidence({ ev }: { ev: Record<string, any> }) {
  const t = useT();
  const entries = Object.entries(ev).filter(([k]) => !k.startsWith("_"));
  const label = (k: string) => k.replaceAll("_", " ");
  return (
    <div className="border-t border-border bg-surface-2 px-4 py-2.5">
      <p className="mb-1 text-[11px] font-semibold text-fg-3">{t("Supporting evidence", "支持依据")}</p>
      <dl className="grid gap-x-6 gap-y-1 text-[12.5px] sm:grid-cols-2">
        {entries.map(([k, v]) => (
          <div key={k} className="flex min-w-0 gap-2">
            <dt className="shrink-0 capitalize text-fg-3">{label(k)}</dt>
            <dd className="min-w-0 break-words text-fg-2 num">{typeof v === "object" ? JSON.stringify(v) : String(v)}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function EditPanel({ it, onSave, onCancel, busy }: { it: any; onSave: (changes: Record<string, unknown>, scope: string) => void; onCancel: () => void; busy: boolean }) {
  const t = useT();
  const catOpts = useCategoryOptions();
  const typeOpts = useTxnTypeOptions();
  const purposeOpts = usePurposeOptions();
  const tx = it.transaction || {};
  const [cat, setCat] = useState(String(it.suggestion?.category_id || tx.category_id || ""));
  const [type, setType] = useState(it.suggestion?.txn_type || tx.txn_type || "");
  const [purpose, setPurpose] = useState(tx.purpose && tx.purpose !== "unknown" ? tx.purpose : "");
  const [merchant, setMerchant] = useState(tx.merchant || "");
  const [scope, setScope] = useState(it.kind === "unknown_merchant" ? "future" : "single");
  const showPurpose = it.kind === "unclear_purpose" || (type || "").startsWith("transfer");
  const changes = useMemo(() => {
    const c: Record<string, unknown> = {};
    if (cat && cat !== String(tx.category_id || "")) c.category_id = Number(cat);
    if (type && type !== tx.txn_type) c.txn_type = type;
    if (purpose && purpose !== tx.purpose) c.purpose = purpose;
    if (merchant && merchant !== (tx.merchant || "")) c.merchant_name = merchant;
    if (!Object.keys(c).length && cat) c.category_id = Number(cat);
    return c;
  }, [cat, type, purpose, merchant, tx]);
  return (
    <div className="border-t border-border bg-primary-soft/25 px-4 py-3" onClick={(e) => e.stopPropagation()}>
      <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
        <label className="text-[11.5px] font-medium text-fg-3">{t("Category", "分类")}<div className="mt-1"><Combobox size="sm" value={cat} onChange={setCat} options={catOpts} placeholder={t("Choose…", "选择…")} /></div></label>
        <label className="text-[11.5px] font-medium text-fg-3">{t("Type", "类型")}<div className="mt-1"><Select size="sm" value={type} onChange={setType} options={typeOpts} /></div></label>
        {showPurpose && <label className="text-[11.5px] font-medium text-fg-3">{t("Purpose", "用途")}<div className="mt-1"><Select size="sm" value={purpose} onChange={setPurpose} options={purposeOpts} placeholder={t("Choose…", "选择…")} /></div></label>}
        <label className="text-[11.5px] font-medium text-fg-3">{t("Merchant name", "商户名称")}
          <input value={merchant} onChange={(e) => setMerchant(e.target.value)} maxLength={160} className="mt-1 h-8 w-full rounded-md border border-border-strong bg-surface px-2 text-[13px] text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40" />
        </label>
      </div>
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <Segmented size="xs" value={scope} onChange={setScope} options={[
          { value: "single", label: t("This transaction", "仅此一笔") }, { value: "future", label: t("+ future from merchant", "及该商户今后交易") },
          { value: "historical", label: t("All from merchant", "该商户全部交易") },
        ]} />
        <div className="flex gap-2">
          <Button variant="ghost" size="sm" onClick={onCancel}>{t("Cancel", "取消")}</Button>
          <Button variant="primary" size="sm" loading={busy} disabled={!Object.keys(changes).length} onClick={() => onSave(changes, scope)}><Check />{t("Save & confirm", "保存并确认")}</Button>
        </div>
      </div>
    </div>
  );
}
