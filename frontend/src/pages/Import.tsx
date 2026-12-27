/* Statement Import: multi-file upload, per-file staged progress, password/mapping/duplicate handling, results. */
import { useQuery } from "@tanstack/react-query";
import {
  AlertTriangle, ArrowRight, CheckCircle2, ChevronDown, ChevronRight, CircleDashed, CloudUpload, Copy, FileSpreadsheet, FileText,
  Image as ImageIcon, KeyRound, Loader2, RotateCcw, Trash2, X, XCircle,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { toast } from "sonner";
import { EmptyState, ErrorState, LoadingBlock, PageHeader } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Checkbox, Combobox, Segmented, Select } from "@/components/ui/controls";
import { Badge, Card, Input, ProgressBar } from "@/components/ui/core";
import { api } from "@/lib/api";
import { fmtDateTime, fmtDuration, monthBounds, parseISO, fmtMonth } from "@/lib/format";
import { useAccounts, useInvalidateAll } from "@/lib/queries";
import { useApp, useT } from "@/lib/store";
import { cn } from "@/lib/utils";
import { useImpact } from "./History";

const MAX_FILES = 40;
const MAX_BYTES = 50 * 1024 * 1024;

const STATUS: Record<string, { en: string; zh: string; tone: string }> = {
  queued: { en: "Queued", zh: "排队中", tone: "neutral" },
  running: { en: "Processing", zh: "处理中", tone: "info" },
  awaiting_password: { en: "Password needed", zh: "需要密码", tone: "warning" },
  awaiting_input: { en: "Columns needed", zh: "需要匹配列", tone: "warning" },
  duplicate: { en: "Already imported", zh: "已导入过", tone: "warning" },
  completed: { en: "Imported", zh: "已导入", tone: "success" },
  failed: { en: "Failed", zh: "失败", tone: "danger" },
  cancelled: { en: "Cancelled", zh: "已取消", tone: "neutral" },
};

const STAGE_ZH: Record<string, string> = {
  uploaded: "已上传", validation: "文件验证", security: "安全与格式检查", password: "密码", extraction: "文本与表格提取", ocr: "OCR 识别",
  bank: "识别银行", account: "识别账户", period: "账单期间", transactions: "提取交易", normalisation: "数据标准化", reconciliation: "余额核对",
  duplicates: "重复检测", merchants: "识别商户", categorisation: "分类", transfers: "转账匹配", confidence: "置信度评估", review: "审核",
  finalisation: "完成入库", analytics: "刷新分析",
};

const RECON: Record<string, { en: string; zh: string; tone: string }> = {
  reconciled: { en: "Balances reconcile", zh: "余额核对一致", tone: "success" },
  mismatch: { en: "Balance mismatch", zh: "余额不符", tone: "danger" },
  partial: { en: "Partly reconciled", zh: "部分核对", tone: "warning" },
  unavailable: { en: "No balances to check", zh: "无余额可核对", tone: "neutral" },
  not_applicable: { en: "No balances to check", zh: "无余额可核对", tone: "neutral" },
};

const ROLES: { value: string; en: string; zh: string }[] = [
  { value: "", en: "Ignore", zh: "忽略" }, { value: "date", en: "Date", zh: "日期" }, { value: "posting_date", en: "Posting date", zh: "入账日期" },
  { value: "description", en: "Description", zh: "描述" }, { value: "debit", en: "Debit (out)", zh: "借方（支出）" }, { value: "credit", en: "Credit (in)", zh: "贷方（收入）" },
  { value: "amount", en: "Amount (signed)", zh: "金额（带符号）" }, { value: "balance", en: "Balance", zh: "余额" }, { value: "currency", en: "Currency", zh: "币种" },
  { value: "account", en: "Account", zh: "账户" }, { value: "reference", en: "Reference", zh: "参考号" }, { value: "foreign", en: "Foreign amount", zh: "外币金额" },
  { value: "time", en: "Time", zh: "时间" },
];

function fileIcon(name: string) {
  const ext = name.toLowerCase().split(".").pop() || "";
  if (["csv", "xlsx", "xls", "txt"].includes(ext)) return FileSpreadsheet;
  if (["png", "jpg", "jpeg", "webp"].includes(ext)) return ImageIcon;
  return FileText;
}

export default function ImportPage() {
  const t = useT();
  const refresh = useInvalidateAll();
  const nav = useNavigate();
  const { lang, setFilters, session } = useApp();
  // Keep only pending job IDs in this tab. Never persist file names, contents or passwords.
  const batchKey = `fm.pending.${session?.environment}`;
  const [batch, setBatch] = useState<number[]>(() => {
    try {
      const ids = JSON.parse(sessionStorage.getItem(batchKey) || "[]");
      return Array.isArray(ids) && ids.every(Number.isSafeInteger) ? ids : [];
    } catch { return []; }
  });
  const remember = (ids: number[]) => {
    try {
      if (ids.length) sessionStorage.setItem(batchKey, JSON.stringify(ids));
      else sessionStorage.removeItem(batchKey);
    } catch { /* Storage is optional. */ }
  };
  const redirected = useRef(false);
  // Returning to Import after a batch finished elsewhere must not redirect the next upload.
  const followBatch = useRef(false);
  const accounts = useAccounts();
  const [account, setAccount] = useState("");
  const [preview, setPreview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [drag, setDrag] = useState(false);
  const [rejected, setRejected] = useState<{ file_name: string; error: string }[]>([]);
  const fileRef = useRef<HTMLInputElement>(null);
  const routing = useQuery({ queryKey: ["ai-providers"], queryFn: () => api.get("/api/ai/providers"), staleTime: 30_000 });
  const assigned = (task: string) => routing.data?.providers?.find((p: any) => p.enabled && (p.local || p.external_consent) && (p.tasks || []).includes(task));
  const jobs = useQuery({
    queryKey: ["import-jobs"], refetchOnMount: "always",
    queryFn: () => api.get<any[]>("/api/imports/jobs", { limit: 200 }),
    refetchInterval: (q) => (q.state.data?.some((j) => ["queued", "running"].includes(j.status)) ? 1000 : 10_000),
  });
  const completedKey = jobs.data?.filter((j) => j.status === "completed").map((j) => j.id).join(",");
  const prev = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (prev.current !== undefined && prev.current !== completedKey) void refresh();
    prev.current = completedKey;
  }, [completedKey, refresh]);

  const run = async (task: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await task();
      await jobs.refetch();
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setBusy(false);
    }
  };

  const upload = (list: FileList | null) => {
    if (busy || !list?.length) return;
    const files = Array.from(list);
    if (files.length > MAX_FILES) return toast.error(t(`Choose at most ${MAX_FILES} files at a time.`, `每次最多选择 ${MAX_FILES} 个文件。`));
    const tooBig = files.filter((f) => f.size > MAX_BYTES);
    if (tooBig.length) return toast.error(t(`${tooBig[0].name} is larger than 50 MB.`, `${tooBig[0].name} 超过 50 MB。`));
    const body = new FormData();
    files.forEach((f) => body.append("files", f));
    if (account) body.append("account_id", account);
    body.append("preview_mapping", String(preview));
    void run(async () => {
      const r = await api.upload<any>("/api/imports", body);
      setRejected(r.rejected || []);
      redirected.current = false;
      followBatch.current = true;
      const ids = [...batch.filter(id => active.some(j => j.id === id)), ...r.jobs.map((j: any) => j.id)];
      setBatch(ids);
      remember(r.rejected?.length ? [] : ids);
      if (r.jobs?.length) toast.success(t(`${r.jobs.length} file${r.jobs.length === 1 ? "" : "s"} queued`, `已加入队列：${r.jobs.length} 个文件`), {duration: 1300});
    });
  };

  const list = jobs.data || [];
  const active = list.filter((j) => !["completed", "failed", "cancelled"].includes(j.status));
  const finished = list.filter((j) => ["completed", "failed", "cancelled"].includes(j.status));
  const classifier = assigned("classification");
  const extractor = assigned("document");
  const current = list.filter(j => batch.includes(j.id));
  const done = current.filter(j => j.status === "completed");
  const pending = current.some(j => ["running", "queued", "awaiting_input", "awaiting_password"].includes(j.status));
  const sections = done.flatMap(j => j.result?.sections || []);
  const latest = sections.map(s => s.period_end).filter(Boolean).sort().at(-1);
  const banks = [...new Set(sections.map(s => s.institution).filter(Boolean))].join(" · ").toUpperCase();
  const count = done.reduce((sum, j) => sum + (j.result?.new || 0), 0);
  const showResults = () => {
    if (redirected.current) return;
    redirected.current = true;
    remember([]);
    const [start, end] = monthBounds(latest ? parseISO(latest) : new Date());
    setFilters({ preset: "custom", start, end, accounts: [] });
    void refresh();
    nav("/", { state: { imported: { files: done.length, count, banks, start } } });
  };
  useEffect(() => {
    if (busy || !batch.length || !jobs.isFetchedAfterMount || jobs.isFetching || jobs.error) return;
    if (pending) followBatch.current = true;
    if (followBatch.current && done.length === batch.length && !rejected.length) showResults();
    else if (!pending) remember([]);
  }, [busy, batch, done.length, pending, rejected.length, jobs.isFetchedAfterMount, jobs.isFetching, jobs.error]);



  return (
    <div>
      <PageHeader title={t("Statement Import", "账单导入")}
        subtitle={t("Upload DBS and OCBC bank and card statements together. The latest statement month opens automatically.", "一次上传 DBS、OCBC 储蓄账户和信用卡账单。全部完成后自动打开最新账单月的财务总览。")}
        actions={<Button variant="outline" asChild><Link to="/history">{t("Import history", "导入历史")}</Link></Button>} />

      {session?.demo && <p className="mb-3 text-sm font-medium text-warning">{t("Demo only. Exit demo before uploading personal statements.", "当前是演示账本。请先退出演示，再上传个人账单。")}{" "}
        <button className="underline" onClick={async () => {
          try { await api.post("/api/demo/exit"); window.location.assign("/import"); }
          catch (e: any) { toast.error(e.message); }
        }}>{t("Switch to personal statements","切换到个人账本")}</button></p>}
      <Card className="overflow-hidden">
        <input ref={fileRef} hidden type="file" multiple aria-label={t("Statement files", "账单文件")}
          accept=".pdf,.csv,.txt,.xlsx,.xls,.png,.jpg,.jpeg,.webp" onChange={(e) => { upload(e.target.files); e.target.value = ""; }} />
        <button type="button" disabled={busy} onClick={() => fileRef.current?.click()}
          onDragOver={(e) => { e.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)}
          onDrop={(e) => { e.preventDefault(); setDrag(false); upload(e.dataTransfer.files); }}
          data-drag={drag} className={cn("drop-area m-4 flex w-[calc(100%-2rem)] flex-col items-center justify-center rounded-lg border-2 border-dashed px-4 py-7 text-center transition-colors",
            drag ? "border-primary bg-primary-soft" : "border-border-strong bg-surface-2 hover:border-primary/60 hover:bg-primary-soft/40", busy && "opacity-70")}>
          <span className="mb-3 flex size-14 items-center justify-center rounded-2xl bg-primary text-primary-fg shadow-pop">
            {busy ? <Loader2 className="size-5 animate-spin" /> : <CloudUpload className="size-7" />}
          </span>
          <span className="text-[15px] font-semibold text-fg">{busy ? t("Uploading…", "上传中…") : t("Drop statements here, or choose files", "将账单拖到这里，或选择文件")}</span>
          <span className="mt-1.5 text-[12.5px] text-fg-3">PDF · CSV · Excel · JPG · PNG · WebP — {t(`up to ${MAX_FILES} files, 50 MB each`, `最多 ${MAX_FILES} 个文件，每个 50 MB`)}</span>
          <span className="mt-1 text-[12px] text-fg-3">{t("Password-protected PDFs are supported — you'll be asked for the password, which is never stored.", "支持加密 PDF — 系统会询问密码，密码不会被保存。")}</span>
        </button>
        <details className="border-t border-border">
          <summary className="px-5 py-3 text-[13px] font-medium text-fg-2">{account || preview ? t("Custom import options applied", "已应用自定义导入设置") : t("Detect each account automatically · More options", "自动识别每份账单的账户 · 更多选项")}</summary>
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2.5 border-t border-border bg-surface-2/60 px-4 py-3 text-[13px]">
          <label className="flex items-center gap-2 text-fg-2">
            <span className="shrink-0">{t("Account", "账户")}</span>
            <Combobox size="sm" className="w-[240px]" value={account} onChange={(v: string) => setAccount(v === account ? "" : v)} placeholder={t("Detect from each statement", "从每份账单自动识别")}
              options={(accounts.data || []).map((a) => ({ value: String(a.id), label: a.name, hint: a.institution || undefined }))} />
          </label>
          <label className="flex cursor-pointer items-center gap-2 text-fg-2"><Checkbox checked={preview} onChange={setPreview} label={t("Let me check spreadsheet columns first", "先让我确认表格列")} />{t("Let me check spreadsheet columns first", "先让我确认表格列")}</label>
        </div>
        </details>
        {extractor && (
          <div className="border-t border-border bg-surface-2/60 px-4 py-2.5 text-[12.5px] text-fg-2">
            <strong>{t(`PDF extraction · ${extractor.name} / ${extractor.config?.model || "default"}`, `PDF 解析 · ${extractor.name} / ${extractor.config?.model || "默认"}`)}</strong>{" "}
            {t("Sends layout labels and debit/credit markers. Dates and amounts stay on this device.", "自动发送版式标签和收支标记，日期和金额原值留在本机。")}{" "}
            <Link to="/settings/ai" className="font-medium text-primary hover:underline">{t("Change model", "切换模型")}</Link>
          </div>
        )}
        {classifier && !classifier.local && (
          <div className="flex items-start gap-2 border-t border-border px-4 py-2.5 text-[12.5px] text-fg-2">
            <AlertTriangle className="mt-px size-4 shrink-0 text-warning" />
            <span>
              {t(`${classifier.name} classifies ambiguous transactions using redacted merchant words, direction, an amount range and account type. Files, balances and account numbers are never sent.`,
                `${classifier.name} 会使用脱敏商户词、收支方向、金额范围和账户类型对不明确的交易进行分类。文件、余额和账号绝不会发送。`)}{" "}
              <Link to="/settings/ai" className="font-medium text-primary hover:underline">{t("Review AI settings", "查看 AI 设置")}</Link>
            </span>
          </div>
        )}
        {rejected.length > 0 && (
          <div className="space-y-1 border-t border-danger/30 bg-danger-soft px-4 py-2.5" role="alert">
            {rejected.map((r, i) => (
              <p key={i} className="flex items-start gap-2 text-[12.5px] text-danger"><XCircle className="mt-px size-4 shrink-0" /><span className="break-all"><b className="sensitive">{r.file_name}</b> — {r.error}</span></p>
            ))}
          </div>
        )}
      </Card>

      {batch.length > 0 && <Card className="mt-4 flex flex-wrap items-center justify-between gap-3 p-4" role="status">
        <div className="min-w-0 flex-1">
          <p className="mb-2 text-sm font-semibold">{t("This upload", "本次导入")} · {done.length} / {batch.length} {t("completed", "已完成")} {banks}</p>
          <ProgressBar value={100 * done.length / batch.length} />
        </div>
        {done.length > 0 && <Button variant="primary" disabled={busy} onClick={showResults}>{latest && fmtMonth(latest.slice(0,7), lang)} {t("View results", "查看总览")}<ArrowRight /></Button>}
      </Card>}
      {jobs.error ? <Card className="mt-4"><ErrorState error={jobs.error} onRetry={() => jobs.refetch()} /></Card> : jobs.isLoading ? <LoadingBlock className="mt-4" h={180} /> : list.length === 0 ? (
        <Card className="mt-4"><EmptyState icon={<FileText />} title={t("No imports yet", "暂无导入记录")} body={t("Each file's progress, reconciliation result and anything needing your review will appear here.", "每个文件的处理进度、余额核对结果及需要审核的事项会显示在这里。")} /></Card>
      ) : (
        <>
          {active.length > 0 && (
            <>
              <h2 className="mb-2 mt-6 text-[13px] font-semibold text-fg-3">{t("In progress", "处理中")} · {active.length}</h2>
              <div className="space-y-2.5">{active.map((j) => <JobCard key={j.id} j={j} run={run} busy={busy} />)}</div>
            </>
          )}
          {finished.length > 0 && (
            <>
              <div className="mb-2 mt-6 flex items-center justify-between">
                <h2 className="text-[13px] font-semibold text-fg-3">{t("Recent imports", "最近导入")}</h2>
                <Button variant="link" size="sm" asChild><Link to="/review">{t("Open Review Center", "打开审核中心")}<ArrowRight /></Link></Button>
              </div>
              <div className="space-y-2.5">{finished.slice(0, 30).map((j) => <JobCard key={j.id} j={j} run={run} busy={busy} />)}</div>
              {finished.length > 30 && <p className="mt-2 text-center text-xs text-fg-3">{t("Older imports are in Import History.", "更早的导入记录请在导入历史中查看。")}</p>}
            </>
          )}
        </>
      )}
    </div>
  );
}

function JobCard({ j, run, busy }: { j: any; run: (f: () => Promise<unknown>) => Promise<void>; busy: boolean }) {
  const t = useT();
  const { lang } = useApp();
  const impact = useImpact();
  const [stagesOpen, setStagesOpen] = useState(false);
  const url = `/api/imports/jobs/${j.id}`;
  const act = (a: string, body?: unknown) => run(() => api.post(url + "/" + a, body));
  const st = STATUS[j.status] || { en: j.status, zh: j.status, tone: "neutral" };
  const r = j.result || {};
  const done = j.status === "completed";
  const working = j.status === "queued" || j.status === "running";
  const extraction = (j.stages || []).find((s: any) => s.key === "extraction")?.message;
  const current = (j.stages || []).find((s: any) => ["running", "waiting"].includes(s.status));
  const Icon = fileIcon(j.file_name);
  return (
    <Card className="overflow-hidden">
      <div className="flex items-start gap-3 px-4 py-3">
        <span className={cn("mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-md", done ? "bg-success-soft text-success" : j.status === "failed" ? "bg-danger-soft text-danger" : "bg-surface-3 text-fg-3")}>
          <Icon className="size-[18px]" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 break-all text-[13.5px] font-semibold sensitive">{j.file_name}</span>
            <Badge tone={st.tone}>{lang === "zh" ? st.zh : st.en}</Badge>
            {j.encrypted && <Badge tone="neutral"><KeyRound className="size-3" />{t("Encrypted PDF", "加密 PDF")}</Badge>}
          </div>
          <p className="mt-0.5 text-[11.5px] text-fg-3">
            {fmtDateTime(j.created_at, lang)}{j.duration_ms ? ` · ${fmtDuration(j.duration_ms)}` : ""}{j.attempts > 1 ? ` · ${t(`attempt ${j.attempts}`, `第 ${j.attempts} 次`)}` : ""}
          </p>
          {working && (
            <div className="mt-2.5 max-w-[560px]">
              <ProgressBar value={j.progress} />
              <p className="mt-1 flex items-center gap-1.5 text-[12px] text-fg-2" aria-live="polite">
                <Loader2 className="size-3.5 animate-spin" />
                {current ? (lang === "zh" ? STAGE_ZH[current.key] || current.label : current.label) : t("Waiting to start", "等待开始")}
                {current?.message ? <span className="truncate text-fg-3 sensitive">— {current.message}</span> : null}
                <span className="ml-auto num text-fg-3">{j.progress}%</span>
              </p>
            </div>
          )}
          {done && (
            <div className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-[12.5px]">
              {extraction?.includes(" · ") && <span className="font-medium text-primary">{extraction.split(" · ")[0]}</span>}
              <Stat label={t("Rows read", "读取行数")} value={r.records} />
              <Stat label={t("New", "新增")} value={r.new} />
              <Stat label={t("Already present", "已存在")} value={r.matched} />
              <Stat label={t("Need review", "待审核")} value={r.review_items} warn={r.review_items > 0} />
            </div>
          )}
          {done && Object.values(r.analysis || {}).includes("unavailable") && <p className="mt-1 text-xs text-warning">{t("Transactions saved. AI briefing unavailable.", "交易已保存，AI 月报暂不可用。")}</p>}
          {j.status === "failed" && j.error && <p className="mt-1.5 text-[12.5px] text-danger" role="alert">{j.error}</p>}
          {j.status === "duplicate" && (
            <p className="mt-1.5 text-[12.5px] text-fg-2">{t("This exact file was imported before. Nothing was added. Keep the original, or replace it (its transactions are removed and this file is processed again).", "此文件之前已导入，本次未添加任何数据。可保留原文件，或替换它（将移除原交易并重新处理此文件）。")}</p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {j.status === "failed" && <Button size="sm" variant="outline" disabled={busy} onClick={() => act("retry")}><RotateCcw />{t("Retry", "重试")}</Button>}
          {(working || j.status === "awaiting_password" || j.status === "awaiting_input") && (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => act("cancel")}><X />{t("Cancel", "取消")}</Button>
          )}
          {["completed", "failed", "cancelled"].includes(j.status) && (
            <Button size="icon-sm" variant="ghost" disabled={busy} aria-label={t("Remove from list", "从列表移除")} title={t("Remove from list (the statement stays imported)", "从列表移除（账单数据保留）")} onClick={() => run(() => api.del(url))}><Trash2 /></Button>
          )}
        </div>
      </div>

      {j.status === "awaiting_password" && <PasswordForm onSubmit={(pw) => act("password", { password: pw })} busy={busy} />}
      {j.status === "awaiting_input" && r.preview && <Mapping result={r} busy={busy} submit={(body) => act("mapping", body)} />}
      {j.status === "duplicate" && (
        <div className="flex flex-wrap gap-2 border-t border-border px-4 py-2.5">
          {r.duplicate_of_statement_id && <Button size="sm" variant="outline" asChild><Link to={`/history?statement=${r.duplicate_of_statement_id}`}><Copy />{t("View original", "查看原账单")}</Link></Button>}
          <Button size="sm" variant="outline" disabled={busy} onClick={() => act("cancel")}>{t("Keep original", "保留原账单")}</Button>
          <Button size="sm" variant="danger-outline" disabled={busy} onClick={() => run(async () => { if (await impact(r.duplicate_of_statement_id, "Replace")) await api.post(url + "/replace-duplicate"); })}>{t("Replace original", "替换原账单")}</Button>
        </div>
      )}
      {done && (r.sections || []).length > 0 && (
        <div className="flex flex-wrap items-center gap-2 border-t border-border px-4 py-2.5">
          {(r.sections as any[]).map((s) => {
            const rc = RECON[s.reconciliation] || { en: String(s.reconciliation || "").replaceAll("_", " "), zh: String(s.reconciliation || ""), tone: "neutral" };
            return (
              <Link key={s.statement_id} to={`/history?statement=${s.statement_id}`} className="inline-flex items-center gap-2 rounded-md border border-border px-2.5 py-1 text-[12.5px] hover:border-border-strong hover:bg-surface-2">
                <Badge tone={rc.tone}>{lang === "zh" ? rc.zh : rc.en}</Badge>
                <span className="text-fg-2">{t("Inspect statement", "查看账单")}</span><ChevronRight className="size-3.5 text-fg-3" />
              </Link>
            );
          })}
          {r.review_items > 0 && <Button size="sm" variant="soft" asChild className="ml-auto"><Link to={`/review?statement_id=${r.statement_ids?.[0] ?? ""}`}>{t(`Review ${r.review_items} item${r.review_items === 1 ? "" : "s"}`, `审核 ${r.review_items} 项`)}<ArrowRight /></Link></Button>}
        </div>
      )}
      {(j.stages || []).length > 0 && (
        <div className="border-t border-border">
          <button onClick={() => setStagesOpen((v) => !v)} aria-expanded={stagesOpen} className="flex w-full items-center gap-1.5 px-4 py-2 text-left text-[12px] text-fg-3 hover:text-fg-2">
            {stagesOpen ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}{t("Processing stages", "处理阶段")}
          </button>
          {stagesOpen && (
            <ol className="grid gap-x-6 gap-y-1 px-4 pb-3 text-[12px] sm:grid-cols-2 lg:grid-cols-3">
              {(j.stages as any[]).map((s) => (
                <li key={s.key} className="flex min-w-0 items-start gap-1.5">
                  <StageIcon status={s.status} />
                  <span className="min-w-0">
                    <span className={cn(s.status === "pending" || s.status === "skipped" ? "text-fg-3" : "text-fg-2")}>{lang === "zh" ? STAGE_ZH[s.key] || s.label : s.label}</span>
                    {s.message && <span className="block truncate text-[11px] text-fg-3 sensitive" title={s.message}>{s.message}</span>}
                  </span>
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
    </Card>
  );
}

function Stat({ label, value, warn }: { label: string; value: number | undefined; warn?: boolean }) {
  return <span className="text-fg-3">{label} <b className={cn("num font-semibold", warn ? "text-warning" : "text-fg")}>{value ?? 0}</b></span>;
}

function StageIcon({ status }: { status: string }) {
  if (status === "done") return <CheckCircle2 className="mt-px size-3.5 shrink-0 text-success" />;
  if (status === "running") return <Loader2 className="mt-px size-3.5 shrink-0 animate-spin text-info" />;
  if (status === "waiting") return <AlertTriangle className="mt-px size-3.5 shrink-0 text-warning" />;
  if (status === "failed") return <XCircle className="mt-px size-3.5 shrink-0 text-danger" />;
  return <CircleDashed className="mt-px size-3.5 shrink-0 text-fg-3/60" />;
}

function PasswordForm({ onSubmit, busy }: { onSubmit: (pw: string) => void; busy: boolean }) {
  const t = useT();
  const [pw, setPw] = useState("");
  return (
    <form className="flex flex-wrap items-center gap-2 border-t border-border bg-warning-soft/40 px-4 py-3"
      onSubmit={(e) => { e.preventDefault(); if (pw) { onSubmit(pw); setPw(""); } }}>
      <KeyRound className="size-4 text-warning" />
      <Input type="password" autoComplete="off" required value={pw} onChange={(e) => setPw(e.target.value)} className="h-8 w-[260px] max-w-full"
        placeholder={t("PDF password", "PDF 密码")} aria-label={t("PDF password", "PDF 密码")} />
      <Button size="sm" variant="primary" type="submit" disabled={busy || !pw}>{t("Unlock and continue", "解锁并继续")}</Button>
      <span className="w-full text-[11.5px] text-fg-3">{t("Used once in memory to open this file. It is not saved, logged or sent anywhere.", "仅在内存中使用一次以打开此文件，不会被保存、记录或发送。")}</span>
    </form>
  );
}

function Mapping({ result, submit, busy }: { result: any; submit: (body: unknown) => void; busy: boolean }) {
  const t = useT();
  const { lang } = useApp();
  const [m, setM] = useState<any>(result.mapping || { header_row: -1, columns: {}, date_order: "dmy", amount_sign: "as_is" });
  const [save, setSave] = useState(true);
  const roles = new Set(Object.values(m.columns || {}));
  const complete = roles.has("date") && roles.has("description") && (roles.has("amount") || roles.has("debit") || roles.has("credit"));
  const nCols: number = result.columns || Math.max(0, ...((result.preview || []) as string[][]).map((r) => r.length));
  return (
    <div className="border-t border-border bg-surface-2/50 px-4 py-3">
      <p className="text-[13px] font-semibold">{t("Match the spreadsheet columns", "匹配表格列")}</p>
      <p className="mt-0.5 text-[12px] text-fg-3">{t("Date, Description and an amount column (Amount, or Debit/Credit) are required. Remembered layouts are applied automatically next time.", "必须指定日期、描述及金额列（金额，或借方/贷方）。保存的版式下次会自动套用。")}</p>
      <div className="mt-2.5 flex flex-wrap items-center gap-3 text-[12.5px]">
        <label className="flex items-center gap-2 text-fg-2">{t("Header row", "标题行")}
          <Select size="sm" className="w-[110px]" value={String(m.header_row)} onChange={(v) => setM({ ...m, header_row: Number(v), signature: null })}
            options={[{ value: "-1", label: t("None", "无") }, ...((result.preview || []) as unknown[]).map((_, i) => ({ value: String(i), label: t(`Row ${i + 1}`, `第 ${i + 1} 行`) }))]} />
        </label>
        <Segmented size="xs" value={m.date_order || "dmy"} onChange={(v) => setM({ ...m, date_order: v })} options={[{ value: "dmy", label: t("Day first", "日在前") }, { value: "mdy", label: t("Month first", "月在前") }]} />
        <Segmented size="xs" value={m.amount_sign || "as_is"} onChange={(v) => setM({ ...m, amount_sign: v })} options={[
          { value: "as_is", label: t("Sign as shown", "按原符号") }, { value: "normal", label: t("Spending negative", "支出为负") }, { value: "inverted", label: t("Spending positive", "支出为正") },
        ]} />
      </div>
      <div className="mt-3 max-h-[300px] overflow-auto rounded-md border border-border bg-surface">
        <table className="w-full text-[12px] sensitive">
          <thead className="sticky top-0 z-[1] bg-surface-2">
            <tr>
              {Array.from({ length: nCols }, (_, i) => (
                <th key={i} className="min-w-[130px] border-b border-border p-1.5 text-left font-normal">
                  <Select size="sm" ariaLabel={t(`Column ${i + 1}`, `第 ${i + 1} 列`)} value={m.columns?.[i] || ""} onChange={(v) => setM({ ...m, columns: { ...m.columns, [i]: v } })}
                    options={ROLES.map((r) => ({ value: r.value, label: lang === "zh" ? r.zh : r.en }))} />
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {((result.preview || []) as string[][]).map((row, i) => (
              <tr key={i} className={cn("border-b border-border last:border-0", i === m.header_row ? "bg-primary-soft font-semibold" : i < m.header_row ? "text-fg-3/70" : "")}>
                {Array.from({ length: nCols }, (_, j) => <td key={j} className="max-w-[240px] truncate px-2 py-1.5" title={row[j]}>{row[j]}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        {m.header_row >= 0 ? <label className="flex cursor-pointer items-center gap-2 text-[12.5px] text-fg-2"><Checkbox checked={save} onChange={setSave} label={t("Remember this layout for similar files", "为同类文件记住此版式")} />{t("Remember this layout for similar files", "为同类文件记住此版式")}</label> : <span />}
        <div className="flex items-center gap-2">
          {!complete && <span className="text-[12px] text-warning">{t("Choose Date, Description and an amount column", "请选择日期、描述和金额列")}</span>}
          <Button size="sm" variant="primary" disabled={!complete || busy} onClick={() => submit({ mapping: m, save_profile: save && m.header_row >= 0 })}>{t("Apply and import", "应用并导入")}</Button>
        </div>
      </div>
    </div>
  );
}
