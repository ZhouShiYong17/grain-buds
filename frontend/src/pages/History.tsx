/* Import History: statement coverage matrix, statement list, reconciliation detail, page previews, reprocess and removal. */
import { useQuery } from "@tanstack/react-query";
import {
  AlertTriangle, ArrowRight, Check, CheckCircle2, ChevronLeft, ChevronRight, CircleDashed, Download, Ellipsis, ExternalLink, FileSpreadsheet,
  FileText, FileWarning, Files, Image as ImageIcon, KeyRound, Landmark, ListChecks, RefreshCw, Rows3, Scale, Trash2, Upload, XCircle,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { toast } from "sonner";
import { EmptyState, ErrorState, KpiCard, LoadingBlock, Money, PageHeader } from "@/components/common";
import { TransactionDrawer } from "@/components/txn/TransactionDrawer";
import { Button } from "@/components/ui/button";
import { Combobox, SearchInput, Segmented, Select, Switch, TabPanel, Tabs, type Option } from "@/components/ui/controls";
import { Badge, Card, CardHeader, Skeleton } from "@/components/ui/core";
import { Menu, Sheet, Tip, useConfirm } from "@/components/ui/overlays";
import { api, download } from "@/lib/api";
import { decimals, fmtDate, fmtDateTime, fmtMonth, isoDate, parseISO } from "@/lib/format";
import { ACCOUNT_TYPE_ZH, useInvalidateAll, useReference } from "@/lib/queries";
import { useApp, useT } from "@/lib/store";
import { cn, errMsg } from "@/lib/utils";

/* ------------------------------------------------------------------ types & labels */
type TFn = (en: string, zh: string) => string;
interface Statement {
  id: number; file_name: string; file_kind: string; status: string; institution: string | null; institution_code: string | null;
  account_id: number | null; account: string | null; statement_type: string | null; period_start: string | null; period_end: string | null;
  opening_balance_minor: number | null; closing_balance_minor: number | null; total_debits_minor: number | null; total_credits_minor: number | null;
  currency: string; reconciliation_status: string | null; record_count: number; duplicate_count: number; review_count: number;
  parser: string | null; parser_version: string | null; extraction_method: string | null; page_count: number | null;
  password_protected: boolean; original_stored: boolean; warnings: unknown[]; uploaded_at: string; finalised_at: string | null;
}
interface Rec {
  id: number; row: number; page: number | null; date: string | null; raw_date: string | null; description: string | null; amount_minor: number | null;
  raw_amount: string | null; balance_minor: number | null; method: string | null; confidence: number | null; validation: string | null;
  notes: string[] | null; transaction_id: number | null; match: string | null;
}
interface StatementDetail extends Statement {
  open_reviews: number;
  reconciliation: { status: string; difference_minor: number | null; calculated_closing_minor: number | null; details: any } | null;
  pages: { page: number; has_text_layer: boolean; ocr_used: boolean; ocr_confidence: number | null; width: number | null; height: number | null }[];
  records: Rec[];
}
interface Impact {
  statement_id: number; file_name: string; transactions_linked: number; transactions_removed: number; transactions_kept_other_sources: number;
  expense_change_minor: number; income_change_minor: number; user_corrected_removed: number; relationships_affected: number;
}
interface CovCell { month: string; status: string; covered_days: number; days: number; overlap_days: number; statement_ids: number[] }
interface CovRow { account_id: number; account: string; type: string; cells: CovCell[] }
interface Coverage { months: string[]; rows: CovRow[] }

type Label = [string, string, string];
const STATUS: Record<string, Label> = {
  finalised: ["Imported", "已入账", "success"], review: ["Needs review", "待审核", "warning"], processing: ["Processing", "处理中", "info"],
  failed: ["Failed", "失败", "danger"], removed: ["Removed", "已移除", "neutral"],
};
const RECON: Record<string, Label> = {
  reconciled: ["Reconciled", "余额一致", "success"], partially_reconciled: ["Partly reconciled", "部分核对", "warning"],
  mismatch: ["Balance mismatch", "余额不符", "danger"], requires_review: ["Needs checking", "需核查", "warning"],
  unavailable: ["No balances to check", "无余额可核对", "neutral"], not_applicable: ["No balances to check", "无余额可核对", "neutral"],
};
const RECON_HELP: Record<string, [string, string]> = {
  reconciled: ["Opening balance plus every extracted transaction equals the closing balance printed on the statement.", "期初余额加上所有提取的交易等于账单上的期末余额。"],
  partially_reconciled: ["Some checks passed, but the statement doesn't print both opening and closing balances, so the total can't be fully verified.", "部分检查通过，但账单未同时列出期初和期末余额，无法完全核实合计。"],
  mismatch: ["The extracted transactions don't add up to the statement's balances. A row may be missing, duplicated or misread.", "提取的交易与账单余额不符，可能有遗漏、重复或识别错误的行。"],
  requires_review: ["The balances agree, but some rows couldn't be read completely or the running balance breaks. Check the flagged rows.", "余额一致，但部分行未能完整读取或逐笔余额不连续，请检查标记的行。"],
  unavailable: ["The source has no opening or closing balances, so totals can't be verified.", "原始文件没有期初或期末余额，无法核实合计。"],
};
const STMT_TYPE: Record<string, [string, string]> = { bank: ["Bank account", "银行账户"], credit_card: ["Credit card", "信用卡"], unknown: ["Unknown type", "未知类型"] };
const METHOD: Record<string, [string, string]> = {
  text: ["Text layer", "文本层"], ocr: ["OCR", "OCR 识别"], mixed: ["Text + OCR", "文本 + OCR"], csv: ["CSV", "CSV"], xlsx: ["Excel", "Excel"],
  xls: ["Excel", "Excel"], txt: ["Text file", "文本文件"], ai: ["AI-assisted", "AI 辅助"], synthetic: ["Demo data", "演示数据"], none: ["None", "无"], table: ["Table", "表格"],
};
const MATCH: Record<string, [string, string]> = {
  new: ["New", "新增"], reference: ["Matched by reference", "按参考号匹配"], fingerprint: ["Already imported", "已导入"], fuzzy: ["Matched (similar)", "相似匹配"],
};
const VALID: Record<string, Label> = { valid: ["OK", "正常", "success"], warning: ["Check", "需检查", "warning"], invalid: ["Unreadable", "无法读取", "danger"] };
const CHECK: Record<string, [string, string]> = {
  running_balance: ["Running balance", "逐笔余额"], total_debits: ["Total debits", "借方合计"], total_credits: ["Total credits", "贷方合计"],
  balance_equation: ["Balance equation", "余额等式"], record_validity: ["All rows readable", "所有行可读取"],
};
const COVER: Record<string, { en: string; zh: string; cls: string }> = {
  complete: { en: "Complete", zh: "完整", cls: "bg-success-soft text-positive" },
  partial: { en: "Partial", zh: "部分", cls: "bg-warning-soft text-warning" },
  issue: { en: "Has issues", zh: "有问题", cls: "bg-danger-soft text-danger" },
  missing: { en: "Missing", zh: "缺失", cls: "border border-dashed border-danger/50 text-danger" },
  not_applicable: { en: "Not tracked", zh: "不适用", cls: "text-fg-3/60" },
  future: { en: "Future", zh: "未来", cls: "text-fg-3/40" },
};
const humanize = (s: string) => s.replace(/_/g, " ").replace(/^./, (x) => x.toUpperCase());
const lbl = (map: Record<string, [string, string] | Label>, k: string | null | undefined, t: TFn) => {
  if (!k) return "—";
  const x = map[k];
  return x ? t(x[0], x[1]) : humanize(k);
};
const tone = (map: Record<string, Label>, k: string | null | undefined) => (k && map[k] ? map[k][2] : "neutral");
const daysBetween = (a: string | null, b: string | null) => (a && b ? Math.round((parseISO(b).getTime() - parseISO(a).getTime()) / 86_400_000) + 1 : null);
const toMinorStr = (v: unknown, currency: string) => {
  const n = Number(v);
  return v === null || v === undefined || v === "" || !Number.isFinite(n) ? null : Math.round(n * 10 ** decimals(currency));
};

function fileIcon(kind: string) {
  if (["csv", "xlsx", "xls", "txt"].includes(kind)) return FileSpreadsheet;
  if (kind === "image") return ImageIcon;
  return FileText;
}

function saveJson(data: unknown, name: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  a.download = name + ".json";
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(a.href);
    a.remove();
  }, 1000);
}

/* ------------------------------------------------------------------ impact confirm (also used by Import) */
const ACTION_LABEL: Record<string, [string, string]> = { Remove: ["Delete statement", "删除账单"], Reprocess: ["Reprocess", "重新处理"], Replace: ["Replace original", "替换原账单"] };

/**
 * Shows what removing / reprocessing / replacing a statement would change and asks for confirmation.
 * `impact(statementId, "Remove" | "Reprocess" | "Replace")` resolves true when the user confirms.
 * Removal always requires typing DELETE.
 */
export function useImpact() {
  const confirm = useConfirm();
  const t = useT();
  return useCallback(async (id: number, action: string, opts?: { typeToConfirm?: string }) => {
    const x = await api.get<Impact>(`/api/statements/${id}/impact`);
    const remove = action === "Remove";
    const label = ACTION_LABEL[action] ? t(...ACTION_LABEL[action]) : action;
    const title = remove ? t("Delete this statement?", "删除此账单？")
      : action === "Reprocess" ? t("Reprocess this statement?", "重新处理此账单？")
      : action === "Replace" ? t("Replace the original import?", "替换原导入？")
      : `${label}?`;
    const row = (k: string, v: ReactNode, warn?: boolean) => (
      <div className="contents">
        <dt className="text-fg-3">{k}</dt>
        <dd className={cn("num text-right font-medium", warn ? "text-warning" : "text-fg")}>{v}</dd>
      </div>
    );
    return confirm({
      title, danger: true, confirmLabel: label,
      typeToConfirm: opts?.typeToConfirm ?? (remove ? "DELETE" : undefined),
      body: (
        <div className="space-y-3 break-words">
          <p className="font-medium text-fg sensitive">{x.file_name}</p>
          <p>{remove
            ? t("This removes the statement and its extracted rows. Transactions that came only from this statement are removed too; transactions also found in another statement are kept.",
              "将删除此账单及其提取的行。仅来自此账单的交易也会被删除；同时出现在其他账单中的交易会保留。")
            : t("The file is read again and every section imported from it is replaced. Rows that still match keep your corrections. The figures below are the most that could change before the new rows are matched.",
              "将重新读取文件并替换由它导入的所有部分。仍能匹配的行会保留您的更正。以下数字为匹配新行之前可能发生的最大变动。")}</p>
          <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1.5 rounded-md bg-surface-2 px-3 py-2.5 text-[12.5px]">
            {row(t("Transactions removed", "将删除的交易"), x.transactions_removed)}
            {row(t("…of which you corrected", "…其中您更正过的"), x.user_corrected_removed, x.user_corrected_removed > 0)}
            {row(t("Kept (also in another statement)", "保留（也存在于其他账单）"), x.transactions_kept_other_sources)}
            {row(t("Transfer / refund links affected", "受影响的转账/退款关联"), x.relationships_affected, x.relationships_affected > 0)}
            {row(t("Change to spending", "支出变化"), <Money minor={x.expense_change_minor} sign="always" />)}
            {row(t("Change to income", "收入变化"), <Money minor={x.income_change_minor} sign="always" />)}
          </dl>
          {remove && x.user_corrected_removed > 0 && (
            <p className="text-warning">{t(`Your corrections on ${x.user_corrected_removed} transaction${x.user_corrected_removed === 1 ? "" : "s"} will be lost.`, `您对 ${x.user_corrected_removed} 笔交易的更正将丢失。`)}</p>
          )}
          {remove && <p className="text-[12px] text-fg-3">{t("A local backup snapshot is taken automatically before deleting.", "删除前会自动创建本地备份快照。")}</p>}
        </div>
      ),
    });
  }, [confirm, t]);
}

/* ------------------------------------------------------------------ page */
const PAGE_SIZE = 50;

export default function History() {
  const t = useT();
  const { lang, filters } = useApp();
  const [params, setParams] = useSearchParams();
  const id = Number(params.get("statement") || params.get("id")) || 0;
  const [search, setSearch] = useState("");
  const [account, setAccount] = useState("");
  const [recon, setRecon] = useState("");
  const [status, setStatus] = useState("");
  const [year, setYear] = useState("");
  const [sort, setSort] = useState("period");
  const [limit, setLimit] = useState(PAGE_SIZE);
  const list = useQuery({ queryKey: ["statements"], queryFn: () => api.get<Statement[]>("/api/statements") });

  const openStatement = (sid: number) => {
    const n = new URLSearchParams(params);
    n.delete("id");
    n.set("statement", String(sid));
    setParams(n);
  };
  const closeStatement = () => {
    const n = new URLSearchParams(params);
    n.delete("statement");
    n.delete("id");
    setParams(n, { replace: true });
  };

  const base = useMemo(() => (list.data || []).filter((s) => !filters.accounts.length || (s.account_id !== null && filters.accounts.includes(s.account_id))), [list.data, filters.accounts]);
  const accountOpts: Option[] = useMemo(() => {
    const m = new Map<number, Option>();
    for (const s of base) if (s.account_id !== null && !m.has(s.account_id)) m.set(s.account_id, { value: String(s.account_id), label: s.account || `#${s.account_id}`, hint: s.institution || undefined });
    return [...m.values()];
  }, [base]);
  const years = useMemo(() => [...new Set(base.map((s) => (s.period_end || s.uploaded_at).slice(0, 4)))].sort().reverse(), [base]);
  const issues = (s: Statement) => ["mismatch", "requires_review", "partially_reconciled"].includes(s.reconciliation_status || "");
  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    const out = base.filter((s) =>
      (!account || String(s.account_id) === account)
      && (!recon || (recon === "issues" ? issues(s) : s.reconciliation_status === recon))
      && (!status || s.status === status)
      && (!year || (s.period_end || s.uploaded_at).startsWith(year))
      && (!q || [s.file_name, s.account, s.institution].join(" ").toLowerCase().includes(q)));
    if (sort === "imported") out.sort((a, b) => b.uploaded_at.localeCompare(a.uploaded_at));
    else if (sort === "name") out.sort((a, b) => a.file_name.localeCompare(b.file_name));
    return out;
  }, [base, search, account, recon, status, year, sort]);
  const filtered = !!(search || account || recon || status || year);
  const clear = () => { setSearch(""); setAccount(""); setRecon(""); setStatus(""); setYear(""); };

  const kpi = useMemo(() => ({
    statements: base.length,
    accounts: new Set(base.map((s) => s.account_id).filter(Boolean)).size,
    banks: new Set(base.map((s) => s.institution).filter(Boolean)).size,
    records: base.reduce((n, s) => n + (s.record_count || 0), 0),
    matched: base.reduce((n, s) => n + (s.duplicate_count || 0), 0),
    review: base.filter((s) => s.status === "review").length,
    flagged: base.reduce((n, s) => n + (s.review_count || 0), 0),
    issues: base.filter(issues).length,
  }), [base]);

  return (
    <div>
      <PageHeader title={t("Import History", "导入历史")}
        subtitle={t("Every imported statement, how completely each account is covered, and how well each statement reconciles.", "所有已导入的账单、各账户的覆盖情况以及每份账单的核对结果。")}
        actions={<Button asChild variant="primary"><Link to="/import"><Upload />{t("Import statements", "导入账单")}</Link></Button>} />

      {list.isLoading ? <LoadingBlock h={96} /> : list.data && (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <KpiCard label={t("Statements", "账单")} icon={<Files />} value={<span className="num">{kpi.statements}</span>}
            sub={t(`${kpi.accounts} accounts · ${kpi.banks} banks`, `${kpi.accounts} 个账户 · ${kpi.banks} 家银行`)} />
          <KpiCard label={t("Rows extracted", "提取行数")} icon={<Rows3 />} value={<span className="num">{kpi.records.toLocaleString()}</span>}
            sub={t(`${kpi.matched.toLocaleString()} matched existing transactions`, `${kpi.matched.toLocaleString()} 行匹配到已有交易`)} />
          <KpiCard label={t("Statements to review", "待审核账单")} icon={<ListChecks />} value={<span className={cn("num", kpi.review > 0 && "text-warning")}>{kpi.review}</span>}
            sub={t(`${kpi.flagged} flagged rows`, `${kpi.flagged} 行被标记`)} onClick={() => { clear(); setStatus("review"); }}
            hint={t("Statements with open review items. Click to filter the list.", "存在待审核项目的账单。点击可筛选列表。")} />
          <KpiCard label={t("Reconciliation issues", "核对问题")} icon={<Scale />} value={<span className={cn("num", kpi.issues > 0 && "text-danger")}>{kpi.issues}</span>}
            sub={kpi.issues ? t("Mismatched or partly verified", "余额不符或仅部分核实") : t("All statements reconcile", "所有账单核对一致")} onClick={() => { clear(); setRecon("issues"); }}
            hint={t("Statements whose transactions don't fully add up to the printed balances. Click to filter.", "交易合计与账单余额不完全一致的账单。点击可筛选。")} />
        </div>
      )}

      <CoverageCard statements={base} onOpen={openStatement} />

      <div className="mb-2 mt-6 flex items-center justify-between gap-2">
        <h2 className="text-[13px] font-semibold text-fg-3">{t("Statements", "账单")}</h2>
        {filters.accounts.length > 0 && <span className="text-[12px] text-fg-3">{t("Limited to the accounts chosen in the top bar", "仅显示顶部栏所选账户")}</span>}
      </div>
      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center gap-2 border-b border-border p-3">
          <SearchInput className="w-full sm:w-[240px]" value={search} onChange={(v) => { setSearch(v); setLimit(PAGE_SIZE); }} placeholder={t("File, account or bank", "文件、账户或银行")} />
          <Combobox size="sm" className="w-full sm:w-[200px]" value={account} onChange={(v: string) => { setAccount(v === account ? "" : v); setLimit(PAGE_SIZE); }}
            options={accountOpts} placeholder={t("All accounts", "全部账户")} ariaLabel={t("Account", "账户")} />
          <Select size="sm" className="w-[calc(50%-4px)] sm:w-[180px]" value={recon} onChange={(v) => { setRecon(v); setLimit(PAGE_SIZE); }} allowEmpty emptyLabel={t("Any reconciliation", "全部核对状态")}
            placeholder={t("Any reconciliation", "全部核对状态")} ariaLabel={t("Reconciliation", "核对状态")} options={[
              { value: "issues", label: t("Any issue", "存在问题") },
              ...["reconciled", "partially_reconciled", "mismatch", "requires_review", "unavailable"].map((k) => ({ value: k, label: lbl(RECON, k, t) })),
            ]} />
          <Select size="sm" className="w-[calc(50%-4px)] sm:w-[150px]" value={status} onChange={(v) => { setStatus(v); setLimit(PAGE_SIZE); }} allowEmpty emptyLabel={t("Any status", "全部状态")}
            placeholder={t("Any status", "全部状态")} ariaLabel={t("Status", "状态")} options={Object.keys(STATUS).map((k) => ({ value: k, label: lbl(STATUS, k, t) }))} />
          {years.length > 1 && (
            <Select size="sm" className="w-[calc(50%-4px)] sm:w-[110px]" value={year} onChange={(v) => { setYear(v); setLimit(PAGE_SIZE); }} allowEmpty emptyLabel={t("Any year", "全部年份")}
              placeholder={t("Any year", "全部年份")} ariaLabel={t("Year", "年份")} options={years.map((y) => ({ value: y, label: y }))} />
          )}
          <Select size="sm" className="w-[calc(50%-4px)] sm:ml-auto sm:w-[170px]" value={sort} onChange={setSort} ariaLabel={t("Sort", "排序")} options={[
            { value: "period", label: t("Newest period first", "按账单期间（新→旧）") },
            { value: "imported", label: t("Recently imported", "按导入时间（新→旧）") },
            { value: "name", label: t("File name (A–Z)", "按文件名（A–Z）") },
          ]} />
          {filtered && <Button size="sm" variant="link" onClick={clear}>{t("Clear filters", "清除筛选")}</Button>}
        </div>
        {list.error ? <ErrorState error={list.error} onRetry={() => list.refetch()} />
          : list.isLoading ? <div className="space-y-2 p-3">{Array.from({ length: 6 }).map((_, i) => <Skeleton key={i} className="h-11" />)}</div>
          : !base.length ? (
            <EmptyState icon={<FileText />} title={filters.accounts.length ? t("No statements for the selected accounts", "所选账户暂无账单") : t("No statements imported yet", "尚未导入任何账单")}
              body={t("Import bank or card statements and they'll be listed here with their reconciliation results.", "导入银行或信用卡账单后，会在此列出并显示核对结果。")}
              action={<Button asChild variant="primary" size="sm"><Link to="/import"><Upload />{t("Import statements", "导入账单")}</Link></Button>} />
          ) : !rows.length ? (
            <EmptyState compact title={t("No statements match these filters", "没有符合筛选条件的账单")} action={<Button size="sm" variant="outline" onClick={clear}>{t("Clear filters", "清除筛选")}</Button>} />
          ) : (
            <>
              <div className="overflow-x-auto">
                <table className="data-table w-full min-w-[920px] text-[13px]">
                  <thead>
                    <tr>
                      <th className="text-left">{t("File", "文件")}</th>
                      <th className="text-left">{t("Bank / account", "银行 / 账户")}</th>
                      <th className="text-left">{t("Period", "账单期间")}</th>
                      <th className="text-right">{t("Rows", "行数")}</th>
                      <th className="text-left">{t("Reconciliation", "核对")}</th>
                      <th className="text-left">{t("Imported", "导入时间")}</th>
                      <th className="text-left">{t("Status", "状态")}</th>
                      <th className="w-8"><span className="sr-only">{t("Open", "打开")}</span></th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.slice(0, limit).map((s) => {
                      const Icon = fileIcon(s.file_kind);
                      const days = daysBetween(s.period_start, s.period_end);
                      return (
                        <tr key={s.id} tabIndex={0} onClick={() => openStatement(s.id)} onKeyDown={(e) => { if (e.key === "Enter") openStatement(s.id); }}
                          className={cn("cursor-pointer outline-none focus-visible:bg-surface-2", id === s.id && "bg-primary-soft/40")}>
                          <td className="max-w-[300px]">
                            <span className="flex min-w-0 items-center gap-2.5">
                              <Icon className="size-4 shrink-0 text-fg-3" aria-hidden />
                              <span className="min-w-0">
                                <span className="block truncate font-medium text-fg sensitive" title={s.file_name}>{s.file_name}</span>
                                <span className="flex items-center gap-1.5 text-[11.5px] text-fg-3">
                                  {lbl(STMT_TYPE, s.statement_type, t)} · {s.file_kind.toUpperCase()}
                                  {s.password_protected && <KeyRound className="size-3" aria-label={t("Password protected", "受密码保护")} />}
                                  {s.warnings.length > 0 && <Tip content={t(`${s.warnings.length} warning(s)`, `${s.warnings.length} 条警告`)}><AlertTriangle className="size-3 text-warning" aria-label={t("Has warnings", "有警告")} /></Tip>}
                                </span>
                              </span>
                            </span>
                          </td>
                          <td className="max-w-[220px]">
                            <span className="block truncate text-fg-2">{s.institution || "—"}</span>
                            <span className="block truncate text-[11.5px] text-fg-3 sensitive">{s.account || t("No account", "无账户")}</span>
                          </td>
                          <td className="whitespace-nowrap">
                            <span className="block text-fg-2">{s.period_start ? `${fmtDate(s.period_start, lang, false)} – ${fmtDate(s.period_end, lang)}` : "—"}</span>
                            {days !== null && <span className="block text-[11.5px] text-fg-3">{t(`${days} days`, `${days} 天`)}</span>}
                          </td>
                          <td className="whitespace-nowrap text-right">
                            <span className="num block text-fg">{s.record_count}</span>
                            <span className="block text-[11.5px] text-fg-3">
                              {t(`${s.duplicate_count} matched`, `${s.duplicate_count} 已匹配`)}{s.review_count > 0 && <> · <span className="text-warning">{t(`${s.review_count} flagged`, `${s.review_count} 待审`)}</span></>}
                            </span>
                          </td>
                          <td><Badge tone={tone(RECON, s.reconciliation_status)}>{lbl(RECON, s.reconciliation_status || "unavailable", t)}</Badge></td>
                          <td className="whitespace-nowrap text-[12.5px] text-fg-2">{fmtDate(s.uploaded_at, lang)}</td>
                          <td><Badge tone={tone(STATUS, s.status)}>{lbl(STATUS, s.status, t)}</Badge></td>
                          <td className="text-fg-3"><ChevronRight className="size-4" /></td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-2 text-[12px] text-fg-3">
                <span>{t(`Showing ${Math.min(limit, rows.length)} of ${rows.length}`, `显示 ${Math.min(limit, rows.length)} / ${rows.length}`)}{rows.length !== base.length && t(` (filtered from ${base.length})`, `（共 ${base.length}）`)}</span>
                {rows.length > limit && <Button size="sm" variant="outline" onClick={() => setLimit((n) => n + PAGE_SIZE)}>{t(`Show ${Math.min(PAGE_SIZE, rows.length - limit)} more`, `再显示 ${Math.min(PAGE_SIZE, rows.length - limit)} 条`)}</Button>}
              </div>
            </>
          )}
      </Card>

      <StatementSheet id={id} onClose={closeStatement} />
    </div>
  );
}

/* ------------------------------------------------------------------ coverage */
function CoverageCard({ statements, onOpen }: { statements: Statement[]; onOpen: (id: number) => void }) {
  const t = useT();
  const { lang, filters } = useApp();
  const navigate = useNavigate();
  const ref = useReference().data;
  const [span, setSpan] = useState<"6" | "12" | "24">("12");
  const [showAll, setShowAll] = useState(false);
  const [sel, setSel] = useState<{ account: number; month: string } | null>(null);
  const endD = parseISO(filters.end);
  const start = isoDate(new Date(endD.getFullYear(), endD.getMonth() - (Number(span) - 1), 1));
  const q = useQuery({ queryKey: ["coverage", start, filters.end], queryFn: () => api.get<Coverage>("/api/coverage", { start, end: filters.end }) });
  const typeLabel = (k: string) => (lang === "zh" && ACCOUNT_TYPE_ZH[k]) || ref?.account_types.find((a) => a.key === k)?.label || humanize(k);
  const byId = useMemo(() => new Map(statements.map((s) => [s.id, s])), [statements]);

  const data = q.data;
  const scoped = (data?.rows || []).filter((r) => !filters.accounts.length || filters.accounts.includes(r.account_id));
  const tracked = (r: CovRow) => r.cells.some((c) => !["not_applicable", "future"].includes(c.status));
  const rows = showAll ? scoped : scoped.filter(tracked);
  const hidden = scoped.length - scoped.filter(tracked).length;
  const counts: Record<string, number> = {};
  for (const r of rows) for (const c of r.cells) counts[c.status] = (counts[c.status] || 0) + 1;
  const selRow = sel ? rows.find((r) => r.account_id === sel.account) : undefined;
  const selCell = selRow?.cells.find((c) => c.month === sel?.month);

  const cellText = (c: CovCell) => {
    if (c.status === "complete") return <Check className="size-3.5" strokeWidth={2.5} />;
    if (c.status === "issue") return <AlertTriangle className="size-3.5" />;
    if (c.status === "partial") return <span className="num">{c.covered_days}/{c.days}</span>;
    if (c.status === "missing") return <span aria-hidden>—</span>;
    if (c.status === "not_applicable") return <span aria-hidden>·</span>;
    return null;
  };
  const cellTip = (r: CovRow, c: CovCell) => (
    <span className="block">
      <b>{r.account}</b> · {fmtMonth(c.month, lang)}<br />
      {lbl(COVER as any, c.status, t) === humanize(c.status) && COVER[c.status] ? t(COVER[c.status].en, COVER[c.status].zh) : COVER[c.status] ? t(COVER[c.status].en, COVER[c.status].zh) : humanize(c.status)}
      {!["not_applicable", "future"].includes(c.status) && <> · {t(`${c.covered_days} of ${c.days} days covered`, `覆盖 ${c.covered_days}/${c.days} 天`)}</>}
      {c.overlap_days > 0 && <><br />{t(`${c.overlap_days} overlapping days (matched, not duplicated)`, `${c.overlap_days} 天重叠（已匹配，未重复计入）`)}</>}
    </span>
  );

  return (
    <Card className="mt-4">
      <CardHeader title={t("Statement coverage", "账单覆盖范围")}
        subtitle={t(`Days covered by imported statements, per account and month, through ${fmtMonth(filters.end.slice(0, 7), "en")}`, `截至 ${fmtMonth(filters.end.slice(0, 7), "zh")}，各账户每月被已导入账单覆盖的天数`)}
        actions={<Segmented size="xs" value={span} onChange={(v) => { setSpan(v); setSel(null); }} options={[
          { value: "6", label: t("6 mo", "6 个月") }, { value: "12", label: t("12 mo", "12 个月") }, { value: "24", label: t("24 mo", "24 个月") },
        ]} />} />
      <div className="px-4 pb-4">
        {q.error ? <ErrorState error={q.error} onRetry={() => q.refetch()} />
          : !data ? <LoadingBlock h={220} />
          : !scoped.length ? (
            <EmptyState compact icon={<Landmark />} title={t("No accounts to show", "暂无账户")} body={t("Accounts appear here once you add them or import a statement.", "添加账户或导入账单后会显示在这里。")}
              action={<Button size="sm" variant="primary" asChild><Link to="/import">{t("Import statements", "导入账单")}</Link></Button>} />
          ) : (
            <>
              <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-[12px] text-fg-2">
                {(["complete", "partial", "issue", "missing", "not_applicable"] as const).map((k) => (
                  <span key={k} className="inline-flex items-center gap-1.5">
                    <span className={cn("flex h-4 w-6 items-center justify-center rounded-[4px] text-[10px]", COVER[k].cls)}>{k === "complete" ? <Check className="size-3" strokeWidth={2.5} /> : k === "issue" ? <AlertTriangle className="size-3" /> : k === "partial" ? "½" : k === "missing" ? "—" : "·"}</span>
                    {t(COVER[k].en, COVER[k].zh)}{counts[k] ? <span className="num text-fg-3">{counts[k]}</span> : null}
                  </span>
                ))}
                <span className="inline-flex items-center gap-1.5"><span className="size-1.5 rounded-full bg-info" />{t("Overlapping statements", "账单期间重叠")}</span>
                {hidden > 0 && (
                  <label className="ml-auto inline-flex cursor-pointer items-center gap-2">
                    <Switch checked={showAll} onChange={setShowAll} label={t("Show accounts without statements", "显示无账单的账户")} />
                    {t(`Show ${hidden} untracked account${hidden === 1 ? "" : "s"}`, `显示 ${hidden} 个无账单账户`)}
                  </label>
                )}
              </div>
              {!rows.length ? <p className="py-6 text-center text-[13px] text-fg-3">{t("None of these accounts use statements.", "这些账户均不使用账单。")}</p> : (
                <div className="overflow-x-auto rounded-md border border-border">
                  <table className="w-max min-w-full border-separate border-spacing-0 text-[12px]">
                    <thead>
                      <tr>
                        <th scope="col" className="sticky left-0 z-[2] min-w-[170px] max-w-[220px] border-b border-border bg-surface-2 px-3 py-1.5 text-left font-medium text-fg-3">{t("Account", "账户")}</th>
                        {data.months.map((m, i) => {
                          const [y, mo] = m.split("-");
                          return (
                            <th key={m} scope="col" className="border-b border-border bg-surface-2 px-0.5 py-1.5 text-center font-medium text-fg-3">
                              <span className="block">{lang === "zh" ? `${Number(mo)}月` : fmtMonth(m, "en", true).split(" ")[0]}</span>
                              <span className={cn("block text-[10px] font-normal", !(i === 0 || mo === "01") && "invisible")}>{y}</span>
                            </th>
                          );
                        })}
                        <th scope="col" className="border-b border-border bg-surface-2 px-3 py-1.5 text-right font-medium text-fg-3">{t("Complete", "完整")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((r) => {
                        const applicable = r.cells.filter((c) => !["not_applicable", "future"].includes(c.status));
                        const done = applicable.filter((c) => c.status === "complete").length;
                        return (
                          <tr key={r.account_id}>
                            <th scope="row" className="sticky left-0 z-[1] max-w-[220px] border-b border-border bg-surface px-3 py-1 text-left font-normal">
                              <span className="block truncate text-[12.5px] font-medium text-fg sensitive" title={r.account}>{r.account}</span>
                              <span className="block truncate text-[11px] text-fg-3">{typeLabel(r.type)}</span>
                            </th>
                            {r.cells.map((c) => {
                              const active = sel?.account === r.account_id && sel.month === c.month;
                              const inert = c.status === "future";
                              return (
                                <td key={c.month} className="border-b border-border px-0.5 py-1">
                                  <Tip content={cellTip(r, c)}>
                                    <button type="button" disabled={inert} onClick={() => setSel(active ? null : { account: r.account_id, month: c.month })}
                                      aria-label={`${r.account} ${fmtMonth(c.month, lang)}: ${COVER[c.status] ? t(COVER[c.status].en, COVER[c.status].zh) : c.status}`} aria-pressed={active}
                                      className={cn("relative flex h-7 w-full min-w-[46px] items-center justify-center rounded-[5px] text-[11px] font-medium transition-shadow",
                                        COVER[c.status]?.cls, active && "ring-2 ring-primary ring-offset-1 ring-offset-surface", !inert && "hover:ring-1 hover:ring-border-strong")}>
                                      {cellText(c)}
                                      {c.overlap_days > 0 && <span className="absolute right-0.5 top-0.5 size-1.5 rounded-full bg-info" aria-hidden />}
                                    </button>
                                  </Tip>
                                </td>
                              );
                            })}
                            <td className="whitespace-nowrap border-b border-border px-3 py-1 text-right">
                              {applicable.length ? (
                                <span className={cn("num text-[12px]", done === applicable.length ? "text-positive" : "text-fg-2")}>{done}/{applicable.length}</span>
                              ) : <span className="text-fg-3">—</span>}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
              {selRow && selCell && (
                <div className="mt-3 flex flex-col gap-2 rounded-md border border-border bg-surface-2 px-3 py-2.5 sm:flex-row sm:items-center" role="status">
                  <div className="min-w-0 flex-1">
                    <p className="text-[13px] font-medium text-fg"><span className="sensitive">{selRow.account}</span> · {fmtMonth(selCell.month, lang)}</p>
                    <p className="text-[12px] text-fg-3">
                      {COVER[selCell.status] ? t(COVER[selCell.status].en, COVER[selCell.status].zh) : humanize(selCell.status)}
                      {!["not_applicable", "future"].includes(selCell.status) && ` · ${t(`${selCell.covered_days} of ${selCell.days} days covered`, `覆盖 ${selCell.covered_days}/${selCell.days} 天`)}`}
                      {selCell.overlap_days > 0 && ` · ${t(`${selCell.overlap_days} overlapping days`, `${selCell.overlap_days} 天重叠`)}`}
                      {selCell.status === "not_applicable" && ` · ${t("Before statements start for this account, or it doesn't use statements.", "早于该账户的首份账单，或该账户不使用账单。")}`}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {selCell.statement_ids.map((sid) => {
                      const s = byId.get(sid);
                      return (
                        <Button key={sid} size="sm" variant="outline" onClick={() => onOpen(sid)} className="max-w-full">
                          <FileText /><span className="max-w-[220px] truncate sensitive">{s ? `${fmtDate(s.period_start, lang, false)} – ${fmtDate(s.period_end, lang, false)}` : t(`Statement #${sid}`, `账单 #${sid}`)}</span>
                        </Button>
                      );
                    })}
                    {(selCell.status === "missing" || selCell.status === "partial") && (
                      <Button size="sm" variant="soft" onClick={() => navigate("/import")}><Upload />{t("Import the missing statement", "导入缺失的账单")}</Button>
                    )}
                  </div>
                </div>
              )}
            </>
          )}
      </div>
    </Card>
  );
}

/* ------------------------------------------------------------------ statement detail */
function StatementSheet({ id, onClose }: { id: number; onClose: () => void }) {
  const t = useT();
  return (
    <Sheet open={!!id} onOpenChange={(o) => !o && onClose()} width={880} title={t("Statement details", "账单详情")}
      description={t("Source records, reconciliation and the original pages.", "原始记录、核对结果及原始页面。")}>
      {!!id && <StatementBody key={id} id={id} onClose={onClose} />}
    </Sheet>
  );
}

function StatementBody({ id, onClose }: { id: number; onClose: () => void }) {
  const t = useT();
  const { lang } = useApp();
  const navigate = useNavigate();
  const refresh = useInvalidateAll();
  const impact = useImpact();
  const url = `/api/statements/${id}`;
  const detail = useQuery({ queryKey: ["statement", id], queryFn: () => api.get<StatementDetail>(url) });
  const [tab, setTab] = useState("overview");
  const [txn, setTxn] = useState<number | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const d = detail.data;

  if (detail.error) return <ErrorState error={detail.error} onRetry={() => detail.refetch()} />;
  if (!d) return <div className="space-y-3"><Skeleton className="h-16" /><Skeleton className="h-9" /><LoadingBlock h={320} /></div>;

  const rec = d.reconciliation;
  const Icon = fileIcon(d.file_kind);
  const issuesCount = d.records.filter((r) => r.validation && r.validation !== "valid").length;

  const act = async (action: "Remove" | "Reprocess") => {
    setBusy(action);
    try {
      if (!(await impact(id, action))) return;
      if (action === "Remove") {
        const r = await api.del<{ removed_ids?: number[] }>(url);
        toast.success(t(`Statement deleted · ${r.removed_ids?.length ?? 0} transactions removed`, `账单已删除 · 删除了 ${r.removed_ids?.length ?? 0} 笔交易`));
        onClose();
      } else {
        await api.post(url + "/reprocess");
        toast.success(t("Reprocessing queued — follow its progress on the Import page", "已加入重新处理队列 — 可在导入页面查看进度"));
        navigate("/import");
      }
      await refresh();
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusy(null);
    }
  };
  const downloadOriginal = async () => {
    setBusy("download");
    try {
      await download("GET", url + "/original", undefined, d.file_name);
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-start gap-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-md bg-surface-3 text-fg-3"><Icon className="size-5" /></span>
        <div className="min-w-0 flex-1">
          <p className="break-all text-[14px] font-semibold text-fg sensitive">{d.file_name}</p>
          <p className="mt-0.5 text-[12.5px] text-fg-3">
            {[d.institution, d.account ? <span key="a" className="sensitive">{d.account}</span> : null, lbl(STMT_TYPE, d.statement_type, t)].filter(Boolean).map((x, i) => <span key={i}>{i > 0 && " · "}{x}</span>)}
          </p>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            <Badge tone={tone(STATUS, d.status)}>{lbl(STATUS, d.status, t)}</Badge>
            <Badge tone={tone(RECON, rec?.status || d.reconciliation_status)}>{lbl(RECON, rec?.status || d.reconciliation_status || "unavailable", t)}</Badge>
            {d.password_protected && <Badge tone="neutral"><KeyRound className="size-3" />{t("Password protected", "受密码保护")}</Badge>}
            {d.warnings.length > 0 && <Badge tone="warning"><AlertTriangle className="size-3" />{t(`${d.warnings.length} warning${d.warnings.length === 1 ? "" : "s"}`, `${d.warnings.length} 条警告`)}</Badge>}
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {d.open_reviews > 0 ? (
          <Button size="sm" variant="soft" asChild><Link to={`/review?statement_id=${id}`}><ListChecks />{t(`Review ${d.open_reviews} open item${d.open_reviews === 1 ? "" : "s"}`, `审核 ${d.open_reviews} 个待处理项`)}</Link></Button>
        ) : <span className="inline-flex items-center gap-1.5 text-[12.5px] text-fg-3"><CheckCircle2 className="size-4 text-positive" />{t("No open reviews", "无待审核项")}</span>}
        <Button size="sm" variant="outline" asChild><Link to={`/transactions?statement_id=${id}`}><ExternalLink />{t("View transactions", "查看交易")}</Link></Button>
        <div className="flex flex-wrap items-center gap-2 sm:ml-auto">
          {d.original_stored && <Button size="sm" variant="outline" loading={busy === "download"} onClick={downloadOriginal}><Download />{t("Original file", "原始文件")}</Button>}
          {d.original_stored && <Button size="sm" variant="outline" loading={busy === "Reprocess"} disabled={!!busy} onClick={() => void act("Reprocess")}><RefreshCw />{t("Reprocess", "重新处理")}</Button>}
          <Menu label={t("More", "更多")} trigger={<Button size="icon-sm" variant="ghost" aria-label={t("More actions", "更多操作")}><Ellipsis /></Button>} items={[
            { label: t("Export extracted rows (JSON)", "导出提取的行（JSON）"), icon: <Download />, onSelect: () => saveJson(d.records, `records-${id}`) },
            { label: t("Export reconciliation (JSON)", "导出核对结果（JSON）"), icon: <Download />, disabled: !rec, onSelect: () => rec && saveJson(rec, `reconciliation-${id}`) },
            { separator: true, label: "" },
            { label: t("Delete statement…", "删除账单…"), icon: <Trash2 />, danger: true, disabled: !!busy, onSelect: () => void act("Remove") },
          ]} />
        </div>
      </div>
      {!d.original_stored && (
        <p className="text-[12px] text-fg-3">{t("The original file wasn't kept (retention setting), so it can't be downloaded, previewed or reprocessed. Upload it again to reprocess.", "根据保留设置未保存原始文件，因此无法下载、预览或重新处理。如需重新处理，请重新上传。")}</p>
      )}

      <Tabs value={tab} onChange={setTab} tabs={[
        { value: "overview", label: t("Overview", "概览") },
        { value: "records", label: t("Rows", "提取的行"), count: d.records.length },
        { value: "recon", label: <>{t("Reconciliation", "核对")}{rec && !["reconciled"].includes(rec.status) && <span className="size-1.5 rounded-full bg-warning" />}</> },
        { value: "pages", label: t("Pages", "页面"), count: d.pages.length || d.page_count || undefined },
      ]}>
        <TabPanel value="overview" className="pt-4 outline-none"><Overview d={d} /></TabPanel>
        <TabPanel value="records" className="pt-4 outline-none"><Records d={d} issues={issuesCount} onOpen={setTxn} /></TabPanel>
        <TabPanel value="recon" className="pt-4 outline-none"><Reconciliation d={d} /></TabPanel>
        <TabPanel value="pages" className="pt-4 outline-none"><Pages d={d} /></TabPanel>
      </Tabs>

      <div className="flex justify-end border-t border-border pt-3">
        <Button size="sm" variant="danger-outline" loading={busy === "Remove"} disabled={!!busy} onClick={() => void act("Remove")}><Trash2 />{t("Delete statement", "删除账单")}</Button>
      </div>
      <TransactionDrawer id={txn} onClose={() => setTxn(null)} />
      {lang === "zh" && null}
    </div>
  );
}

function Tile({ label, minor, currency, emphasis, warn }: { label: string; minor: number | null | undefined; currency: string; emphasis?: boolean; warn?: boolean }) {
  return (
    <div className="min-w-0 rounded-md border border-border px-3 py-2">
      <p className="truncate text-[11.5px] text-fg-3">{label}</p>
      <Money minor={minor} currency={currency} className={cn("mt-0.5 block text-[15px] font-semibold", warn ? "text-danger" : emphasis ? "text-fg" : "text-fg")} />
    </div>
  );
}

function Fact({ k, children }: { k: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 border-b border-border py-1.5 text-[13px] last:border-0">
      <dt className="shrink-0 text-fg-3">{k}</dt>
      <dd className="min-w-0 text-right text-fg">{children}</dd>
    </div>
  );
}

function Overview({ d }: { d: StatementDetail }) {
  const t = useT();
  const { lang } = useApp();
  const rec = d.reconciliation;
  const days = daysBetween(d.period_start, d.period_end);
  const diff = rec?.difference_minor;
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
        <Tile label={t("Opening balance", "期初余额")} minor={d.opening_balance_minor} currency={d.currency} />
        <Tile label={t("Credits (money in)", "贷方（流入）")} minor={d.total_credits_minor} currency={d.currency} />
        <Tile label={t("Debits (money out)", "借方（流出）")} minor={d.total_debits_minor} currency={d.currency} />
        <Tile label={t("Closing balance", "期末余额")} minor={d.closing_balance_minor} currency={d.currency} emphasis />
        <Tile label={t("Calculated closing", "计算的期末余额")} minor={rec?.calculated_closing_minor} currency={d.currency} />
        <Tile label={t("Difference", "差额")} minor={diff} currency={d.currency} warn={!!diff} />
      </div>
      {d.warnings.length > 0 && (
        <div className="space-y-1.5 rounded-md border border-warning/30 bg-warning-soft px-3 py-2.5">
          {d.warnings.map((w, i) => (
            <p key={i} className="flex items-start gap-2 text-[12.5px] text-warning"><AlertTriangle className="mt-0.5 size-3.5 shrink-0" /><span className="break-words">{typeof w === "string" ? w : JSON.stringify(w)}</span></p>
          ))}
        </div>
      )}
      <dl className="grid gap-x-8 sm:grid-cols-2">
        <div>
          <Fact k={t("Account", "账户")}><span className="sensitive">{d.account || "—"}</span></Fact>
          <Fact k={t("Bank", "银行")}>{d.institution || "—"}</Fact>
          <Fact k={t("Statement type", "账单类型")}>{lbl(STMT_TYPE, d.statement_type, t)}</Fact>
          <Fact k={t("Period", "账单期间")}>{d.period_start ? `${fmtDate(d.period_start, lang)} – ${fmtDate(d.period_end, lang)}` : "—"}{days !== null && <span className="text-fg-3"> · {t(`${days} days`, `${days} 天`)}</span>}</Fact>
          <Fact k={t("Currency", "币种")}>{d.currency}</Fact>
          <Fact k={t("Rows extracted", "提取行数")}><span className="num">{d.record_count}</span></Fact>
          <Fact k={t("Matched existing", "匹配已有交易")}><span className="num">{d.duplicate_count}</span></Fact>
        </div>
        <div>
          <Fact k={t("Flagged for review", "标记待审核")}><span className={cn("num", d.review_count > 0 && "text-warning")}>{d.review_count}</span></Fact>
          <Fact k={t("Read using", "读取方式")}>{lbl(METHOD, d.extraction_method, t)}</Fact>
          <Fact k={t("Parser", "解析器")}><span className="break-all">{d.parser || "—"}{d.parser_version ? ` ${d.parser_version}` : ""}</span></Fact>
          <Fact k={t("Pages", "页数")}>{d.page_count ?? (d.pages.length || "—")}</Fact>
          <Fact k={t("Imported", "导入时间")}>{fmtDateTime(d.uploaded_at, lang)}</Fact>
          <Fact k={t("Finalised", "完成入库")}>{fmtDateTime(d.finalised_at, lang)}</Fact>
          <Fact k={t("Original file", "原始文件")}>{d.original_stored ? t("Kept, encrypted", "已加密保存") : t("Not kept", "未保存")}</Fact>
        </div>
      </dl>
    </div>
  );
}

function Records({ d, issues, onOpen }: { d: StatementDetail; issues: number; onOpen: (id: number) => void }) {
  const t = useT();
  const { lang } = useApp();
  const [f, setF] = useState<"all" | "issues" | "new" | "matched">(issues ? "issues" : "all");
  const [limit, setLimit] = useState(200);
  const newN = d.records.filter((r) => r.match === "new").length;
  const rows = d.records.filter((r) => f === "all" || (f === "issues" ? r.validation && r.validation !== "valid" : f === "new" ? r.match === "new" : r.match && r.match !== "new"));
  if (!d.records.length) return <EmptyState compact icon={<Rows3 />} title={t("No rows were extracted", "未提取到任何行")} body={t("This statement had no transactions for the period, or nothing could be read.", "此账单在该期间没有交易，或未能读取任何内容。")} />;
  return (
    <div className="space-y-3">
      <div className="max-w-full overflow-x-auto">
        <Segmented value={f} onChange={(v) => { setF(v); setLimit(200); }} options={[
          { value: "all", label: <>{t("All", "全部")} <span className="num text-fg-3">{d.records.length}</span></> },
          { value: "issues", label: <>{t("Need checking", "需检查")} <span className="num text-fg-3">{issues}</span></> },
          { value: "new", label: <>{t("New", "新增")} <span className="num text-fg-3">{newN}</span></> },
          { value: "matched", label: <>{t("Already present", "已存在")} <span className="num text-fg-3">{d.records.length - newN}</span></> },
        ]} />
      </div>
      {!rows.length ? <p className="py-6 text-center text-[13px] text-fg-3">{t("No rows in this view.", "此视图中没有行。")}</p> : (
        <div className="overflow-x-auto rounded-md border border-border">
          <table className="data-table w-full min-w-[680px] text-[12.5px]">
            <thead>
              <tr>
                <th className="w-12 text-right">#</th>
                <th className="text-left">{t("Date", "日期")}</th>
                <th className="text-left">{t("Description", "描述")}</th>
                <th className="text-right">{t("Amount", "金额")}</th>
                <th className="text-right">{t("Balance", "余额")}</th>
                <th className="text-left">{t("Check", "检查")}</th>
                <th className="text-left">{t("Result", "结果")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, limit).map((r) => (
                <tr key={r.id} onClick={() => r.transaction_id && onOpen(r.transaction_id)} tabIndex={r.transaction_id ? 0 : -1}
                  onKeyDown={(e) => { if (e.key === "Enter" && r.transaction_id) onOpen(r.transaction_id); }}
                  className={cn(r.transaction_id ? "cursor-pointer" : "opacity-80")} title={r.transaction_id ? t("Open transaction", "打开交易") : undefined}>
                  <td className="num text-right text-fg-3">{r.row}{r.page ? <span className="block text-[10.5px]">p.{r.page}</span> : null}</td>
                  <td className="whitespace-nowrap text-fg-2">{r.date ? fmtDate(r.date, lang) : <span className="text-danger sensitive">{r.raw_date || t("Missing", "缺失")}</span>}</td>
                  <td className="max-w-[300px]">
                    <span className="block break-words text-fg sensitive">{r.description || "—"}</span>
                    {r.notes?.length ? <span className="block text-[11px] text-warning">{r.notes.join("; ")}</span> : null}
                    {r.confidence !== null && r.confidence < 0.95 && <span className="block text-[11px] text-fg-3">{t(`Read confidence ${Math.round(r.confidence * 100)}%`, `识别置信度 ${Math.round(r.confidence * 100)}%`)}</span>}
                  </td>
                  <td className="whitespace-nowrap text-right">{r.amount_minor !== null ? <Money minor={r.amount_minor} currency={d.currency} tone="auto" /> : <span className="text-danger sensitive">{r.raw_amount || t("Missing", "缺失")}</span>}</td>
                  <td className="whitespace-nowrap text-right text-fg-2"><Money minor={r.balance_minor} currency={d.currency} tone="muted" /></td>
                  <td><Badge tone={tone(VALID, r.validation)}>{lbl(VALID, r.validation, t)}</Badge></td>
                  <td className="whitespace-nowrap text-[12px] text-fg-2">{r.match ? lbl(MATCH, r.match, t) : r.transaction_id ? "—" : <span className="text-fg-3">{t("Not imported", "未导入")}</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {rows.length > limit && <div className="text-center"><Button size="sm" variant="outline" onClick={() => setLimit((n) => n + 200)}>{t(`Show more (${rows.length - limit} left)`, `显示更多（剩余 ${rows.length - limit}）`)}</Button></div>}
      <p className="text-[11.5px] text-fg-3">{t("Click a row to open the transaction it created or matched.", "点击某行可打开其创建或匹配的交易。")}</p>
    </div>
  );
}

function Reconciliation({ d }: { d: StatementDetail }) {
  const t = useT();
  const rec = d.reconciliation;
  if (!rec) return <EmptyState compact icon={<Scale />} title={t("No reconciliation recorded", "没有核对记录")} body={t("This statement was imported without a balance check.", "此账单导入时未进行余额核对。")} />;
  const det = rec.details || {};
  const cur = d.currency;
  const m = (v: unknown) => toMinorStr(v, cur);
  const help = RECON_HELP[rec.status];
  const checks: any[] = Array.isArray(det.checks) ? det.checks : [];
  const causes: string[] = Array.isArray(det.possible_causes) ? det.possible_causes : [];
  const missing: string[] = Array.isArray(det.missing) ? det.missing : [];
  const card = d.statement_type === "credit_card";
  const MISSING_ZH: Record<string, string> = { "opening balance": "期初余额", "closing balance": "期末余额" };
  const { lang } = useApp();
  return (
    <div className="space-y-4">
      <div className={cn("flex items-start gap-3 rounded-md border px-3 py-2.5",
        rec.status === "reconciled" ? "border-positive/25 bg-success-soft" : rec.status === "mismatch" ? "border-danger/30 bg-danger-soft" : "border-warning/30 bg-warning-soft")}>
        {rec.status === "reconciled" ? <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-positive" /> : rec.status === "mismatch" ? <XCircle className="mt-0.5 size-4 shrink-0 text-danger" /> : <FileWarning className="mt-0.5 size-4 shrink-0 text-warning" />}
        <div className="min-w-0 text-[13px]">
          <p className="font-semibold text-fg">{lbl(RECON, rec.status, t)}</p>
          {help && <p className="mt-0.5 text-fg-2">{t(...help)}</p>}
        </div>
      </div>

      {det.calculated_closing !== undefined && (
        <section>
          <h3 className="mb-2 text-[12px] font-semibold text-fg-3">{t("Balance equation", "余额等式")}</h3>
          <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1 rounded-md border border-border px-3 py-2.5 text-[13px]">
            <span className="text-fg-2">{card ? t("Previous balance", "上期余额") : t("Opening balance", "期初余额")}</span><Money className="text-right" minor={m(det.source_opening)} currency={cur} />
            <span className="text-fg-2">+ {card ? t("Payments and credits", "还款及退款") : t("Credits", "贷方合计")}</span><Money className="text-right" minor={m(det.credits)} currency={cur} />
            <span className="text-fg-2">− {card ? t("Purchases and charges", "消费及费用") : t("Debits", "借方合计")}</span><Money className="text-right" minor={m(det.debits)} currency={cur} />
            <span className="border-t border-border pt-1 font-medium text-fg">= {t("Calculated closing", "计算的期末余额")}</span><Money className="border-t border-border pt-1 text-right font-medium" minor={m(det.calculated_closing)} currency={cur} />
            <span className="text-fg-2">{card ? t("New balance on statement", "账单上的本期余额") : t("Closing balance on statement", "账单上的期末余额")}</span><Money className="text-right" minor={m(det.source_closing)} currency={cur} />
            <span className={cn("font-medium", Number(det.difference) ? "text-danger" : "text-positive")}>{t("Difference", "差额")}</span>
            <Money className={cn("text-right font-semibold", Number(det.difference) ? "text-danger" : "text-positive")} minor={m(det.difference)} currency={cur} sign="always" />
          </div>
        </section>
      )}

      {checks.length > 0 && (
        <section>
          <h3 className="mb-2 text-[12px] font-semibold text-fg-3">{t("Checks", "检查项")}</h3>
          <ul className="divide-y divide-border rounded-md border border-border">
            {checks.map((c, i) => (
              <li key={i} className="px-3 py-2 text-[13px]">
                <div className="flex items-start gap-2">
                  {c.ok ? <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-positive" /> : <XCircle className="mt-0.5 size-4 shrink-0 text-danger" />}
                  <div className="min-w-0 flex-1">
                    <p className="font-medium text-fg">{lbl(CHECK, c.check, t)}</p>
                    <p className="text-[12px] text-fg-3">
                      {c.check === "running_balance" && t(`${c.rows_checked ?? 0} rows checked · ${(c.breaks || []).length} break${(c.breaks || []).length === 1 ? "" : "s"}`, `检查了 ${c.rows_checked ?? 0} 行 · ${(c.breaks || []).length} 处断点`)}
                      {(c.check === "total_debits" || c.check === "total_credits") && (
                        <>{t("Statement", "账单")} <Money minor={m(c.statement)} currency={cur} /> · {t("Calculated", "计算")} <Money minor={m(c.calculated)} currency={cur} /></>
                      )}
                      {c.check === "balance_equation" && <>{t("Difference", "差额")} <Money minor={m(c.difference)} currency={cur} sign="always" /></>}
                      {c.check === "record_validity" && t(`Rows ${(c.rows || []).join(", ")} are missing a date or amount`, `第 ${(c.rows || []).join("、")} 行缺少日期或金额`)}
                    </p>
                    {c.check === "running_balance" && (c.breaks || []).length > 0 && (
                      <div className="mt-2 overflow-x-auto rounded border border-border">
                        <table className="data-table w-full min-w-[420px] text-[12px]">
                          <thead><tr><th className="text-right">{t("Row", "行")}</th><th className="text-right">{t("Expected", "预期")}</th><th className="text-right">{t("On statement", "账单")}</th><th className="text-right">{t("Difference", "差额")}</th></tr></thead>
                          <tbody>
                            {(c.breaks as any[]).map((b, j) => (
                              <tr key={j}>
                                <td className="num text-right">{b.row}</td>
                                <td className="text-right"><Money minor={m(b.expected)} currency={cur} /></td>
                                <td className="text-right"><Money minor={m(b.statement)} currency={cur} /></td>
                                <td className="text-right text-danger"><Money minor={m(b.difference)} currency={cur} sign="always" /></td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      {(causes.length > 0 || missing.length > 0) && (
        <section>
          <h3 className="mb-2 text-[12px] font-semibold text-fg-3">{t("Possible causes", "可能原因")}</h3>
          <ul className="list-disc space-y-1 pl-5 text-[13px] text-fg-2">
            {missing.length > 0 && <li>{t(`The statement doesn't show: ${missing.join(", ")}`, `账单未显示：${missing.map((x) => MISSING_ZH[x] || x).join("、")}`)}</li>}
            {causes.map((c, i) => <li key={i} lang="en">{c}</li>)}
          </ul>
          {lang === "zh" && causes.length > 0 && <p className="mt-1 text-[11.5px] text-fg-3">原因说明由核对程序以英文生成。</p>}
        </section>
      )}

      <details className="rounded-md border border-border">
        <summary className="cursor-pointer px-3 py-2 text-[12.5px] font-medium text-fg-2 hover:text-fg">{t("Raw reconciliation evidence", "原始核对数据")}</summary>
        <div className="border-t border-border p-3">
          <pre className="max-h-[320px] overflow-auto whitespace-pre-wrap break-all text-[11.5px] text-fg-2 sensitive">{JSON.stringify(det, null, 2)}</pre>
          <Button size="xs" variant="outline" className="mt-2" onClick={() => saveJson(rec, `reconciliation-${d.id}`)}><Download />{t("Export JSON", "导出 JSON")}</Button>
        </div>
      </details>
    </div>
  );
}

function Pages({ d }: { d: StatementDetail }) {
  const t = useT();
  const nums = d.pages.length ? d.pages.map((p) => p.page) : d.file_kind === "image" ? [1] : Array.from({ length: d.page_count || 0 }, (_, i) => i + 1);
  const [page, setPage] = useState(nums[0] || 1);
  const [state, setState] = useState<"loading" | "ok" | "error">("loading");
  const canPreview = d.original_stored && !d.password_protected && ["pdf", "image"].includes(d.file_kind);
  const reason = !d.original_stored ? t("The original file wasn't kept (retention setting), so pages can't be previewed.", "根据保留设置未保存原始文件，无法预览页面。")
    : d.password_protected ? t("Password-protected statements aren't previewed — the password is never stored.", "受密码保护的账单不提供预览 — 密码从不保存。")
    : !["pdf", "image"].includes(d.file_kind) ? t("Spreadsheets have no page preview. Use the Rows tab to see every extracted row.", "表格文件没有页面预览，请在“提取的行”中查看所有行。") : "";
  const info = d.pages.find((p) => p.page === page);
  const idx = nums.indexOf(page);
  const go = (p: number) => { setPage(p); setState("loading"); };
  // Fetched rather than linked: the browser can't attach the session token to an <img> or <a> request.
  const [src, setSrc] = useState<string | null>(null);
  const wanted = canPreview && nums.length > 0;
  useEffect(() => {
    if (!wanted) return;
    let url: string | null = null;
    let stale = false;
    api.get<Blob>(`/api/statements/${d.id}/pages/${page}.png`).then(
      (b) => { if (!stale) setSrc((url = URL.createObjectURL(b))); },
      () => { if (!stale) setState("error"); },
    );
    return () => {
      stale = true;
      setSrc(null);
      if (url) URL.revokeObjectURL(url);
    };
  }, [wanted, d.id, page]);

  return (
    <div className="space-y-3">
      {d.pages.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {d.pages.map((p) => (
            <button key={p.page} type="button" onClick={() => canPreview && go(p.page)} disabled={!canPreview} aria-pressed={page === p.page}
              className={cn("rounded-md border px-2 py-1 text-left text-[11.5px] transition-colors", page === p.page && canPreview ? "border-primary bg-primary-soft text-primary-soft-fg" : "border-border text-fg-2 enabled:hover:bg-surface-2")}>
              <span className="font-medium">{t(`Page ${p.page}`, `第 ${p.page} 页`)}</span>
              <span className="block text-[10.5px] text-fg-3">
                {p.ocr_used ? t(`OCR${p.ocr_confidence !== null ? ` ${Math.round(p.ocr_confidence * 100)}%` : ""}`, `OCR${p.ocr_confidence !== null ? ` ${Math.round(p.ocr_confidence * 100)}%` : ""}`) : p.has_text_layer ? t("Text layer", "文本层") : t("No text", "无文本")}
              </span>
            </button>
          ))}
        </div>
      )}
      {!canPreview ? (
        <EmptyState compact icon={<ImageIcon />} title={t("No page preview", "无页面预览")} body={reason} />
      ) : !nums.length ? (
        <EmptyState compact icon={<ImageIcon />} title={t("No pages recorded", "没有页面记录")} />
      ) : (
        <>
          <div className="flex items-center justify-between gap-2">
            <Button size="sm" variant="outline" disabled={idx <= 0} onClick={() => go(nums[idx - 1])}><ChevronLeft />{t("Previous", "上一页")}</Button>
            <span className="num text-[12.5px] text-fg-2">{t(`Page ${page} of ${nums.length}`, `第 ${page} / ${nums.length} 页`)}{info?.ocr_used ? ` · OCR` : ""}</span>
            <Button size="sm" variant="outline" disabled={idx >= nums.length - 1} onClick={() => go(nums[idx + 1])}>{t("Next", "下一页")}<ChevronRight /></Button>
          </div>
          <div className="relative min-h-[240px] overflow-hidden rounded-md border border-border bg-surface-2">
            {state === "loading" && <Skeleton className="absolute inset-0 rounded-none" />}
            {state === "error" ? (
              <EmptyState compact icon={<CircleDashed />} title={t("This page couldn't be rendered", "无法渲染此页面")} body={t("The original may be damaged or no longer readable.", "原始文件可能已损坏或无法读取。")} />
            ) : src && (
              <img key={page} src={src} alt={t(`Original statement, page ${page}`, `原始账单第 ${page} 页`)}
                className={cn("w-full sensitive", state !== "ok" && "opacity-0")} onLoad={() => setState("ok")} onError={() => setState("error")} />
            )}
          </div>
          {src && (
            <a className="inline-flex items-center gap-1 text-[12px] text-primary hover:underline" href={src} target="_blank" rel="noreferrer">
              {t("Open page image in a new tab", "在新标签页打开页面图片")}<ArrowRight className="size-3" />
            </a>
          )}
        </>
      )}
    </div>
  );
}
