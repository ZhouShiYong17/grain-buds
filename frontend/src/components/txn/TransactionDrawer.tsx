/* Transaction detail + correction drawer. Used from every page that lists transactions. */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FileSearch, History, Link2, Plus, Save, Scissors, Trash2, Unlink, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { CategoryBadge, ReviewBadge } from "./badges";
import { EmptyState, ErrorState, LoadingBlock, Money, StatRow } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Checkbox, Combobox, Segmented, Select, Tabs, TabPanel } from "@/components/ui/controls";
import { Badge, Field, Input, Textarea } from "@/components/ui/core";
import { Dialog, Sheet, useConfirm } from "@/components/ui/overlays";
import { api } from "@/lib/api";
import { fmtDate, fmtDateTime, fmtMoney, toMajor } from "@/lib/format";
import { useCategoryOptions, usePurposeOptions, useTags, useTxnTypeOptions, useTypeLabel } from "@/lib/queries";
import { useApp, useT } from "@/lib/store";
import { cn } from "@/lib/utils";

type Scope = "single" | "future" | "historical" | "rule";

export function TransactionDrawer({ id, onClose }: { id: number | null; onClose: () => void }) {
  const t = useT();
  return (
    <Sheet open={id !== null} onOpenChange={(o) => !o && onClose()} width={600} title={t("Transaction", "交易详情")}>
      {id !== null && <DrawerBody id={id} onClose={onClose} />}
    </Sheet>
  );
}

function DrawerBody({ id, onClose }: { id: number; onClose: () => void }) {
  const t = useT();
  const { lang } = useApp();
  const q = useQuery({ queryKey: ["txn", id], queryFn: () => api.get(`/api/transactions/${id}`) });
  const [tab, setTab] = useState("details");
  if (q.isLoading) return <LoadingBlock h={400} />;
  if (q.error) return <ErrorState error={q.error} onRetry={() => q.refetch()} />;
  const d = q.data;
  const r = d.row;
  return (
    <div>
      <div className="mb-4 rounded-lg border border-border bg-surface-2 p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="truncate text-[15px] font-semibold text-fg">{r.merchant || r.description}</p>
            <p className="mt-0.5 break-words text-xs text-fg-3">{r.description}</p>
          </div>
          <div className="text-right">
            <Money minor={r.amount_minor} currency={r.currency} tone="auto" className="text-lg font-semibold" />
            {r.original_currency && r.original_currency !== r.currency && (
              <p className="text-xs text-fg-3 num">{fmtMoney(r.original_amount_minor, { currency: r.original_currency })}{r.fx_rate ? ` @ ${r.fx_rate}` : ""}</p>
            )}
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-1.5 text-xs text-fg-3">
          <span>{fmtDate(r.date, lang)}</span>
          {r.posting_date && r.posting_date !== r.date && <span>· {t("posted", "入账")} {fmtDate(r.posting_date, lang, false)}</span>}
          <span>· {r.account}{r.account_number ? ` ${r.account_number}` : ""}</span>
          <ReviewBadge status={r.review_status} />
          {r.user_locked && <Badge tone="primary">{t("Confirmed by you", "已由您确认")}</Badge>}
          {r.is_excluded && <Badge tone="neutral">{t("Excluded", "已排除")}</Badge>}
          {r.has_split && <Badge tone="info">{t("Split", "已拆分")}</Badge>}
          {r.deleted && <Badge tone="danger">{t("Deleted", "已删除")}</Badge>}
        </div>
        {r.explanation && <p className="mt-2 text-xs text-fg-2"><span className="text-fg-3">{t("Why: ", "依据：")}</span>{r.explanation}{r.confidence != null && <span className="text-fg-3"> · {Math.round(r.confidence * 100)}%</span>}</p>}
      </div>
      <Tabs value={tab} onChange={setTab} tabs={[
        { value: "details", label: t("Details", "详情") },
        { value: "split", label: t("Split", "拆分"), count: d.allocations.length },
        { value: "links", label: t("Links", "关联"), count: d.relationships.filter((x: any) => x.status !== "rejected").length },
        { value: "source", label: t("Source", "来源"), count: d.sources.length },
        { value: "history", label: t("History", "历史") },
      ]}>
        <TabPanel value="details" className="pt-4"><DetailsForm d={d} onSaved={() => q.refetch()} onClose={onClose} /></TabPanel>
        <TabPanel value="split" className="pt-4"><SplitEditor d={d} onSaved={() => q.refetch()} /></TabPanel>
        <TabPanel value="links" className="pt-4"><LinksTab d={d} onChanged={() => q.refetch()} /></TabPanel>
        <TabPanel value="source" className="pt-4"><SourceTab d={d} /></TabPanel>
        <TabPanel value="history" className="pt-4"><HistoryTab d={d} /></TabPanel>
      </Tabs>
    </div>
  );
}

function useInvalidateTxn() {
  const qc = useQueryClient();
  return () => {
    for (const k of ["transactions", "dashboard", "spending", "review", "review-count", "budgets", "txn", "analytics", "income", "cashflow", "recurring", "networth", "insights"])
      qc.invalidateQueries({ queryKey: [k] });
  };
}

function DetailsForm({ d, onSaved, onClose }: { d: any; onSaved: () => void; onClose: () => void }) {
  const t = useT();
  const r = d.row;
  const catOpts = useCategoryOptions();
  const typeOpts = useTxnTypeOptions();
  const purposeOpts = usePurposeOptions();
  const tags = useTags();
  const confirm = useConfirm();
  const invalidate = useInvalidateTxn();
  const initial = useMemo(() => ({
    category_id: r.category_id ? String(r.category_id) : "", txn_type: r.txn_type, purpose: r.purpose || "",
    merchant_name: r.merchant || "", notes: r.notes || "", is_excluded: r.is_excluded, is_exceptional: r.is_exceptional,
    is_reimbursable: r.is_reimbursable, tag_ids: (d.tags as number[]).map(String),
  }), [d, r]);
  const [f, setF] = useState(initial);
  useEffect(() => setF(initial), [initial]);
  const [scope, setScope] = useState<Scope>("single");
  const [preview, setPreview] = useState<any>(null);
  const changes = useMemo(() => {
    const c: Record<string, unknown> = {};
    if (f.category_id !== initial.category_id) c.category_id = f.category_id ? Number(f.category_id) : null;
    if (f.txn_type !== initial.txn_type) c.txn_type = f.txn_type;
    if (f.purpose !== initial.purpose) c.purpose = f.purpose || null;
    if (f.merchant_name !== initial.merchant_name) c.merchant_name = f.merchant_name;
    if (f.notes !== initial.notes) c.notes = f.notes;
    for (const k of ["is_excluded", "is_exceptional", "is_reimbursable"] as const) if (f[k] !== initial[k]) c[k] = f[k];
    if ([...f.tag_ids].sort().join() !== [...initial.tag_ids].sort().join()) c.tag_ids = f.tag_ids.map(Number);
    return c;
  }, [f, initial]);
  const dirty = Object.keys(changes).length > 0;
  const classifying = "category_id" in changes || "txn_type" in changes || "merchant_name" in changes || "purpose" in changes;

  const save = useMutation({
    mutationFn: () => api.patch(`/api/transactions/${r.id}`, { changes, scope: classifying ? scope : "single" }),
    onSuccess: (res: any) => {
      toast.success(res.affected > 1 ? t(`Updated ${res.affected} transactions`, `已更新 ${res.affected} 笔交易`) : t("Transaction updated", "交易已更新"));
      setPreview(null);
      invalidate();
      onSaved();
    },
    onError: (e: any) => toast.error(e.message),
  });
  const doSave = async () => {
    if (classifying && scope !== "single") {
      const p = await api.post(`/api/transactions/${r.id}/preview`, { changes, scope });
      setPreview(p);
      return;
    }
    save.mutate();
  };
  const del = async () => {
    if (!(await confirm({ title: t("Delete this transaction?", "删除此交易？"), body: t("It will be excluded from all totals. You can restore it later from Transactions → Deleted.", "该交易将从所有统计中排除，之后可在 交易 → 已删除 中恢复。"), danger: true, confirmLabel: t("Delete", "删除") }))) return;
    await api.post("/api/transactions/bulk", { ids: [r.id], action: "delete" });
    toast.success(t("Deleted", "已删除"));
    invalidate();
    onClose();
  };
  const restore = async () => {
    await api.post("/api/transactions/bulk", { ids: [r.id], action: "restore" });
    invalidate();
    onSaved();
  };
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((p) => ({ ...p, [k]: v }));

  return (
    <div className="space-y-3.5">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={t("Category", "分类")}>
          <Combobox value={f.category_id} onChange={(v: string) => set("category_id", v)} options={catOpts} placeholder={t("Uncategorised", "未分类")} searchPlaceholder={t("Search categories…", "搜索分类…")} />
        </Field>
        <Field label={t("Transaction type", "交易类型")}>
          <Select value={f.txn_type} onChange={(v) => set("txn_type", v)} options={typeOpts} />
        </Field>
        <Field label={t("Merchant / payee", "商户/收款人")}>
          <Input value={f.merchant_name} onChange={(e) => set("merchant_name", e.target.value)} maxLength={160} />
        </Field>
        <Field label={t("Purpose", "用途")} hint={t("Clarifies transfers such as PayNow", "用于说明 PayNow 等转账")}>
          <Select value={f.purpose} onChange={(v) => set("purpose", v)} options={purposeOpts} allowEmpty emptyLabel={t("Not specified", "未指定")} />
        </Field>
      </div>
      <Field label={t("Tags", "标签")}>
        <Combobox multiple value={f.tag_ids} onChange={(v: string[]) => set("tag_ids", v)} options={(tags.data || []).map((x) => ({ value: String(x.id), label: x.name, color: x.color }))} placeholder={t("No tags", "无标签")} />
      </Field>
      <Field label={t("Notes", "备注")}>
        <Textarea rows={2} value={f.notes} onChange={(e) => set("notes", e.target.value)} maxLength={2000} />
      </Field>
      <div className="flex flex-wrap gap-x-5 gap-y-2 rounded-md border border-border p-3">
        {([["is_excluded", t("Exclude from analytics", "从分析中排除")], ["is_exceptional", t("One-off / exceptional", "一次性/特殊")], ["is_reimbursable", t("Reimbursable", "可报销")]] as const).map(([k, label]) => (
          <label key={k} className="flex items-center gap-2 text-[13px] text-fg-2">
            <Checkbox checked={f[k]} onChange={(v) => set(k, v)} label={label} />{label}
          </label>
        ))}
      </div>
      {classifying && (
        <div className="rounded-md border border-primary/25 bg-primary-soft/40 p3 p-3">
          <p className="mb-2 text-[12.5px] font-medium text-fg-2">{t("Apply this correction to", "将此更正应用于")}</p>
          <Segmented value={scope} onChange={(v) => setScope(v as Scope)} options={[
            { value: "single", label: t("This only", "仅此一笔") },
            { value: "future", label: t("+ Future", "及以后") },
            { value: "historical", label: t("All similar", "所有类似") },
            { value: "rule", label: t("Create rule", "创建规则") },
          ]} />
          <p className="mt-2 text-xs text-fg-3">
            {scope === "single" && t("Only this transaction changes.", "只修改这笔交易。")}
            {scope === "future" && t("Future imports from this merchant will be classified the same way.", "以后导入的同一商户交易将按此分类。")}
            {scope === "historical" && t("Past and future transactions from this merchant (not ones you confirmed) will be updated.", "该商户过去和未来的交易（您已确认的除外）都会更新。")}
            {scope === "rule" && t("A reusable rule is created from this merchant and applied to past and future transactions.", "根据该商户创建规则，并应用于过去和未来的交易。")}
          </p>
        </div>
      )}
      <div className="flex items-center justify-between gap-2 pt-1">
        {r.deleted
          ? <Button variant="outline" size="sm" onClick={restore}>{t("Restore", "恢复")}</Button>
          : <Button variant="danger-outline" size="sm" onClick={del}><Trash2 />{t("Delete", "删除")}</Button>}
        <div className="flex gap-2">
          <Button variant="ghost" size="sm" disabled={!dirty} onClick={() => setF(initial)}>{t("Reset", "重置")}</Button>
          <Button variant="primary" size="sm" disabled={!dirty} loading={save.isPending} onClick={doSave}><Save />{t("Save", "保存")}</Button>
        </div>
      </div>
      <Dialog open={!!preview} onOpenChange={(o) => !o && setPreview(null)} title={t("Confirm bulk correction", "确认批量更正")}
        description={preview && t(`${preview.count} transactions will be updated (${fmtMoney(preview.total_minor)} in total).`, `将更新 ${preview.count} 笔交易（合计 ${fmtMoney(preview.total_minor)}）。`)}
        footer={<><Button variant="outline" onClick={() => setPreview(null)}>{t("Cancel", "取消")}</Button><Button variant="primary" loading={save.isPending} onClick={() => save.mutate()}>{t("Apply", "应用")}</Button></>}>
        <div className="max-h-[300px] overflow-y-auto">
          <table className="data-table w-full text-[13px]">
            <tbody>
              {(preview?.sample || []).map((x: any) => (
                <tr key={x.id}><td className="whitespace-nowrap text-fg-3">{x.date}</td><td className="max-w-[300px] truncate">{x.description}</td><td className="text-right"><Money minor={x.amount_minor} currency={x.currency} /></td></tr>
              ))}
            </tbody>
          </table>
          {preview?.count > 25 && <p className="mt-2 text-xs text-fg-3">{t(`…and ${preview.count - 25} more`, `……以及另外 ${preview.count - 25} 笔`)}</p>}
        </div>
      </Dialog>
    </div>
  );
}

interface Alloc { category_id: string; amount: string; label: string; is_reimbursable: boolean }

function SplitEditor({ d, onSaved }: { d: any; onSaved: () => void }) {
  const t = useT();
  const r = d.row;
  const catOpts = useCategoryOptions();
  const invalidate = useInvalidateTxn();
  const total = Math.abs(toMajor(r.amount_minor, r.currency));
  const init: Alloc[] = d.allocations.length
    ? d.allocations.map((a: any) => ({ category_id: a.category_id ? String(a.category_id) : "", amount: String(Math.abs(toMajor(a.amount_minor, r.currency))), label: a.label || "", is_reimbursable: a.is_reimbursable }))
    : [{ category_id: r.category_id ? String(r.category_id) : "", amount: String(total), label: "", is_reimbursable: false }, { category_id: "", amount: "0", label: "", is_reimbursable: false }];
  const [rows, setRows] = useState<Alloc[]>(init);
  const sum = rows.reduce((a, x) => a + (parseFloat(x.amount) || 0), 0);
  const diff = Math.round((total - sum) * 100) / 100;
  const save = useMutation({
    mutationFn: () => api.put(`/api/transactions/${r.id}/split`, {
      allocations: rows.filter((x) => parseFloat(x.amount) > 0).map((x) => ({ category_id: x.category_id ? Number(x.category_id) : null, amount: x.amount, label: x.label || null, is_reimbursable: x.is_reimbursable })),
    }),
    onSuccess: () => { toast.success(t("Split saved", "拆分已保存")); invalidate(); onSaved(); },
    onError: (e: any) => toast.error(e.message),
  });
  const clear = useMutation({
    mutationFn: () => api.put(`/api/transactions/${r.id}/split`, { allocations: [] }),
    onSuccess: () => { toast.success(t("Split removed", "已取消拆分")); invalidate(); onSaved(); },
  });
  return (
    <div className="space-y-3">
      <p className="text-[13px] text-fg-3">{t("Split one payment across categories (e.g. a supermarket bill with groceries and household items). Parts must add up to the total.", "将一笔付款拆分到多个分类（例如超市账单含食品和日用品）。各部分之和须等于总额。")}</p>
      {rows.map((a, i) => (
        <div key={i} className="grid grid-cols-[1fr_110px_auto] items-center gap-2">
          <Combobox size="sm" value={a.category_id} options={catOpts} placeholder={t("Category", "分类")} onChange={(v: string) => setRows(rows.map((x, j) => (j === i ? { ...x, category_id: v } : x)))} />
          <Input className="h-8 text-right num" inputMode="decimal" value={a.amount} aria-label={t("Amount", "金额")} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, amount: e.target.value } : x)))} />
          <Button variant="ghost" size="icon-sm" aria-label={t("Remove part", "删除")} onClick={() => setRows(rows.filter((_, j) => j !== i))} disabled={rows.length <= 1}><X /></Button>
        </div>
      ))}
      <div className="flex items-center justify-between">
        <Button variant="ghost" size="sm" onClick={() => setRows([...rows, { category_id: "", amount: diff > 0 ? String(diff) : "0", label: "", is_reimbursable: false }])}><Plus />{t("Add part", "添加")}</Button>
        <span className={cn("text-[13px] num", Math.abs(diff) < 0.005 ? "text-positive" : "text-warning")}>
          {Math.abs(diff) < 0.005 ? t("Balanced", "已平衡") : t(`Remaining ${diff.toFixed(2)}`, `剩余 ${diff.toFixed(2)}`)}
        </span>
      </div>
      <div className="flex justify-end gap-2">
        {d.allocations.length > 0 && <Button variant="ghost" size="sm" loading={clear.isPending} onClick={() => clear.mutate()}>{t("Remove split", "取消拆分")}</Button>}
        <Button variant="primary" size="sm" disabled={Math.abs(diff) >= 0.005} loading={save.isPending} onClick={() => save.mutate()}><Scissors />{t("Save split", "保存拆分")}</Button>
      </div>
    </div>
  );
}

const REL_LABEL: Record<string, [string, string]> = {
  transfer: ["Transfer", "转账"], cc_payment: ["Card repayment", "信用卡还款"], refund: ["Refund", "退款"], reimbursement: ["Reimbursement", "报销"],
  duplicate: ["Duplicate", "重复"], cash_mirror: ["Cash wallet", "现金钱包"], investment: ["Investment", "投资"],
};

function LinksTab({ d, onChanged }: { d: any; onChanged: () => void }) {
  const t = useT();
  const { lang } = useApp();
  const r = d.row;
  const invalidate = useInvalidateTxn();
  const [picking, setPicking] = useState(false);
  const [kind, setKind] = useState(r.amount_minor > 0 ? "refund" : "transfer");
  const cands = useQuery({ queryKey: ["link-cands", r.id], queryFn: () => api.get<any[]>(`/api/transactions/${r.id}/link-candidates`), enabled: picking });
  const unlink = async (id: number) => {
    await api.del(`/api/relationships/${id}`);
    toast.success(t("Link removed", "已取消关联"));
    invalidate();
    onChanged();
  };
  const link = async (other: any) => {
    try {
      const refundish = kind === "refund" || kind === "reimbursement";
      const [from_id, to_id] = refundish ? (r.amount_minor > 0 ? [other.id, r.id] : [r.id, other.id]) : r.amount_minor < 0 ? [r.id, other.id] : [other.id, r.id];
      await api.post("/api/relationships", { kind, from_id, to_id });
      toast.success(t("Linked", "已关联"));
      setPicking(false);
      invalidate();
      onChanged();
    } catch (e: any) {
      toast.error(e.message);
    }
  };
  const rels = d.relationships.filter((x: any) => x.status !== "rejected");
  return (
    <div className="space-y-3">
      {rels.length === 0 && !picking && <EmptyState compact icon={<Link2 />} title={t("No linked transactions", "无关联交易")} body={t("Link transfers between your accounts, card repayments, refunds or reimbursements so they are not double counted.", "关联账户间转账、信用卡还款、退款或报销，避免重复计算。")} />}
      {rels.map((x: any) => (
        <div key={x.id} className="flex items-center gap-3 rounded-md border border-border p-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <Badge tone={x.status === "confirmed" ? "primary" : "warning"}>{(REL_LABEL[x.kind] || [x.kind, x.kind])[lang === "zh" ? 1 : 0]}</Badge>
              {x.status !== "confirmed" && <span className="text-xs text-warning">{t("suggested", "建议")}</span>}
            </div>
            {x.other && <p className="mt-1 truncate text-[13px]">{x.other.description}</p>}
            {x.other && <p className="text-xs text-fg-3">{fmtDate(x.other.date, lang)} · {x.other.account}</p>}
          </div>
          {x.other && <Money minor={x.other.amount_minor} currency={x.other.currency} tone="auto" />}
          {x.kind !== "cash_mirror" && <Button variant="ghost" size="icon-sm" aria-label={t("Unlink", "取消关联")} onClick={() => unlink(x.id)}><Unlink /></Button>}
        </div>
      ))}
      {!picking ? (
        <Button variant="outline" size="sm" onClick={() => setPicking(true)}><Link2 />{t("Link a transaction", "关联交易")}</Button>
      ) : (
        <div className="rounded-md border border-border p-3">
          <div className="mb-2 flex items-center justify-between gap-2">
            <Select size="sm" className="w-48" value={kind} onChange={setKind} options={Object.entries(REL_LABEL).filter(([k]) => ["transfer", "cc_payment", "refund", "reimbursement"].includes(k)).map(([k, v]) => ({ value: k, label: v[lang === "zh" ? 1 : 0] }))} />
            <Button variant="ghost" size="sm" onClick={() => setPicking(false)}>{t("Cancel", "取消")}</Button>
          </div>
          {cands.isLoading ? <LoadingBlock h={120} /> : (cands.data || []).length === 0 ? <p className="py-3 text-center text-xs text-fg-3">{t("No candidates nearby", "附近无候选交易")}</p> : (
            <div className="max-h-[280px] overflow-y-auto">
              {cands.data!.map((c: any) => (
                <button key={c.id} onClick={() => link(c)} className="flex w-full items-center gap-3 rounded px-2 py-1.5 text-left text-[13px] hover:bg-surface-3">
                  <span className="w-20 shrink-0 text-xs text-fg-3">{fmtDate(c.date, lang, false)}</span>
                  <span className="min-w-0 flex-1 truncate">{c.merchant || c.description}<span className="ml-1 text-xs text-fg-3">· {c.account}</span></span>
                  <Money minor={c.amount_minor} currency={c.currency} tone="auto" />
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function SourceTab({ d }: { d: any }) {
  const t = useT();
  const { lang } = useApp();
  const [page, setPage] = useState<{ st: number; p: number } | null>(null);
  if (!d.sources.length) return <EmptyState compact icon={<FileSearch />} title={t("Entered manually", "手动录入")} body={t("This transaction did not come from an imported statement.", "该交易并非来自导入的账单。")} />;
  return (
    <div className="space-y-3">
      {d.sources.map((s: any) => (
        <div key={s.record_id} className="rounded-md border border-border p-3 text-[13px]">
          <div className="flex items-center justify-between gap-2">
            <span className="min-w-0 truncate font-medium">{s.file_name}</span>
            <Badge tone={s.validation_status === "valid" ? "success" : "warning"}>{s.method.toUpperCase()}</Badge>
          </div>
          <div className="mt-2 grid grid-cols-2 gap-x-4 text-xs">
            <StatRow label={t("Page / row", "页/行")} value={`${s.page ?? "—"} / ${s.row + 1}`} />
            <StatRow label={t("Raw date", "原始日期")} value={s.raw_date || "—"} />
            <StatRow label={t("Raw amount", "原始金额")} value={<span className="num">{s.raw_amount || "—"}</span>} />
            <StatRow label={t("Confidence", "置信度")} value={`${Math.round((s.confidence || 0) * 100)}%`} />
            <StatRow label={t("Matched by", "匹配方式")} value={s.match_method || "new"} />
            <StatRow label={t("Statement", "账单期间")} value={s.statement_period[0] ? `${fmtDate(s.statement_period[0], lang, false)} – ${fmtDate(s.statement_period[1], lang, false)}` : "—"} />
          </div>
          {s.raw_text && <pre className="mt-2 whitespace-pre-wrap break-words rounded bg-surface-2 p-2 font-mono text-[11.5px] text-fg-2">{s.raw_text}</pre>}
          {s.validation_notes?.length > 0 && <p className="mt-1 text-xs text-warning">{s.validation_notes.join("; ")}</p>}
          {s.page && <Button variant="link" size="sm" className="mt-1" onClick={() => setPage({ st: s.statement_id, p: s.page })}>{t("View statement page", "查看账单页面")}</Button>}
        </div>
      ))}
      <Dialog open={!!page} onOpenChange={(o) => !o && setPage(null)} size="xl" title={t("Statement page", "账单页面")} description={t("Rendered locally from the encrypted original.", "由加密原件在本地渲染。")}>
        {page && <img alt="Statement page" className="mx-auto max-w-full rounded border border-border bg-white" src={`/api/statements/${page.st}/pages/${page.p}.png`} />}
      </Dialog>
    </div>
  );
}

function HistoryTab({ d }: { d: any }) {
  const t = useT();
  const { lang } = useApp();
  const typeLabel = useTypeLabel();
  const events = [
    ...d.classification_history.map((h: any) => ({ at: h.at, who: h.actor, what: `${h.method}: ${typeLabel(h.new?.txn_type) || ""} ${h.new?.category_key || ""}` })),
    ...d.corrections.map((c: any) => ({ at: c.at, who: "you", what: `${c.field}: ${JSON.stringify(c.old)} → ${JSON.stringify(c.new)} (${c.scope})` })),
    ...d.audit.map((a: any) => ({ at: a.at, who: a.actor, what: a.action })),
  ].sort((a, b) => (a.at < b.at ? 1 : -1));
  if (!events.length) return <EmptyState compact icon={<History />} title={t("No history yet", "暂无历史")} />;
  return (
    <ol className="space-y-2">
      {events.map((e, i) => (
        <li key={i} className="flex gap-3 text-[13px]">
          <span className="w-36 shrink-0 text-xs text-fg-3">{fmtDateTime(e.at, lang)}</span>
          <span className="min-w-0 flex-1 break-words"><span className="text-fg-3">{e.who} · </span>{e.what}</span>
        </li>
      ))}
    </ol>
  );
}

export { CategoryBadge };
