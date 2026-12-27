import { MobileFilters } from "@/app/Shell";
/* Transactions: searchable, filterable ledger with saved views, column choice, bulk actions, export and drill-down. */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowDown, ArrowUp, ArrowUpDown, Bookmark, BookmarkPlus, CheckCheck, Columns3, Download, EyeOff, Filter, Plus, RotateCcw,
  SearchX, Tag, Tags, Trash2, X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useSearchParams } from "react-router";
import { toast } from "sonner";
import { EmptyState, ErrorState, LoadingBlock, Money, PageHeader } from "@/components/common";
import { TransactionDrawer } from "@/components/txn/TransactionDrawer";
import { CategoryBadge, ReviewBadge } from "@/components/txn/badges";
import { Button } from "@/components/ui/button";
import { Checkbox, Combobox, SearchInput, Select } from "@/components/ui/controls";
import { Badge, Card, Field, Input, Kbd } from "@/components/ui/core";
import { Dialog, Menu, Popover, useConfirm } from "@/components/ui/overlays";
import { api, download, qs } from "@/lib/api";
import { decimals, fmtDate, fmtMoney, isoDate } from "@/lib/format";
import { useAccountOptions, useAccounts, useCategoryOptions, useInvalidateAll, useTags, useTxnTypeOptions } from "@/lib/queries";
import { useApp, useT } from "@/lib/store";
import { cn, readPref, writePref } from "@/lib/utils";

type Col = "date" | "description" | "account" | "category" | "type" | "amount" | "status" | "source" | "tags";
const ALL_COLS: { id: Col; en: string; zh: string; fixed?: boolean }[] = [
  { id: "date", en: "Date", zh: "日期", fixed: true }, { id: "description", en: "Description", zh: "描述", fixed: true },
  { id: "account", en: "Account", zh: "账户" }, { id: "category", en: "Category", zh: "分类" }, { id: "type", en: "Type", zh: "类型" },
  { id: "amount", en: "Amount", zh: "金额", fixed: true }, { id: "status", en: "Status", zh: "状态" }, { id: "source", en: "Source", zh: "来源" },
  { id: "tags", en: "Tags", zh: "标签" },
];
const DEFAULT_COLS: Col[] = ["date", "description", "account", "category", "type", "amount", "status", "tags"];
const FILTER_KEYS = ["q", "category_ids", "txn_types", "account_ids", "direction", "review", "flag", "min_amount", "max_amount", "tag_id", "source",
  "statement_id", "merchant_id", "uncategorised", "include_deleted", "ids", "start", "end"] as const;
const METHOD: Record<string, [string, string]> = {
  rule: ["Your rule", "规则"], user: ["You", "手动"], heuristic: ["Built-in", "内置识别"], merchant: ["Merchant memory", "商户记忆"],
  history: ["Learned", "学习所得"], ai: ["AI", "AI"], transfer_match: ["Transfer match", "转账匹配"], system: ["System", "系统"],
};

export default function Transactions() {
  const t = useT();
  const { filters, lang } = useApp();
  const confirm = useConfirm();
  const qc = useQueryClient();
  const refresh = useInvalidateAll();
  const [url, setUrl] = useSearchParams();
  const p = Object.fromEntries(url) as Record<string, string>;
  const accounts = useAccounts().data || [];
  const accountOpts = useAccountOptions();
  const catOpts = useCategoryOptions();
  const typeOpts = useTxnTypeOptions();
  const tags = useTags().data || [];
  const [fullTable, setFullTable] = useState(false);
  const [selected, setSelected] = useState<number[]>([]);
  const [adding, setAdding] = useState(false);
  const [saving, setSaving] = useState(false);
  const [cols, setColsState] = useState<Col[]>(() => readPref<Col[]>("txn.columns", DEFAULT_COLS));
  const setCols = (c: Col[]) => { setColsState(c); writePref("txn.columns", c); };
  const [pageSize, setPageSizeState] = useState<number>(() => readPref("txn.pageSize", 50));
  const show = (c: Col) => cols.includes(c);

  // Dates and accounts follow the global filter unless the URL (a drill-down link) overrides them.
  const urlDates = !!(p.start || p.end);
  const args: Record<string, string | number> = {
    sort: p.sort || "date", order: p.order || "desc", page: Number(p.page) || 1, page_size: pageSize,
    start: p.start ?? filters.start, end: p.end ?? filters.end, account_ids: p.account_ids ?? filters.accounts.join(","),
  };
  for (const k of FILTER_KEYS) if (p[k] && !["start", "end", "account_ids"].includes(k)) args[k] = p[k];
  if ((p.statement_id || p.ids) && !urlDates) { args.start = ""; args.end = ""; }
  const list = useQuery({ queryKey: ["transactions", args], queryFn: () => api.get("/api/transactions", args), placeholderData: (prev) => prev });
  const saved = useQuery({ queryKey: ["saved-filters"], queryFn: () => api.get<any[]>("/api/saved-filters") });
  const data = list.data;
  const rows: any[] = data?.rows || [];
  const page = Number(args.page);
  const pages = data ? Math.max(1, Math.ceil(data.total / data.page_size)) : 1;

  const change = (values: Record<string, string | undefined>, reset = false) => {
    const next = new URLSearchParams(reset ? {} : url);
    for (const [k, v] of Object.entries(values)) (v ? next.set(k, v) : next.delete(k));
    if (!("page" in values)) next.delete("page");
    setSelected([]);
    setUrl(next, { replace: true });
  };

  // Debounced search so typing doesn't fire a query per keystroke.
  const [q, setQ] = useState(p.q || "");
  useEffect(() => { setQ(p.q || ""); }, [p.q]);
  useEffect(() => {
    if ((p.q || "") === q) return;
    const h = setTimeout(() => change({ q: q || undefined }), 250);
    return () => clearTimeout(h);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);
  const searchRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const fn = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (e.key === "/" && tag !== "INPUT" && tag !== "TEXTAREA" && !document.querySelector("[role=dialog]")) {
        e.preventDefault();
        searchRef.current?.querySelector("input")?.focus();
      }
    };
    window.addEventListener("keydown", fn);
    return () => window.removeEventListener("keydown", fn);
  }, []);

  const bulk = useMutation({
    mutationFn: (body: any) => api.post("/api/transactions/bulk", { ids: selected, ...body }),
    onSuccess: (r: any) => {
      const n = r.updated ?? r.deleted ?? r.restored ?? selected.length;
      if (r.requested && n < r.requested) toast.warning(t(`${n} of ${r.requested} updated — the rest could not take that change`, `已更新 ${n}/${r.requested} 笔，其余无法应用该修改`));
      else toast.success(t(`${n} transaction${n === 1 ? "" : "s"} updated`, `已更新 ${n} 笔交易`));
      setSelected([]);
      void refresh();
    },
    onError: (e: any) => toast.error(e.message),
  });
  const bulkDelete = async () => {
    const ok = await confirm({
      title: t(`Delete ${selected.length} transaction${selected.length === 1 ? "" : "s"}?`, `删除 ${selected.length} 笔交易？`),
      body: t("They are moved to the deleted view and excluded from all totals. You can restore them from “Include deleted”.", "它们将被移入已删除视图并从所有合计中排除，可通过“包括已删除”恢复。"),
      confirmLabel: t("Delete", "删除"), danger: true,
    });
    if (ok) bulk.mutate({ action: "delete" });
  };

  const sortBy = (k: string) => {
    const cur = p.sort || "date";
    change({ sort: k, order: cur === k && (p.order || "desc") === "desc" ? "asc" : "desc" });
  };
  const SortIcon = ({ k }: { k: string }) => ((p.sort || "date") !== k ? <ArrowUpDown className="size-3 opacity-40" /> : (p.order || "desc") === "asc" ? <ArrowUp className="size-3" /> : <ArrowDown className="size-3" />);

  // Active filter chips
  const catLabel = (ids: string) => ids.split(",").map((id) => catOpts.find((o) => o.value === id)?.label || id).join(", ");
  const typeLabel = (ids: string) => ids.split(",").map((id) => typeOpts.find((o) => o.value === id)?.label || id).join(", ");
  const chips: { key: string; label: ReactNode }[] = [];
  if (urlDates) chips.push({ key: "dates", label: <>{t("Dates", "日期")}: {fmtDate(p.start, lang)} – {fmtDate(p.end, lang)}</> });
  if (p.account_ids) chips.push({ key: "account_ids", label: <>{t("Accounts", "账户")}: {p.account_ids.split(",").map((id) => accounts.find((a) => String(a.id) === id)?.name || id).join(", ")}</> });
  if (p.category_ids) chips.push({ key: "category_ids", label: <>{t("Category", "分类")}: {catLabel(p.category_ids)}</> });
  if (p.txn_types) chips.push({ key: "txn_types", label: <>{t("Type", "类型")}: {typeLabel(p.txn_types)}</> });
  if (p.direction) chips.push({ key: "direction", label: p.direction === "in" ? t("Money in", "流入") : t("Money out", "流出") });
  if (p.review) chips.push({ key: "review", label: { needs_review: t("Needs review", "待审核"), reviewed: t("Reviewed", "已审核"), ok: t("Auto-classified", "自动分类") }[p.review] || p.review });
  if (p.flag) chips.push({ key: "flag", label: flagLabel(p.flag, t) });
  if (p.min_amount || p.max_amount) chips.push({ key: "amount", label: <>{t("Amount", "金额")}: {p.min_amount || "0"} – {p.max_amount || "∞"}</> });
  if (p.tag_id) chips.push({ key: "tag_id", label: <>{t("Tag", "标签")}: {tags.find((x) => String(x.id) === p.tag_id)?.name || p.tag_id}</> });
  if (p.source) chips.push({ key: "source", label: <>{t("Source", "来源")}: {p.source}</> });
  if (p.statement_id) chips.push({ key: "statement_id", label: t(`From statement #${p.statement_id}`, `来自账单 #${p.statement_id}`) });
  if (p.merchant_id) chips.push({ key: "merchant_id", label: t(`Merchant #${p.merchant_id}`, `商户 #${p.merchant_id}`) });
  if (p.uncategorised) chips.push({ key: "uncategorised", label: t("Uncategorised only", "仅未分类") });
  if (p.include_deleted) chips.push({ key: "include_deleted", label: t("Including deleted", "包括已删除") });
  if (p.ids) chips.push({ key: "ids", label: t(`${p.ids.split(",").length} specific transactions`, `${p.ids.split(",").length} 笔指定交易`) });
  const removeChip = (k: string) => change(k === "dates" ? { start: undefined, end: undefined } : k === "amount" ? { min_amount: undefined, max_amount: undefined } : { [k]: undefined });
  const advancedCount = ["direction", "review", "flag", "min_amount", "max_amount", "tag_id", "source", "include_deleted", "uncategorised"].filter((k) => p[k]).length;
  const allSelected = rows.length > 0 && rows.every((r) => selected.includes(r.id));

  return (
    <div>
      <PageHeader title={t("Transactions", "交易")}
        subtitle={t("Every movement in your accounts — including transfers, repayments and refunds. Click a row for details and corrections.", "账户中的每一笔资金变动，包括转账、还款和退款。点击行查看详情并更正。")}
        actions={
          <>
            <Button variant="outline" onClick={() => download("GET", "/api/transactions/export.csv" + qs({ ...args, page: undefined, page_size: undefined } as any), undefined, "transactions.csv").catch((e) => toast.error(e.message))}>
              <Download />{t("Export CSV", "导出 CSV")}
            </Button>
            <Button variant="primary" onClick={() => setAdding(true)}><Plus />{t("Add transaction", "添加交易")}</Button>
          </>
        } />

      {!urlDates && !p.statement_id && !p.ids && <MobileFilters />}
      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center gap-2 p-3">
          <div ref={searchRef} className="min-w-[220px] flex-1">
            <SearchInput value={q} onChange={setQ} placeholder={t("Search description, merchant or notes  ( / )", "搜索描述、商户或备注（/）")} />
          </div>
          <Combobox multiple size="md" className="w-[200px] max-sm:w-full" value={p.category_ids ? p.category_ids.split(",") : []} onChange={(v: string[]) => change({ category_ids: v.join(",") || undefined })}
            options={catOpts} placeholder={t("All categories", "全部分类")} ariaLabel={t("Category filter", "分类筛选")} />
          <Combobox multiple size="md" className="w-[180px] max-sm:w-full" value={p.txn_types ? p.txn_types.split(",") : []} onChange={(v: string[]) => change({ txn_types: v.join(",") || undefined })}
            options={typeOpts} placeholder={t("All types", "全部类型")} ariaLabel={t("Type filter", "类型筛选")} />
          <MoreFilters p={p} change={change} tags={tags} accountOpts={accountOpts} count={advancedCount} />
          <Menu label={t("Saved views", "已保存视图")} trigger={<Button variant="outline"><Bookmark />{t("Views", "视图")}</Button>}
            items={[
              { label: t("Save current view…", "保存当前视图…"), icon: <BookmarkPlus />, onSelect: () => setSaving(true) },
              ...((saved.data || []).length ? [{ separator: true, label: "" }] : []),
              ...(saved.data || []).map((v) => ({ label: v.name, icon: <Bookmark />, onSelect: () => change(v.filters, true) })),
            ]} />
          <Button className="lg:hidden" size="sm" variant="soft" onClick={()=>setFullTable(v=>!v)}>{fullTable?t("Compact list","简洁列表"):t("Full table","完整表格")}</Button>
          <Menu label={t("Columns", "列")} trigger={<Button variant="ghost" size="icon" aria-label={t("Choose columns", "选择列")}><Columns3 /></Button>}
            items={ALL_COLS.filter((c) => !c.fixed).map((c) => ({
              label: <span className="flex items-center gap-2"><Checkbox checked={show(c.id)} onChange={() => {}} />{lang === "zh" ? c.zh : c.en}</span>,
              onSelect: () => setCols(show(c.id) ? cols.filter((x) => x !== c.id) : ALL_COLS.map((x) => x.id).filter((x) => x === c.id || cols.includes(x))),
            }))} />
        </div>
        {chips.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 border-t border-border px-3 py-2">
            {chips.map((c) => (
              <span key={c.key} className="inline-flex max-w-full items-center gap-1 rounded-full border border-border bg-surface-2 py-0.5 pl-2.5 pr-1 text-[12px] text-fg-2">
                <span className="truncate">{c.label}</span>
                <button aria-label={t("Remove filter", "移除筛选")} onClick={() => removeChip(c.key)} className="rounded-full p-0.5 hover:bg-surface-3 hover:text-fg"><X className="size-3" /></button>
              </span>
            ))}
            <Button variant="link" size="xs" onClick={() => { setQ(""); change({}, true); }}>{t("Clear all", "全部清除")}</Button>
          </div>
        )}

        {selected.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 border-t border-primary/30 bg-primary-soft px-3 py-2 text-[13px]">
            <span className="mr-1 font-medium text-primary-soft-fg">{t(`${selected.length} selected`, `已选 ${selected.length} 笔`)}</span>
            <PickAndApply icon={<Tags />} label={t("Set category", "设置分类")} options={catOpts} onApply={(v) => bulk.mutate({ action: "update", changes: { category_id: Number(v) } })} />
            <PickAndApply icon={<ArrowUpDown />} label={t("Set type", "设置类型")} options={typeOpts} onApply={(v) => bulk.mutate({ action: "update", changes: { txn_type: v } })} />
            {tags.length > 0 && <PickAndApply icon={<Tag />} label={t("Add tag", "添加标签")} options={tags.map((x) => ({ value: String(x.id), label: x.name }))} onApply={(v) => bulk.mutate({ action: "update", changes: { tag_ids_add: [Number(v)] } })} />}
            <Button size="sm" variant="outline" onClick={() => bulk.mutate({ action: "update", changes: { mark_reviewed: true } })}><CheckCheck />{t("Mark reviewed", "标记已审核")}</Button>
            <Button size="sm" variant="outline" onClick={() => bulk.mutate({ action: "update", changes: { is_excluded: true } })}><EyeOff />{t("Exclude from analytics", "排除出分析")}</Button>
            {p.include_deleted ? <Button size="sm" variant="outline" onClick={() => bulk.mutate({ action: "restore" })}><RotateCcw />{t("Restore", "恢复")}</Button> : null}
            <Button size="sm" variant="danger-outline" onClick={bulkDelete}><Trash2 />{t("Delete", "删除")}</Button>
            <Button size="sm" variant="ghost" className="ml-auto" onClick={() => setSelected([])}>{t("Clear selection", "取消选择")}</Button>
          </div>
        )}

        {data && (
          <div className="flex flex-wrap items-center gap-x-5 gap-y-1 border-t border-border bg-surface-2/70 px-3 py-2 text-[12.5px] text-fg-3">
            <span><b className="num font-semibold text-fg">{data.total.toLocaleString()}</b> {t("transactions", "笔交易")}</span>
            <span>{t("In", "流入")} <Money minor={data.inflow_minor} tone="income" className="font-medium" /></span>
            <span>{t("Out", "流出")} <Money minor={data.outflow_minor} className="font-medium text-fg-2" /></span>
            <span>{t("Net", "净额")} <Money minor={data.inflow_minor + data.outflow_minor} sign="always" className="font-medium text-fg-2" /></span>
            <span className="ml-auto hidden text-[11.5px] md:inline">{t("Totals include transfers and repayments; see Spending for recognised expenses.", "合计包括转账与还款；确认支出请查看支出分析。")}</span>
          </div>
        )}

        {list.error ? <ErrorState error={list.error} onRetry={() => list.refetch()} /> : !data ? <LoadingBlock h={420} className="rounded-none" /> : rows.length === 0 ? (
          <EmptyState icon={<SearchX />} title={t("No transactions match", "没有符合条件的交易")}
            body={chips.length || p.q ? t("Try removing a filter or widening the date range at the top of the page.", "尝试移除筛选条件，或在页面顶部扩大日期范围。") : t("Import a statement or add a transaction manually.", "导入账单或手动添加交易。")}
            action={chips.length || p.q ? <Button size="sm" variant="outline" onClick={() => { setQ(""); change({}, true); }}>{t("Clear filters", "清除筛选")}</Button> : undefined} />
        ) : (
          <div className={cn("overflow-x-auto transition-opacity", list.isFetching && "opacity-70")}>
            {!fullTable && <div className="divide-y divide-border lg:hidden">
              {rows.map(r=><div key={r.id} className={cn("flex items-center gap-3 px-3",selected.includes(r.id) && "bg-primary-soft")}>
                <Checkbox checked={selected.includes(r.id)} onChange={v=>setSelected(v?[...selected,r.id]:selected.filter(id=>id!==r.id))} label={t("Select","选择")}/>
                <button className="min-w-0 flex-1 py-3 text-left" onClick={()=>change({id:String(r.id),page:p.page})}>
                  <span className="flex items-center justify-between gap-2">
                    <span className={cn("sensitive truncate font-medium",r.deleted && "line-through")}>{r.merchant || r.description}</span>
                    <Money minor={r.amount_minor} currency={r.currency} tone="auto" className="font-semibold"/>
                  </span>
                  <span className="sensitive mt-1 block truncate text-xs text-fg-3">{fmtDate(r.date,lang)} · {r.account}</span>
                  <span className="mt-1 flex flex-wrap gap-1"><CategoryBadge name={r.category} nameZh={r.category_zh} parent={r.parent_category} color={r.category_color}/><ReviewBadge status={r.review_status}/></span>
                </button>
              </div>)}
            </div>}
            <table className={cn("w-full min-w-[880px] text-[13px]",!fullTable && "hidden lg:table")}>
              <thead className="border-y border-border bg-surface text-left text-[11.5px] font-medium text-fg-3">
                <tr className="[&>th]:px-3 [&>th]:py-2 [&>th]:font-medium">
                  <th className="w-9"><Checkbox checked={allSelected ? true : selected.length ? "indeterminate" : false} onChange={(v) => setSelected(v ? rows.map((r) => r.id) : [])} label={t("Select all on this page", "选择本页全部")} /></th>
                  <th className="w-[104px]"><button className="inline-flex items-center gap-1 hover:text-fg" onClick={() => sortBy("date")}>{t("Date", "日期")}<SortIcon k="date" /></button></th>
                  <th><button className="inline-flex items-center gap-1 hover:text-fg" onClick={() => sortBy("description")}>{t("Description", "描述")}<SortIcon k="description" /></button></th>
                  {show("account") && <th>{t("Account", "账户")}</th>}
                  {show("category") && <th>{t("Category", "分类")}</th>}
                  {show("type") && <th>{t("Type", "类型")}</th>}
                  <th className="text-right"><button className="inline-flex items-center gap-1 hover:text-fg" onClick={() => sortBy("amount")}>{t("Amount", "金额")}<SortIcon k="amount" /></button></th>
                  {show("status") && <th>{t("Status", "状态")}</th>}
                  {show("source") && <th>{t("Classified by", "分类方式")}</th>}
                  {show("tags") && <th>{t("Tags", "标签")}</th>}
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const sel = selected.includes(r.id);
                  return (
                    <tr key={r.id} onClick={() => change({ id: String(r.id), page: p.page })} tabIndex={0}
                      onKeyDown={(e) => { if (e.key === "Enter") change({ id: String(r.id), page: p.page }); }}
                      className={cn("cursor-pointer border-b border-border last:border-0 hover:bg-surface-2 focus-visible:bg-surface-2 focus-visible:outline-none [&>td]:px-3 [&>td]:py-2.5",
                        sel && "bg-primary-soft/40", r.deleted && "opacity-55", String(r.id) === p.id && "bg-surface-2")}>
                      <td onClick={(e) => e.stopPropagation()}><Checkbox checked={sel} onChange={(v) => setSelected(v ? [...selected, r.id] : selected.filter((x) => x !== r.id))} label={t("Select", "选择")} /></td>
                      <td className="whitespace-nowrap text-fg-2">{fmtDate(r.date, lang)}{r.posting_date && r.posting_date !== r.date && <span className="block text-[11px] text-fg-3">{t("posted", "入账")} {fmtDate(r.posting_date, lang, false)}</span>}</td>
                      <td className="max-w-[320px]">
                        <span className={cn("block truncate font-medium text-fg", r.deleted && "line-through")} title={r.description}>{r.merchant || r.description}</span>
                        <span className="block truncate text-[11.5px] text-fg-3 sensitive" title={r.description}>{r.merchant ? r.description : r.notes || ""}</span>
                      </td>
                      {show("account") && <td className="max-w-[200px]"><span className="block truncate text-fg-2">{r.account}</span><span className="block truncate text-[11px] text-fg-3 sensitive">{accounts.find((a) => a.id === r.account_id)?.institution} {r.account_number}</span></td>}
                      {show("category") && <td className="max-w-[180px]"><CategoryBadge name={r.category} nameZh={r.category_zh} parent={r.parent_category} color={r.category_color} /></td>}
                      {show("type") && <td className="whitespace-nowrap text-[12.5px] text-fg-2">{typeOpts.find((o) => o.value === r.txn_type)?.label || r.txn_type_label}</td>}
                      <td className="whitespace-nowrap text-right">
                        <Money minor={r.amount_minor} currency={r.currency} tone="auto" className="font-semibold" />
                        {r.original_currency && r.original_currency !== r.currency && <span className="block text-[11px] text-fg-3"><Money minor={r.original_amount_minor} currency={r.original_currency} /></span>}
                      </td>
                      {show("status") && (
                        <td><span className="flex flex-wrap gap-1">
                          <ReviewBadge status={r.review_status} />
                          {r.deleted && <Badge tone="danger">{t("Deleted", "已删除")}</Badge>}
                          {r.is_excluded && <Badge>{t("Excluded", "已排除")}</Badge>}
                          {r.is_exceptional && <Badge tone="info">{t("One-off", "一次性")}</Badge>}
                          {r.has_split && <Badge tone="info">{t("Split", "已拆分")}</Badge>}
                          {(r.relationships || []).length > 0 && <Badge tone="info">{t("Linked", "已关联")}</Badge>}
                        </span></td>
                      )}
                      {show("source") && <td className="whitespace-nowrap text-[12px] text-fg-3">{METHOD[r.method] ? t(METHOD[r.method][0], METHOD[r.method][1]) : r.method}{r.confidence !== null && r.confidence !== undefined && r.method !== "user" ? ` · ${Math.round(r.confidence * 100)}%` : ""}</td>}
                      {show("tags") && <td className="max-w-[160px]"><span className="flex flex-wrap gap-1">{(r.tags || []).map((x: any) => <Badge key={x.id} tone="neutral">{x.name}</Badge>)}</span></td>}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {data && data.total > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-3 py-2 text-[12.5px] text-fg-3">
            <span>{t(`Showing ${(page - 1) * data.page_size + 1}–${Math.min(page * data.page_size, data.total)} of ${data.total.toLocaleString()}`, `显示第 ${(page - 1) * data.page_size + 1}–${Math.min(page * data.page_size, data.total)} 笔，共 ${data.total.toLocaleString()} 笔`)}</span>
            <div className="flex items-center gap-2">
              <Select size="sm" className="w-[110px]" value={String(pageSize)} ariaLabel={t("Rows per page", "每页行数")}
                onChange={(v) => { setPageSizeState(Number(v)); writePref("txn.pageSize", Number(v)); change({ page: undefined }); }}
                options={[25, 50, 100, 200].map((n) => ({ value: String(n), label: t(`${n} / page`, `${n} 行/页`) }))} />
              <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => change({ page: String(page - 1) })}>{t("Previous", "上一页")}</Button>
              <span className="num">{page} / {pages}</span>
              <Button size="sm" variant="outline" disabled={page >= pages} onClick={() => change({ page: String(page + 1) })}>{t("Next", "下一页")}</Button>
            </div>
          </div>
        )}
      </Card>
      <p className="mt-2 text-[11.5px] text-fg-3"><Kbd>/</Kbd> {t("search", "搜索")} · {t("Click a row to open it", "点击行查看详情")}</p>

      <AddTransaction open={adding} onClose={() => setAdding(false)} onCreated={(r) => { setAdding(false); void refresh(); change({ id: String(r.id) }); }} />
      <SaveView open={saving} onClose={() => setSaving(false)} filters={Object.fromEntries(Object.entries(p).filter(([k]) => !["id", "page"].includes(k)))}
        saved={saved.data || []} onSaved={() => qc.invalidateQueries({ queryKey: ["saved-filters"] })} />
      <TransactionDrawer id={Number(p.id) || null} onClose={() => change({ id: undefined, page: p.page })} />
    </div>
  );
}

function flagLabel(f: string, t: (a: string, b: string) => string) {
  return ({ exceptional: t("One-off", "一次性"), excluded: t("Excluded", "已排除"), foreign: t("Foreign currency", "外币"), reimbursable: t("Reimbursable", "可报销"), split: t("Split", "已拆分"), counted: t("Counted in net", "计入结余") } as Record<string, string>)[f] || f;
}

function PickAndApply({ icon, label, options, onApply }: { icon: ReactNode; label: string; options: { value: string; label: ReactNode; group?: string }[]; onApply: (v: string) => void }) {
  const [open, setOpen] = useState(false);
  const t = useT();
  return (
    <Popover open={open} onOpenChange={setOpen} className="w-[280px]" trigger={<Button size="sm" variant="outline">{icon}{label}</Button>}>
      <Combobox value="" options={options as any} placeholder={t("Choose…", "选择…")} onChange={(v: string) => { setOpen(false); if (v) onApply(v); }} />
    </Popover>
  );
}

function MoreFilters({ p, change, tags, accountOpts, count }: {
  p: Record<string, string>; change: (v: Record<string, string | undefined>) => void; tags: { id: number; name: string }[]; accountOpts: any[]; count: number;
}) {
  const t = useT();
  const [min, setMin] = useState(p.min_amount || "");
  const [max, setMax] = useState(p.max_amount || "");
  useEffect(() => { setMin(p.min_amount || ""); setMax(p.max_amount || ""); }, [p.min_amount, p.max_amount]);
  return (
    <Popover align="end" className="w-[340px]" trigger={<Button variant="outline"><Filter />{t("Filters", "筛选")}{count > 0 && <Badge tone="primary" className="ml-0.5">{count}</Badge>}</Button>}>
      <div className="space-y-3">
        <Field label={t("Accounts (overrides the top bar)", "账户（覆盖顶部筛选）")}>
          <Combobox multiple size="sm" value={p.account_ids ? p.account_ids.split(",") : []} onChange={(v: string[]) => change({ account_ids: v.join(",") || undefined })} options={accountOpts} placeholder={t("As in top bar", "与顶部一致")} />
        </Field>
        <div className="grid grid-cols-2 gap-2">
          <Field label={t("Direction", "方向")}>
            <Select size="sm" value={p.direction || ""} onChange={(v) => change({ direction: v || undefined })} allowEmpty emptyLabel={t("Any", "全部")}
              options={[{ value: "in", label: t("Money in", "流入") }, { value: "out", label: t("Money out", "流出") }]} />
          </Field>
          <Field label={t("Review status", "审核状态")}>
            <Select size="sm" value={p.review || ""} onChange={(v) => change({ review: v || undefined })} allowEmpty emptyLabel={t("Any", "全部")}
              options={[{ value: "needs_review", label: t("Needs review", "待审核") }, { value: "reviewed", label: t("Reviewed by you", "已审核") }, { value: "ok", label: t("Auto-classified", "自动分类") }]} />
          </Field>
          <Field label={t("Flag", "标记")}>
            <Select size="sm" value={p.flag || ""} onChange={(v) => change({ flag: v || undefined })} allowEmpty emptyLabel={t("Any", "全部")}
              options={["exceptional", "excluded", "foreign", "reimbursable", "split", "counted"].map((f) => ({ value: f, label: flagLabel(f, t) }))} />
          </Field>
          <Field label={t("Source", "来源")}>
            <Select size="sm" value={p.source || ""} onChange={(v) => change({ source: v || undefined })} allowEmpty emptyLabel={t("Any", "全部")}
              options={[{ value: "import", label: t("Imported", "导入") }, { value: "manual", label: t("Added manually", "手动添加") }]} />
          </Field>
          {tags.length > 0 && (
            <Field label={t("Tag", "标签")} className="col-span-2">
              <Select size="sm" value={p.tag_id || ""} onChange={(v) => change({ tag_id: v || undefined })} allowEmpty emptyLabel={t("Any", "全部")} options={tags.map((x) => ({ value: String(x.id), label: x.name }))} />
            </Field>
          )}
        </div>
        <Field label={t("Amount (absolute, in base currency)", "金额（绝对值，基础币种）")}>
          <div className="flex items-center gap-2">
            <Input type="number" min={0} step="any" inputMode="decimal" value={min} onChange={(e) => setMin(e.target.value)} onBlur={() => change({ min_amount: min || undefined })} placeholder={t("Min", "最小")} className="h-8" />
            <span className="text-fg-3">–</span>
            <Input type="number" min={0} step="any" inputMode="decimal" value={max} onChange={(e) => setMax(e.target.value)} onBlur={() => change({ max_amount: max || undefined })} placeholder={t("Max", "最大")} className="h-8" />
          </div>
        </Field>
        <div className="space-y-1.5 text-[13px] text-fg-2">
          <label className="flex cursor-pointer items-center gap-2"><Checkbox checked={!!p.uncategorised} onChange={(v) => change({ uncategorised: v ? "true" : undefined })} label={t("Uncategorised only", "仅未分类")} />{t("Uncategorised only", "仅未分类")}</label>
          <label className="flex cursor-pointer items-center gap-2"><Checkbox checked={!!p.include_deleted} onChange={(v) => change({ include_deleted: v ? "true" : undefined })} label={t("Include deleted", "包括已删除")} />{t("Include deleted transactions", "包括已删除的交易")}</label>
        </div>
      </div>
    </Popover>
  );
}

function SaveView({ open, onClose, filters, saved, onSaved }: { open: boolean; onClose: () => void; filters: Record<string, string>; saved: any[]; onSaved: () => void }) {
  const t = useT();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      await api.post("/api/saved-filters", { name: name.trim(), filters, page: "transactions" });
      toast.success(t("View saved", "视图已保存"));
      setName("");
      onSaved();
      onClose();
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setBusy(false);
    }
  };
  const remove = async (id: number) => {
    try { await api.del(`/api/saved-filters/${id}`); onSaved(); } catch (e: any) { toast.error(e.message); }
  };
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()} size="sm" title={t("Saved views", "已保存视图")}
      description={t("Save the current search and filters to reuse them later. Dates follow the top bar unless set here by a link.", "保存当前搜索和筛选以便日后使用。日期默认跟随顶部筛选。")}
      footer={<><Button variant="ghost" onClick={onClose}>{t("Close", "关闭")}</Button><Button variant="primary" loading={busy} disabled={!name.trim()} onClick={save}>{t("Save view", "保存视图")}</Button></>}>
      <Field label={t("Name", "名称")}><Input autoFocus value={name} maxLength={120} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && name.trim()) void save(); }} placeholder={t("e.g. Large card purchases", "例如：大额信用卡消费")} /></Field>
      <p className="mt-2 text-[12px] text-fg-3">{Object.keys(filters).length ? Object.keys(filters).join(" · ") : t("No filters active — this view will show everything.", "当前无筛选条件 — 该视图将显示全部。")}</p>
      {saved.length > 0 && (
        <ul className="mt-4 divide-y divide-border rounded-md border border-border">
          {saved.map((v) => (
            <li key={v.id} className="flex items-center justify-between px-3 py-1.5 text-[13px]">
              <span className="truncate">{v.name}</span>
              <Button size="icon-sm" variant="ghost" aria-label={t("Delete view", "删除视图")} onClick={() => remove(v.id)}><Trash2 /></Button>
            </li>
          ))}
        </ul>
      )}
    </Dialog>
  );
}

function AddTransaction({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (r: any) => void }) {
  const t = useT();
  const accountOpts = useAccountOptions();
  const catOpts = useCategoryOptions();
  const typeOpts = useTxnTypeOptions();
  const [f, setF] = useState({ account_id: "", txn_date: isoDate(new Date()), description: "", amount: "", direction: "out", category_id: "", txn_type: "", notes: "" });
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) setF((x) => ({ ...x, description: "", amount: "", category_id: "", txn_type: "", notes: "" })); }, [open]);
  const set = (k: keyof typeof f, v: string) => setF((x) => ({ ...x, [k]: v }));
  const currency = useAccounts().data?.find(a => String(a.id) === f.account_id)?.currency || "SGD";
  const digits = decimals(currency);
  const amountNum = Number(f.amount);
  const precisionOK = /^\d+(?:\.\d*)?$|^\.\d+$/.test(f.amount) && (f.amount.split(".")[1]?.length ?? 0) <= digits;
  const minor = Math.round(amountNum * 10 ** digits);
  const valid = f.account_id && f.txn_date && f.description.trim() && f.amount !== "" && Number.isFinite(amountNum) && amountNum > 0 && precisionOK && Number.isSafeInteger(minor);
  const submit = async () => {
    setBusy(true);
    try {
      const body: Record<string, unknown> = { account_id: Number(f.account_id), txn_date: f.txn_date, description: f.description.trim(), amount: (f.direction === "out" ? "-" : "") + f.amount };
      if (f.category_id) body.category_id = Number(f.category_id);
      if (f.txn_type) body.txn_type = f.txn_type;
      if (f.notes.trim()) body.notes = f.notes.trim();
      const r = await api.post("/api/transactions", body);
      toast.success(t("Transaction added", "已添加交易"));
      onCreated(r);
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()} title={t("Add transaction", "添加交易")}
      description={t("For cash spending or anything not on a statement. Leave category empty to classify automatically.", "用于现金消费或账单中没有的交易。分类留空将自动分类。")}
      footer={<><Button variant="ghost" onClick={onClose}>{t("Cancel", "取消")}</Button><Button variant="primary" loading={busy} disabled={!valid} onClick={submit}>{t("Add transaction", "添加交易")}</Button></>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={t("Account", "账户")} className="sm:col-span-2"><Combobox value={f.account_id} onChange={(v: string) => set("account_id", v)} options={accountOpts} placeholder={t("Choose account…", "选择账户…")} /></Field>
        <Field label={t("Date", "日期")}><Input type="date" value={f.txn_date} onChange={(e) => set("txn_date", e.target.value)} max={isoDate(new Date())} /></Field>
        <Field htmlFor="manual-amount" label={t(`Amount (${currency})`, `金额（${currency}）`)} error={f.amount && !precisionOK ? t(`Use a positive amount with up to ${digits} decimal places.`, `请输入正数，最多保留 ${digits} 位小数。`) : null}>
          <div className="flex gap-2">
            <Select className="w-[120px] shrink-0" value={f.direction} onChange={(v) => set("direction", v)} options={[{ value: "out", label: t("Money out", "支出") }, { value: "in", label: t("Money in", "收入") }]} />
            <Input id="manual-amount" type="number" min={0} step={digits ? "0.01" : "1"} inputMode="decimal" value={f.amount} onChange={(e) => set("amount", e.target.value)} placeholder="0.00" />
          </div>
        </Field>
        <Field label={t("Description", "描述")} className="sm:col-span-2"><Input value={f.description} maxLength={500} onChange={(e) => set("description", e.target.value)} placeholder={t("e.g. Hawker lunch", "例如：小贩中心午餐")} /></Field>
        <Field label={t("Category (optional)", "分类（可选）")}><Combobox value={f.category_id} onChange={(v: string) => set("category_id", v === f.category_id ? "" : v)} options={catOpts} placeholder={t("Automatic", "自动")} /></Field>
        <Field label={t("Type (optional)", "类型（可选）")}><Combobox value={f.txn_type} onChange={(v: string) => set("txn_type", v === f.txn_type ? "" : v)} options={typeOpts} placeholder={t("Automatic", "自动")} /></Field>
        <Field label={t("Notes (optional)", "备注（可选）")} className="sm:col-span-2"><Input value={f.notes} maxLength={1000} onChange={(e) => set("notes", e.target.value)} /></Field>
      </div>
      {f.amount !== "" && valid && <p className="mt-3 text-[12.5px] text-fg-3">{t("Will be recorded as", "将记录为")} <b className="num text-fg">{fmtMoney((f.direction === "out" ? -1 : 1) * minor, { currency, sign: "always" })}</b></p>}
    </Dialog>
  );
}
