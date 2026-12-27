/* Data Management: storage and protection status, personal/demo environment, backups, restore, data quality, export,
   maintenance, synthetic sample statements and the application log. */
import { useQuery } from "@tanstack/react-query";
import {
  Activity, AlertTriangle, ArchiveRestore, ArrowRight, CheckCircle2, ChevronDown, ChevronRight, Copy, Database, DatabaseBackup, Download,
  FileArchive, FileSpreadsheet, FileText, FlaskConical, HardDrive, Hammer, Image as ImageIcon, Info, KeyRound, ListChecks, Loader2, RefreshCw,
  ScrollText, ShieldCheck, Trash2, Upload, User, XCircle,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useLocation } from "react-router";
import { toast } from "sonner";
import { EmptyState, ErrorState, KpiCard, LoadingBlock, LoadingCards, Money, PageHeader, SectionTitle } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Checkbox, Segmented, Select } from "@/components/ui/controls";
import { Badge, Card, CardBody, CardHeader, Field, Input, ProgressBar } from "@/components/ui/core";
import { Dialog, Tip, useConfirm } from "@/components/ui/overlays";
import { api, download, qs } from "@/lib/api";
import { fmtBytes, fmtDate, fmtNumber, isoDate } from "@/lib/format";
import { useInvalidateAll, useSettings } from "@/lib/queries";
import { useApp, useT } from "@/lib/store";
import { cn } from "@/lib/utils";

/* ------------------------------------------------------------------ API shapes */
interface Env { active: string; data_dir: string; root: string; available: string[] }
interface Health { status: string; version: string; environment: string; database: boolean; worker: boolean; schema: string | null }
interface DemoStatus { status: "idle" | "running" | "done" | "error"; message: string; active: boolean; has_data: boolean | null }
interface Backup {
  id: number | null; kind: string; file_name: string; size_bytes: number; created_at: string; schema_version?: string | null;
  verified: boolean | null; exists: boolean; includes_statements?: boolean | null; note?: string | null;
}
interface BackupList { backups: Backup[]; location: string }
interface Quality {
  statements: number; extracted_records: number; transactions: number; confirmed_transactions: number; provisional_transactions: number;
  unclassified: number; unresolved_duplicates: number; unmatched_transfers: number; suggested_links: number;
  reconciliation: Record<string, number>; missing_months: number; missing_exchange_rates: number;
  stale_balances: { account_id: number; account: string; last_balance_date: string | null }[];
  low_confidence_extractions: number; invalid_records: number; open_review_items: number; notes: string[];
}
interface Preview {
  token: string; kind: "portable" | "snapshot"; integrity: string; schema_version: string | null; app_schema: string; compatible: boolean;
  needs_upgrade: boolean; counts: Record<string, number | string | null>; current_counts: Record<string, number>;
  manifest: Record<string, any>; statement_files: number;
}
interface TestResult {
  restored: boolean; target: "test"; transactions: number; relationships: number; period: [string, string];
  totals: { income_minor?: number; expense_minor?: number; net_savings_minor?: number };
}
interface Sample { name: string; size: number; folder: string }

type L = [string, string];
type Tone = "success" | "warning" | "danger" | "info" | "neutral" | "primary";

/* ------------------------------------------------------------------ labels */
const ENV_LABEL: Record<string, L> = { personal: ["Personal", "个人"], demo: ["Demo", "演示"] };
const envLabel = (name: string): L => ENV_LABEL[name] || [name, name];

const KIND: Record<string, { l: L; tone: Tone }> = {
  auto: { l: ["Automatic", "自动快照"], tone: "neutral" },
  manual: { l: ["Manual", "手动快照"], tone: "neutral" },
  portable: { l: ["Portable", "便携备份"], tone: "primary" },
  pre_restore: { l: ["Before restore", "恢复前快照"], tone: "info" },
  pre_destructive: { l: ["Safety snapshot", "安全快照"], tone: "info" },
  pre_migration: { l: ["Before upgrade", "升级前快照"], tone: "info" },
};

const NOTE_ZH: Record<string, string> = {
  "manual backup": "手动备份", "scheduled automatic backup": "定时自动备份", "password-protected portable backup": "密码保护的便携备份",
  "automatic snapshot before restore": "恢复前自动快照", "before deleting all data": "删除全部数据前", "unrecorded file": "未登记的文件",
};

const COUNT_LABEL: Record<string, L> = {
  accounts: ["Accounts", "账户"], transactions: ["Transactions", "交易"], statements: ["Statements", "账单"], categories: ["Categories", "分类"],
  classification_rules: ["Rules", "规则"], merchants: ["Merchants", "商户"], budgets: ["Budgets", "预算"], goals: ["Goals", "目标"],
  holdings: ["Holdings", "持仓"], review_items: ["Review items", "审核项"], transaction_relationships: ["Linked transactions", "交易关联"],
};

const RECON: Record<string, { l: L; tone: Tone }> = {
  reconciled: { l: ["Reconciled", "已核对"], tone: "success" },
  partially_reconciled: { l: ["Partly reconciled", "部分核对"], tone: "warning" },
  requires_review: { l: ["Needs review", "需审核"], tone: "warning" },
  mismatch: { l: ["Mismatch", "余额不符"], tone: "danger" },
  unavailable: { l: ["No balances to check", "无余额可核对"], tone: "neutral" },
};

const QNOTE_ZH: Record<string, string> = {
  "Provisional transactions are included in 'All data' mode and excluded in 'Confirmed only' mode.": "待确认交易在“全部数据”模式下计入，在“仅已确认”模式下不计入。",
  "Transactions without an exchange rate are excluded from totals until a rate is provided.": "缺少汇率的交易在补充汇率前不计入合计。",
  "Missing coverage means figures for that month may be understated — missing data is never shown as zero spending.": "账单缺失意味着该月数字可能偏低 — 缺失数据绝不会显示为零支出。",
};

const FOLDER: Record<string, L> = {
  pdf: ["Text PDFs", "文本 PDF"], spreadsheets: ["CSV and Excel", "CSV 与 Excel"], protected: ["Password-protected PDFs", "加密 PDF"],
  scanned: ["Scanned (OCR)", "扫描件（OCR）"], challenging: ["Edge cases", "疑难场景"],
};
const FOLDER_ORDER = ["pdf", "spreadsheets", "protected", "scanned", "challenging"];

const STATUS_LABEL: Record<Tone, L> = {
  success: ["OK", "正常"], warning: ["Needs attention", "需处理"], danger: ["Problem", "有问题"], info: ["Suggestion", "建议"],
  neutral: ["Not applicable", "不适用"], primary: ["Info", "信息"],
};
const SEVERITY: Record<Tone, number> = { danger: 0, warning: 1, info: 2, primary: 3, neutral: 4, success: 5 };

/* ------------------------------------------------------------------ helpers */
const isPortable = (b: Pick<Backup, "kind" | "file_name">) => b.kind === "portable" || b.file_name.toLowerCase().endsWith(".fmbackup");

/** Recorded backups carry naive UTC timestamps; unrecorded files report local file times. */
function backupDate(b: Backup) {
  const utc = b.id !== null && !/[zZ]|[+-]\d\d:?\d\d$/.test(b.created_at);
  return new Date(utc ? b.created_at + "Z" : b.created_at);
}
function fmtWhen(d: Date, lang: "en" | "zh") {
  return d.toLocaleString(lang === "zh" ? "zh-CN" : "en-SG", { dateStyle: "medium", timeStyle: "short" });
}
function kindLabel(b: Backup, t: (en: string, zh: string) => string) {
  const k = KIND[b.kind] || (isPortable(b) ? KIND.portable : null);
  return k ? { label: t(k.l[0], k.l[1]), tone: k.tone } : { label: t("Other", "其他"), tone: "neutral" as Tone };
}
function noteText(note: string | null | undefined, lang: "en" | "zh") {
  if (!note) return "";
  if (lang === "zh") {
    if (NOTE_ZH[note]) return NOTE_ZH[note];
    let m = /^before upgrade (.+)$/.exec(note);
    if (m) return `升级前（${m[1]}）`;
    m = /^before removing statement (\d+)$/.exec(note);
    if (m) return `删除账单 #${m[1]} 前`;
    return note;
  }
  return note.charAt(0).toUpperCase() + note.slice(1);
}
function useAgo() {
  const t = useT();
  return useCallback((d: Date) => {
    const min = (Date.now() - d.getTime()) / 60000;
    if (min < 2) return t("Just now", "刚刚");
    if (min < 60) return t(`${Math.round(min)} min ago`, `${Math.round(min)} 分钟前`);
    const h = min / 60;
    if (h < 36) return t(`${Math.round(h)} h ago`, `${Math.round(h)} 小时前`);
    const days = Math.round(h / 24);
    return t(`${days} days ago`, `${days} 天前`);
  }, [t]);
}

/** One busy key at a time; failures surface the server's message. */
function useBusy() {
  const [busy, setBusy] = useState<string | null>(null);
  const run = useCallback(async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    try {
      await fn();
    } catch (e: any) {
      toast.error(e?.message || String(e));
    } finally {
      setBusy(null);
    }
  }, []);
  return { busy, run };
}

function jump(id: string) {
  document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
  window.history.replaceState(null, "", `#${id}`);
}

/** Reload the whole app (needed after environment switches and restores: the client pins the environment it started in). */
function hardReload(path: string) {
  window.history.replaceState(null, "", path);
  window.location.reload();
}

function strength(pw: string): { score: number; l: L; tone: "danger" | "warning" | "primary" | "success" } {
  if (pw.length < 8) return { score: pw ? 12 : 0, l: ["Too short — at least 8 characters", "太短 — 至少 8 个字符"], tone: "danger" };
  const variety = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((r) => r.test(pw)).length;
  let s = pw.length >= 16 ? 3 : pw.length >= 12 ? 2 : 1;
  if (variety >= 3 && pw.length >= 10) s = Math.min(3, s + 1);
  if (/^(.)\1+$/.test(pw) || /^(?:0123|1234|abcd|password|qwerty)/i.test(pw)) s = 1;
  if (s === 1) return { score: 35, l: ["Weak — longer is better", "较弱 — 建议更长"], tone: "warning" };
  if (s === 2) return { score: 68, l: ["Fair", "中等"], tone: "primary" };
  return { score: 100, l: ["Strong", "强"], tone: "success" };
}

function Facts({ rows }: { rows: [ReactNode, ReactNode][] }) {
  return (
    <dl className="divide-y divide-border">
      {rows.map(([k, v], i) => (
        <div key={i} className="flex items-start justify-between gap-4 py-2 text-[13px] first:pt-0 last:pb-0">
          <dt className="shrink-0 text-fg-2">{k}</dt>
          <dd className="min-w-0 text-right font-medium text-fg [overflow-wrap:anywhere]">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function ToneIcon({ tone }: { tone: Tone }) {
  const cls = "size-4 shrink-0";
  if (tone === "success") return <CheckCircle2 className={cn(cls, "text-positive")} />;
  if (tone === "danger") return <XCircle className={cn(cls, "text-danger")} />;
  if (tone === "warning") return <AlertTriangle className={cn(cls, "text-warning")} />;
  return <Info className={cn(cls, tone === "info" ? "text-info" : "text-fg-3")} />;
}

/* ================================================================== page */
export default function DataPage() {
  const t = useT();
  const { lang } = useApp();
  const loc = useLocation();
  const ago = useAgo();
  const refresh = useInvalidateAll();
  const env = useQuery({ queryKey: ["environment"], queryFn: () => api.get<Env>("/api/environment") });
  const health = useQuery({ queryKey: ["health"], queryFn: () => api.get<Health>("/api/health"), staleTime: 30_000 });
  const backups = useQuery({ queryKey: ["backups"], queryFn: () => api.get<BackupList>("/api/backups") });
  const quality = useQuery({ queryKey: ["data-quality"], queryFn: () => api.get<Quality>("/api/data-quality") });
  const settings = useSettings();
  const [portableOpen, setPortableOpen] = useState(false);
  const [restorePick, setRestorePick] = useState<{ name: string; n: number } | null>(null);
  const { busy, run } = useBusy();

  const createBackup = () => run("create", async () => {
    const r = await api.post<{ file_name: string }>("/api/backups", {});
    toast.success(t("Backup created and verified", "备份已创建并通过校验"), { description: r.file_name });
    await refresh();
  });

  const ready = !!env.data && !!backups.data;
  useEffect(() => {
    if (!ready || !loc.hash) return;
    const el = document.getElementById(loc.hash.slice(1));
    if (el) requestAnimationFrame(() => el.scrollIntoView({ block: "start" }));
  }, [ready, loc.hash]);

  const checks = useMemo(() => (quality.data ? buildChecks(quality.data, t, lang) : []), [quality.data, t, lang]);
  const issues = checks.filter((c) => c.tone === "danger" || c.tone === "warning").length;
  const list = useMemo(() => backups.data?.backups || [], [backups.data]);
  const latest = useMemo(() => list.filter((b) => b.exists).map((b) => ({ b, d: backupDate(b) })).sort((a, b) => b.d.getTime() - a.d.getTime())[0], [list]);
  const lastPortable = useMemo(() => list.filter((b) => isPortable(b)).map(backupDate).sort((a, b) => b.getTime() - a.getTime())[0], [list]);
  const envName = env.data ? t(...envLabel(env.data.active)) : "";
  const isDemo = env.data?.active === "demo";
  const dataSettings = settings.data?.data as Record<string, any> | undefined;

  const nav: { id: string; l: L }[] = [
    { id: "environment", l: ["Environment", "环境"] }, { id: "backups", l: ["Backups", "备份"] }, { id: "restore", l: ["Restore", "恢复"] },
    { id: "quality", l: ["Data quality", "数据质量"] }, { id: "export", l: ["Export & maintenance", "导出与维护"] },
    { id: "samples", l: ["Sample statements", "示例账单"] }, { id: "logs", l: ["Log", "日志"] },
  ];

  return (
    <div>
      <PageHeader title={t("Data Management", "数据管理")}
        subtitle={t("Where your data lives, how it is protected, and how to back it up, restore it or check its health.", "数据存放位置、保护方式，以及备份、恢复和数据健康检查。")}
        actions={
          <>
            <Button variant="outline" onClick={() => setPortableOpen(true)}><KeyRound />{t("Portable backup", "便携备份")}</Button>
            <Button variant="primary" loading={busy === "create"} onClick={createBackup}><DatabaseBackup />{t("Create backup", "立即备份")}</Button>
          </>
        } />

      <nav aria-label={t("On this page", "本页导航")} className="-mt-1 mb-4 flex gap-1.5 overflow-x-auto pb-1 [scrollbar-width:none]">
        {nav.map((n) => (
          <button key={n.id} type="button" onClick={() => jump(n.id)}
            className="inline-flex h-7 shrink-0 items-center rounded-md border border-border bg-surface px-2.5 text-[12.5px] font-medium text-fg-2 transition-colors hover:border-border-strong hover:text-fg">
            {t(n.l[0], n.l[1])}
          </button>
        ))}
      </nav>

      {/* ---------------------------------------------------------- overview */}
      {!env.data && !env.error ? <LoadingCards /> : (
        <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
          <KpiCard icon={isDemo ? <FlaskConical /> : <User />} label={t("Active environment", "当前环境")} onClick={() => jump("environment")}
            value={env.error ? "—" : envName} sub={isDemo ? t("Synthetic sample data", "合成示例数据") : t("Your own records", "您自己的数据")} />
          <KpiCard icon={<DatabaseBackup />} label={t("Latest backup", "最近备份")} onClick={() => jump("backups")}
            value={backups.isLoading ? "…" : latest ? ago(latest.d) : t("None yet", "暂无")}
            sub={latest ? `${kindLabel(latest.b, t).label} · ${fmtWhen(latest.d, lang)}` : t("Create one before big changes", "重大变更前请先备份")} />
          <KpiCard icon={<ListChecks />} label={t("Data checks", "数据检查")} onClick={() => jump("quality")}
            value={quality.isLoading ? "…" : quality.error ? "—" : issues ? t(`${issues} to look at`, `${issues} 项需处理`) : t("All clear", "全部正常")}
            sub={checks.length ? t(`${checks.length - issues} of ${checks.length} checks pass`, `${checks.length} 项中 ${checks.length - issues} 项通过`) : undefined} />
          <KpiCard icon={<Database />} label={t("Transactions", "交易")}
            value={quality.data ? <span className="num">{fmtNumber(quality.data.transactions)}</span> : "…"}
            sub={quality.data ? t(`${fmtNumber(quality.data.statements)} statements · ${quality.data.transactions ? Math.round((quality.data.confirmed_transactions / quality.data.transactions) * 100) : 0}% confirmed`, `${fmtNumber(quality.data.statements)} 份账单 · 已确认 ${quality.data.transactions ? Math.round((quality.data.confirmed_transactions / quality.data.transactions) * 100) : 0}%`) : undefined} />
        </div>
      )}

      <div className="mt-3 grid gap-3 lg:grid-cols-2">
        <Card className="min-w-0">
          <CardHeader icon={<HardDrive className="size-4 text-fg-3" />} title={t("Storage", "存储")} subtitle={t("Everything stays on this computer.", "所有数据都保存在本机。")} />
          <CardBody>
            {env.error ? <ErrorState error={env.error} onRetry={() => env.refetch()} /> : !env.data ? <LoadingBlock h={150} /> : (
              <Facts rows={[
                [t("Environment", "环境"), <Badge key="e" tone={isDemo ? "warning" : "primary"}>{envName}{isDemo ? ` · ${t("synthetic", "合成")}` : ""}</Badge>],
                [t("Data folder", "数据文件夹"), <span key="d" className="sensitive font-mono text-[12px] font-normal text-fg-2">{env.data.data_dir}</span>],
                [t("Database integrity", "数据库完整性"), health.error ? <span key="h" className="text-fg-3">{t("Unavailable", "无法获取")}</span> : !health.data ? "…" : health.data.database
                  ? <Badge key="h" tone="success">{t("Check passed", "检查通过")}</Badge> : <Badge key="h" tone="danger">{t("Check failed", "检查失败")}</Badge>],
                [t("Schema version", "数据结构版本"), <span key="s" className="font-mono text-[12px]">{health.data?.schema || "—"}</span>],
                [t("Import worker", "导入后台任务"), !health.data ? "…" : health.data.worker
                  ? <Badge key="w" tone="success">{t("Running", "运行中")}</Badge> : <Badge key="w" tone="warning">{t("Not running", "未运行")}</Badge>],
                [t("App version", "应用版本"), <span key="v" className="num">{health.data?.version || "—"}</span>],
              ]} />
            )}
          </CardBody>
        </Card>
        <Card className="min-w-0">
          <CardHeader icon={<ShieldCheck className="size-4 text-fg-3" />} title={t("Protection", "保护")} subtitle={t("How originals and backups are kept.", "原始文件与备份的保存方式。")}
            actions={<Button variant="link" size="sm" asChild><Link to="/settings#data">{t("Change", "修改")}</Link></Button>} />
          <CardBody>
            {settings.error ? <ErrorState error={settings.error} onRetry={() => settings.refetch()} /> : !dataSettings ? <LoadingBlock h={150} /> : (
              <Facts rows={[
                [t("Original statements", "原始账单文件"), dataSettings.statement_retention === "keep_encrypted"
                  ? <Badge key="o" tone="success">{t("Kept, encrypted", "加密保存")}</Badge>
                  : dataSettings.statement_retention === "discard_after_import"
                    ? <Badge key="o" tone="neutral">{t("Deleted after import", "导入后删除")}</Badge>
                    : <span key="o" className="text-fg-3">{t("Not reported", "未报告")}</span>],
                [t("Automatic snapshots", "自动快照"), <span key="a">{t(`Every ${dataSettings.backup_frequency_hours} h · keep ${dataSettings.backup_retention_count}`, `每 ${dataSettings.backup_frequency_hours} 小时 · 保留 ${dataSettings.backup_retention_count} 份`)}</span>],
                [t("Snapshot files (.fmdb)", "快照文件（.fmdb）"), <span key="s" className="font-normal text-fg-2">{t("Restorable only on this computer, under this Windows profile", "仅可在本机、当前 Windows 用户下恢复")}</span>],
                [t("Portable backups (.fmbackup)", "便携备份（.fmbackup）"), <span key="p" className="font-normal text-fg-2">
                  {t("Password-protected", "密码保护")} · {lastPortable ? t(`last ${fmtWhen(lastPortable, lang)}`, `最近 ${fmtWhen(lastPortable, lang)}`) : t("none yet", "尚未创建")}</span>],
                [t("Backup folder", "备份文件夹"), <span key="f" className="sensitive font-mono text-[12px] font-normal text-fg-2">{backups.data?.location || "—"}</span>],
              ]} />
            )}
            {dataSettings && !lastPortable && (
              <p className="mt-3 flex items-start gap-2 rounded-md bg-surface-2 px-3 py-2 text-[12.5px] text-fg-2">
                <Info className="mt-px size-4 shrink-0 text-fg-3" />
                <span>{t("Snapshots don't survive a reinstall of Windows. Keep a portable backup somewhere else as well.", "快照无法在重装 Windows 后使用，请另外保存一份便携备份。")}{" "}
                  <button type="button" className="font-medium text-primary hover:underline" onClick={() => setPortableOpen(true)}>{t("Create one", "立即创建")}</button></span>
              </p>
            )}
          </CardBody>
        </Card>
      </div>

      {/* ---------------------------------------------------------- environment */}
      <section id="environment" className="scroll-mt-4">
        <SectionTitle>{t("Environment", "环境")}</SectionTitle>
        {env.error ? <Card><ErrorState error={env.error} onRetry={() => env.refetch()} /></Card> : !env.data ? <LoadingBlock h={160} /> : <EnvironmentCard env={env.data} />}
      </section>

      {/* ---------------------------------------------------------- backups */}
      <section id="backups" className="scroll-mt-4">
        <SectionTitle>{t("Backups", "备份")}</SectionTitle>
        {backups.error ? <Card><ErrorState error={backups.error} onRetry={() => backups.refetch()} /></Card> : !backups.data ? <LoadingBlock h={220} /> : (
          <BackupsCard data={backups.data} creating={busy === "create"} onCreate={createBackup} onPortable={() => setPortableOpen(true)}
            onRestore={(name) => { setRestorePick({ name, n: Date.now() }); jump("restore"); }} />
        )}
      </section>

      {/* ---------------------------------------------------------- restore */}
      <section id="restore" className="scroll-mt-4">
        <SectionTitle>{t("Restore", "恢复")}</SectionTitle>
        {backups.data ? <RestoreCard backups={backups.data.backups} pick={restorePick} envName={envName} /> : backups.error ? null : <LoadingBlock h={160} />}
      </section>

      {/* ---------------------------------------------------------- quality */}
      <section id="quality" className="scroll-mt-4">
        <SectionTitle actions={<Button variant="ghost" size="xs" onClick={() => quality.refetch()} loading={quality.isFetching}><RefreshCw />{t("Re-check", "重新检查")}</Button>}>
          {t("Data quality", "数据质量")}
        </SectionTitle>
        {quality.error ? <Card><ErrorState error={quality.error} onRetry={() => quality.refetch()} /></Card> : !quality.data ? <LoadingBlock h={260} /> : <QualityCard d={quality.data} checks={checks} />}
      </section>

      {/* ---------------------------------------------------------- export & maintenance */}
      <section id="export" className="scroll-mt-4">
        <SectionTitle>{t("Export and maintenance", "导出与维护")}</SectionTitle>
        <ExportMaintenance envName={envName} />
      </section>

      {/* ---------------------------------------------------------- samples */}
      <section id="samples" className="scroll-mt-4">
        <SectionTitle>{t("Sample statements", "示例账单")}</SectionTitle>
        <SamplesCard />
      </section>

      {/* ---------------------------------------------------------- logs */}
      <section id="logs" className="scroll-mt-4 pb-2">
        <SectionTitle>{t("Application log", "应用日志")}</SectionTitle>
        <LogsCard />
      </section>

      <PortableDialog open={portableOpen} onClose={() => setPortableOpen(false)} />
    </div>
  );
}

/* ================================================================== environment */
function EnvironmentCard({ env }: { env: Env }) {
  const t = useT();
  const confirm = useConfirm();
  const refresh = useInvalidateAll();
  const { session } = useApp();
  const { busy, run } = useBusy();
  const demo = useQuery({
    queryKey: ["demo-status"], queryFn: () => api.get<DemoStatus>("/api/demo/status"),
    refetchInterval: (q) => (q.state.data?.status === "running" ? 1500 : false),
  });
  const prev = useRef<string | undefined>(undefined);
  const status = demo.data?.status;
  useEffect(() => {
    if (prev.current === "running" && status && status !== "running") {
      void refresh();
      if (status === "done") toast.success(t("Demo data is ready", "演示数据已就绪"));
    }
    prev.current = status;
  }, [status, refresh, t]);

  const relock = session?.lock_configured ? t(" App lock is on, so you'll be asked to unlock again.", " 已启用应用锁，切换后需要重新解锁。") : "";
  const switchTo = async (name: string) => {
    const toDemo = name === "demo";
    const ok = await confirm({
      title: toDemo ? t("Open the demo environment?", "进入演示环境？") : t(`Switch to ${envLabel(name)[0].toLowerCase()} data?`, `切换到${envLabel(name)[1]}数据？`),
      body: toDemo
        ? t("The app reloads with synthetic sample data, generated the first time you open it. Your personal data stays untouched in its own database." + relock,
          "应用将重新加载并显示合成示例数据（首次进入时自动生成）。您的个人数据保存在独立数据库中，不受影响。" + relock)
        : t("The app reloads with your personal data. Demo data stays in its own database until you reset it." + relock,
          "应用将重新加载并显示您的个人数据。演示数据保留在独立数据库中，直到您重置它。" + relock),
      confirmLabel: toDemo ? t("Open demo", "进入演示") : t("Switch", "切换"),
    });
    if (!ok) return;
    await run(`switch-${name}`, async () => {
      if (toDemo) await api.post("/api/demo/enter");
      else await api.post("/api/environment/switch", { name });
      hardReload("/data#environment");
    });
  };
  const reset = async () => {
    const ok = await confirm({
      title: t("Reset demo data?", "重置演示数据？"),
      body: t("Deletes the demo database and generates a fresh synthetic data set. Your personal data is not touched.", "将删除演示数据库并重新生成一套合成数据。您的个人数据不受影响。"),
      confirmLabel: t("Reset demo", "重置演示"), danger: true,
    });
    if (!ok) return;
    await run("reset", async () => {
      await api.post("/api/demo/reset");
      toast.success(t("Generating fresh demo data…", "正在生成新的演示数据…"));
      await demo.refetch();
      await refresh();
    });
  };

  const names = env.available.length ? env.available : ["personal", "demo"];
  return (
    <Card>
      <CardHeader title={t("Personal and demo data", "个人数据与演示数据")}
        subtitle={t("Each environment has its own folder, database, settings and backups. Switching never copies or mixes records.", "每个环境都有独立的文件夹、数据库、设置和备份。切换环境绝不会复制或混合数据。")} />
      <CardBody>
        <div className="grid gap-3 md:grid-cols-2">
          {names.map((name) => {
            const active = env.active === name;
            const isDemo = name === "demo";
            const label = envLabel(name);
            return (
              <div key={name} className={cn("flex min-w-0 flex-col rounded-lg border p-4", active ? "border-primary/50 bg-primary-soft/30" : "border-border")}>
                <div className="flex items-start gap-3">
                  <span className={cn("flex size-9 shrink-0 items-center justify-center rounded-lg [&_svg]:size-[18px]", active ? "bg-primary-soft text-primary" : "bg-surface-3 text-fg-2")}>
                    {isDemo ? <FlaskConical /> : <User />}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <h3 className="text-[13.5px] font-semibold text-fg">{isDemo ? t("Demo", "演示") : t(`${label[0]} data`, `${label[1]}数据`)}</h3>
                      {active && <Badge tone="primary">{t("Active", "当前")}</Badge>}
                      {isDemo && <Badge tone="warning">{t("Synthetic", "合成数据")}</Badge>}
                    </div>
                    <p className="mt-1 text-[12.5px] leading-relaxed text-fg-3">
                      {isDemo
                        ? t("Fictional accounts, statements and transactions for exploring the app. Not real money, and never mixed with your personal data.", "用于体验应用的虚构账户、账单和交易。不是真实资金，也绝不会与您的个人数据混合。")
                        : t("Your own statements, accounts, rules and history.", "您自己的账单、账户、规则和历史记录。")}
                    </p>
                  </div>
                </div>
                {isDemo && active && <DemoState q={demo} />}
                <div className="mt-auto flex flex-wrap gap-2 pt-3">
                  {!active && (
                    <Button size="sm" variant={isDemo ? "outline" : "primary"} loading={busy === `switch-${name}`} disabled={!!busy || demo.data?.status === "running"} onClick={() => switchTo(name)}>
                      {isDemo ? <FlaskConical /> : <User />}
                      {isDemo ? t("Open demo", "进入演示") : name === "personal" ? t("Switch to personal data", "切换到个人数据") : t(`Switch to ${label[0]}`, `切换到${label[1]}`)}
                    </Button>
                  )}
                  {isDemo && active && (
                    <Button size="sm" variant="danger-outline" loading={busy === "reset"} disabled={!!busy || demo.data?.status === "running"} onClick={reset}>
                      <RefreshCw />{demo.data?.has_data === false ? t("Generate demo data", "生成演示数据") : t("Reset demo data", "重置演示数据")}
                    </Button>
                  )}
                  {active && !isDemo && <span className="text-[12px] text-fg-3">{t("You're working with your own data.", "您正在使用自己的数据。")}</span>}
                </div>
              </div>
            );
          })}
        </div>
        <p className="mt-3 text-[12px] text-fg-3">
          {t("All environments are stored under", "所有环境均保存在")} <span className="sensitive font-mono text-[11.5px] text-fg-2 [overflow-wrap:anywhere]">{env.root}</span>
        </p>
      </CardBody>
    </Card>
  );
}

function DemoState({ q }: { q: { data?: DemoStatus; error: unknown; refetch: () => unknown } }) {
  const t = useT();
  if (q.error) return <p className="mt-3 text-[12.5px] text-danger">{t("Demo status unavailable.", "无法获取演示状态。")}</p>;
  const d = q.data;
  if (!d) return null;
  if (d.status === "running") {
    return (
      <div className="mt-3 rounded-md bg-surface-2 px-3 py-2 text-[12.5px] text-fg-2" role="status">
        <p className="flex items-center gap-2 font-medium text-fg"><Loader2 className="size-3.5 animate-spin text-primary" />{t("Generating synthetic data…", "正在生成合成数据…")}</p>
        {d.message && <p className="mt-0.5 pl-5.5 text-fg-3">{d.message}</p>}
      </div>
    );
  }
  if (d.status === "error") {
    return <p className="mt-3 flex items-start gap-2 rounded-md bg-danger-soft px-3 py-2 text-[12.5px] text-danger" role="alert"><XCircle className="mt-px size-4 shrink-0" /><span>{t("Demo generation failed", "演示数据生成失败")}{d.message ? ` — ${d.message}` : ""}</span></p>;
  }
  if (d.has_data === false) {
    return <p className="mt-3 rounded-md bg-surface-2 px-3 py-2 text-[12.5px] text-fg-2">{t("The demo database is empty. Generate a synthetic data set to explore.", "演示数据库为空。生成一套合成数据即可开始体验。")}</p>;
  }
  return <p className="mt-3 flex items-center gap-2 text-[12.5px] text-fg-2"><CheckCircle2 className="size-3.5 text-positive" />{t("Synthetic data loaded.", "合成数据已加载。")} <Link to="/" className="font-medium text-primary hover:underline">{t("Open dashboard", "打开仪表盘")}</Link></p>;
}

/* ================================================================== backups */
function BackupsCard({ data, creating, onCreate, onPortable, onRestore }: {
  data: BackupList; creating: boolean; onCreate: () => void; onPortable: () => void; onRestore: (name: string) => void;
}) {
  const t = useT();
  const { lang } = useApp();
  const confirm = useConfirm();
  const refresh = useInvalidateAll();
  const { busy, run } = useBusy();
  const [all, setAll] = useState(false);
  const list = data.backups;
  const shown = all ? list : list.slice(0, 8);
  const total = list.reduce((s, b) => s + (b.exists ? b.size_bytes : 0), 0);

  const del = async (b: Backup) => {
    const ok = await confirm({
      title: t("Delete this backup?", "删除此备份？"),
      body: <>
        <p>{t("The file is removed from the backup folder and can't be recovered.", "该文件将从备份文件夹中删除，无法恢复。")}</p>
        <p className="mt-2 font-mono text-[12px] text-fg-3 [overflow-wrap:anywhere]">{b.file_name}</p>
      </>,
      confirmLabel: t("Delete backup", "删除备份"), danger: true,
    });
    if (!ok) return;
    await run(`del-${b.file_name}`, async () => {
      await api.del("/api/backups/" + encodeURIComponent(b.file_name));
      toast.success(t("Backup deleted", "备份已删除"));
      await refresh();
    });
  };
  const dl = (b: Backup) => run(`dl-${b.file_name}`, async () => {
    await download("GET", "/api/backups/download/" + encodeURIComponent(b.file_name), undefined, b.file_name);
  });

  return (
    <Card className="min-w-0 overflow-hidden">
      <CardHeader title={t("Saved backups", "已保存的备份")}
        subtitle={list.length ? t(`${list.length} file${list.length === 1 ? "" : "s"} · ${fmtBytes(total)}`, `${list.length} 个文件 · ${fmtBytes(total)}`) : undefined} />
      <div className="grid gap-2 px-4 pb-3 sm:grid-cols-2">
        <div className="flex items-start gap-2.5 rounded-md bg-surface-2 px-3 py-2">
          <DatabaseBackup className="mt-0.5 size-4 shrink-0 text-fg-3" />
          <p className="text-[12px] leading-relaxed text-fg-2"><b className="font-semibold text-fg">{t("Snapshots", "快照")}</b> · {t("made automatically and before risky changes. Restorable only on this computer, under this Windows profile.", "自动创建，并在高风险操作前创建。仅可在本机、当前 Windows 用户下恢复。")}{" "}
            <button type="button" disabled={creating} onClick={onCreate} className="font-medium text-primary hover:underline disabled:opacity-50">{creating ? t("Creating…", "创建中…") : t("Create one now", "立即创建")}</button></p>
        </div>
        <div className="flex items-start gap-2.5 rounded-md bg-surface-2 px-3 py-2">
          <KeyRound className="mt-0.5 size-4 shrink-0 text-fg-3" />
          <p className="text-[12px] leading-relaxed text-fg-2"><b className="font-semibold text-fg">{t("Portable backups", "便携备份")}</b> · {t("protected by a password you choose and restorable on any computer. The password can't be recovered.", "由您设定的密码保护，可在任何电脑上恢复。密码无法找回。")}{" "}
            <button type="button" onClick={onPortable} className="font-medium text-primary hover:underline">{t("Create one", "立即创建")}</button></p>
        </div>
      </div>
      {list.length === 0 ? (
        <EmptyState compact icon={<DatabaseBackup />} title={t("No backups yet", "暂无备份")}
          body={t("Create a snapshot now, or a portable backup you can keep on another drive.", "立即创建快照，或创建一份可保存在其他磁盘上的便携备份。")}
          action={<Button variant="primary" size="sm" loading={creating} onClick={onCreate}><DatabaseBackup />{t("Create backup", "立即备份")}</Button>} />
      ) : (
        <>
          <div className="overflow-x-auto border-t border-border">
            <table className="data-table w-full min-w-[760px] text-[13px]">
              <thead>
                <tr>
                  <th className="text-left">{t("Created", "创建时间")}</th>
                  <th className="text-left">{t("Type", "类型")}</th>
                  <th className="text-right">{t("Size", "大小")}</th>
                  <th className="text-left">{t("Status", "状态")}</th>
                  <th className="text-left">{t("Note", "说明")}</th>
                  <th className="text-right"><span className="sr-only">{t("Actions", "操作")}</span></th>
                </tr>
              </thead>
              <tbody>
                {shown.map((b) => {
                  const k = kindLabel(b, t);
                  return (
                    <tr key={b.file_name}>
                      <td className="whitespace-nowrap">
                        <span className="font-medium text-fg">{fmtWhen(backupDate(b), lang)}</span>
                        <span className="block max-w-[260px] truncate font-mono text-[11px] text-fg-3" title={b.file_name}>{b.file_name}</span>
                      </td>
                      <td><Badge tone={k.tone}>{isPortable(b) && <KeyRound className="size-3" />}{k.label}</Badge></td>
                      <td className="num whitespace-nowrap text-right text-fg-2">{fmtBytes(b.size_bytes)}</td>
                      <td>
                        <div className="flex flex-wrap gap-1">
                          {!b.exists ? <Badge tone="danger">{t("File missing", "文件缺失")}</Badge>
                            : b.verified ? <Badge tone="success">{t("Verified", "已校验")}</Badge>
                              : b.verified === false ? <Badge tone="warning">{t("Not verified", "未校验")}</Badge>
                                : <Badge tone="neutral">{t("Unrecorded", "未登记")}</Badge>}
                          {b.includes_statements && <Badge tone="info">{t("With originals", "含原始文件")}</Badge>}
                        </div>
                      </td>
                      <td className="max-w-[220px] truncate text-fg-2" title={noteText(b.note, lang)}>{noteText(b.note, lang) || "—"}</td>
                      <td className="text-right">
                        <div className="inline-flex items-center gap-0.5">
                          <Tip content={t("Download", "下载")}>
                            <Button variant="ghost" size="icon-sm" aria-label={t("Download", "下载")} disabled={!b.exists} loading={busy === `dl-${b.file_name}`} onClick={() => dl(b)}>{busy !== `dl-${b.file_name}` && <Download />}</Button>
                          </Tip>
                          <Tip content={t("Restore from this backup", "从此备份恢复")}>
                            <Button variant="ghost" size="icon-sm" aria-label={t("Restore from this backup", "从此备份恢复")} disabled={!b.exists} onClick={() => onRestore(b.file_name)}><ArchiveRestore /></Button>
                          </Tip>
                          <Tip content={t("Delete", "删除")}>
                            <Button variant="ghost" size="icon-sm" className="hover:text-danger" aria-label={t("Delete backup", "删除备份")} loading={busy === `del-${b.file_name}`} onClick={() => del(b)}>{busy !== `del-${b.file_name}` && <Trash2 />}</Button>
                          </Tip>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {list.length > 8 && (
            <div className="border-t border-border px-4 py-2 text-center">
              <Button variant="ghost" size="xs" onClick={() => setAll(!all)}>
                {all ? <ChevronDown className="rotate-180" /> : <ChevronDown />}{all ? t("Show fewer", "收起") : t(`Show all ${list.length}`, `显示全部 ${list.length} 个`)}
              </Button>
            </div>
          )}
        </>
      )}
      <p className="border-t border-border px-4 py-2.5 text-[12px] text-fg-3">
        {t("Folder:", "文件夹：")} <span className="sensitive font-mono text-[11.5px] text-fg-2 [overflow-wrap:anywhere]">{data.location}</span>
      </p>
    </Card>
  );
}

function PortableDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useT();
  const refresh = useInvalidateAll();
  const [pw, setPw] = useState("");
  const [again, setAgain] = useState("");
  const [originals, setOriginals] = useState(true);
  const [busy, setBusy] = useState(false);
  // The passphrase lives only in this component's memory and is cleared whenever the dialog closes.
  useEffect(() => {
    if (!open) {
      setPw("");
      setAgain("");
      setOriginals(true);
    }
  }, [open]);
  const s = strength(pw);
  const mismatch = again.length > 0 && again !== pw;
  const valid = pw.length >= 8 && pw === again;
  const submit = async () => {
    if (!valid || busy) return;
    setBusy(true);
    try {
      const r = await api.post<{ file_name: string; size_bytes: number }>("/api/backups/portable", { password: pw, include_statements: originals });
      setPw("");
      setAgain("");
      await download("GET", "/api/backups/download/" + encodeURIComponent(r.file_name), undefined, r.file_name);
      toast.success(t("Portable backup created", "便携备份已创建"), { description: t(`${r.file_name} · ${fmtBytes(r.size_bytes)} — also kept in the backup folder`, `${r.file_name} · ${fmtBytes(r.size_bytes)} — 备份文件夹中也保留了一份`) });
      await refresh();
      onClose();
    } catch (e: any) {
      toast.error(e?.message || String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={open} onOpenChange={(o) => !o && !busy && onClose()} title={t("Create a portable backup", "创建便携备份")}
      description={t("An encrypted file you can restore on any computer. It downloads when ready.", "可在任何电脑上恢复的加密文件，生成后会自动下载。")}
      footer={<>
        <Button variant="ghost" onClick={onClose} disabled={busy}>{t("Cancel", "取消")}</Button>
        <Button variant="primary" loading={busy} disabled={!valid} onClick={submit}><Download />{t("Create and download", "创建并下载")}</Button>
      </>}>
      <form className="space-y-3.5" autoComplete="off" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <Field label={t("Backup password", "备份密码")} htmlFor="pb-pw"
          hint={t("12 or more characters is better — a phrase of several unrelated words works well.", "建议 12 个字符以上 — 由几个不相关的词组成的短语效果很好。")}>
          <Input id="pb-pw" type="password" autoComplete="new-password" autoFocus value={pw} onChange={(e) => setPw(e.target.value)} />
        </Field>
        {pw && (
          <div className="-mt-1 flex items-center gap-2.5" aria-live="polite">
            <ProgressBar value={s.score} tone={s.tone} className="max-w-[160px]" />
            <span className={cn("text-xs", s.tone === "danger" ? "text-danger" : s.tone === "warning" ? "text-warning" : s.tone === "success" ? "text-positive" : "text-fg-2")}>{t(s.l[0], s.l[1])}</span>
          </div>
        )}
        <Field label={t("Repeat password", "再次输入密码")} htmlFor="pb-again" error={mismatch ? t("Passwords don't match", "两次输入的密码不一致") : undefined}>
          <Input id="pb-again" type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} aria-invalid={mismatch || undefined} />
        </Field>
        <label className="flex cursor-pointer items-start gap-2.5 text-[13px] text-fg-2">
          <Checkbox className="mt-0.5" checked={originals} onChange={setOriginals} label={t("Include original statement files", "包含原始账单文件")} />
          <span>{t("Include original statement files", "包含原始账单文件")}<span className="block text-xs text-fg-3">{t("Larger file, but source previews and reprocessing keep working after a restore.", "文件更大，但恢复后仍可预览原件和重新处理账单。")}</span></span>
        </label>
        <div className="flex items-start gap-2 rounded-md border border-warning/30 bg-warning-soft px-3 py-2 text-[12.5px] text-warning">
          <AlertTriangle className="mt-px size-4 shrink-0" />
          <span>{t("Store this password somewhere safe, separate from the file. It is not saved anywhere and can't be recovered — without it the backup can't be opened. The app lock password is never included.", "请将密码与备份文件分开妥善保存。密码不会被保存，也无法找回 — 没有它就无法打开备份。备份中不含 应用锁密码。")}</span>
        </div>
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

/* ================================================================== restore */
function RestoreCard({ backups, pick, envName }: { backups: Backup[]; pick: { name: string; n: number } | null; envName: string }) {
  const t = useT();
  const { lang } = useApp();
  const confirm = useConfirm();
  const { busy, run } = useBusy();
  const [source, setSource] = useState<"saved" | "upload">("saved");
  const [fileName, setFileName] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [password, setPassword] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [result, setResult] = useState<TestResult | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const available = backups.filter((b) => b.exists);

  useEffect(() => {
    if (!pick) return;
    setSource("saved");
    setFileName(pick.name);
    setPreview(null);
    setResult(null);
  }, [pick]);

  const chosen = available.find((b) => b.file_name === fileName);
  const portable = source === "upload" ? !!file?.name.toLowerCase().endsWith(".fmbackup") : !!chosen && isPortable(chosen);
  const canCheck = source === "upload" ? !!file : !!chosen;
  const resetSelection = () => { setPreview(null); setResult(null); };

  const check = () => run("preview", async () => {
    resetSelection();
    const f = new FormData();
    if (source === "upload" && file) f.append("file", file);
    else f.append("file_name", fileName);
    if (password) f.append("password", password);
    const p = await api.upload<Preview>("/api/backups/restore/preview", f);
    setPassword("");
    setPreview(p);
  });
  // Each preview token is single-use on the server: it is consumed by a test or a real restore, even if that fails.
  const test = () => run("test", async () => {
    try {
      const r = await api.post<TestResult>("/api/backups/restore", { target: "test", token: preview!.token });
      setResult(r);
      toast.success(t("Test restore passed", "测试恢复通过"));
    } finally {
      setPreview(null);
    }
  });
  const replace = async () => {
    if (!preview) return;
    const ok = await confirm({
      title: t(`Replace your ${envName.toLowerCase()} data with this backup?`, `用此备份替换${envName}数据？`),
      body: <div className="space-y-2">
        <p>{t("Every account, transaction, statement and setting in this environment is replaced by the backup's contents.", "此环境中的所有账户、交易、账单和设置都将被备份内容替换。")}</p>
        <p>{t("A pre-restore snapshot of your current data is taken first and appears in the backup list, so this can be undone. The app reloads when finished.", "系统会先为当前数据创建一份恢复前快照（显示在备份列表中），因此可以撤销。完成后应用将重新加载。")}</p>
      </div>,
      confirmLabel: t("Replace data", "替换数据"), danger: true, typeToConfirm: "RESTORE",
    });
    if (!ok) return;
    await run("replace", async () => {
      try {
        const r = await api.post<{ restored: boolean; pre_restore_snapshot: string }>("/api/backups/restore", { target: "current", confirm: "RESTORE", token: preview.token });
        toast.success(t("Backup restored", "备份已恢复"), { description: t(`Pre-restore snapshot: ${r.pre_restore_snapshot}`, `恢复前快照：${r.pre_restore_snapshot}`) });
        setTimeout(() => hardReload("/data#backups"), 1200);
      } finally {
        setPreview(null);
      }
    });
  };

  const countKeys = preview ? Object.keys(COUNT_LABEL).filter((k) => preview.counts[k] !== undefined) : [];
  return (
    <Card className="min-w-0">
      <CardHeader icon={<ArchiveRestore className="size-4 text-fg-3" />} title={t("Restore from a backup", "从备份恢复")}
        subtitle={t("Check a backup first — nothing changes until you confirm. A test restore proves a backup works without touching your data.", "请先检查备份 — 在您确认前不会做任何更改。测试恢复可验证备份是否可用，且不影响当前数据。")} />
      <CardBody>
        <div className="grid gap-3 sm:grid-cols-2 sm:items-end xl:grid-cols-[auto_minmax(0,1fr)_minmax(0,220px)_auto]">
          <Field label={t("Source", "来源")}>
            <Segmented value={source} onChange={(v) => { setSource(v); resetSelection(); }} options={[
              { value: "saved", label: t("Saved backup", "已保存的备份") }, { value: "upload", label: t("Upload a file", "上传文件") },
            ]} />
          </Field>
          {source === "saved" ? (
            <Field label={t("Backup", "备份")}>
              <Select value={fileName} onChange={(v) => { setFileName(v); resetSelection(); }} placeholder={available.length ? t("Choose a backup…", "选择备份…") : t("No saved backups", "没有已保存的备份")}
                disabled={!available.length} ariaLabel={t("Backup", "备份")}
                options={available.map((b) => ({ value: b.file_name, label: `${fmtWhen(backupDate(b), lang)} · ${kindLabel(b, t).label}`, hint: fmtBytes(b.size_bytes) }))} />
            </Field>
          ) : (
            <Field label={t("Backup file", "备份文件")}>
              <input ref={fileRef} type="file" hidden accept=".fmdb,.fmbackup" aria-label={t("Backup file", "备份文件")}
                onChange={(e) => { setFile(e.target.files?.[0] || null); resetSelection(); e.target.value = ""; }} />
              <div className="flex min-w-0 items-center gap-2">
                <Button variant="outline" onClick={() => fileRef.current?.click()}><Upload />{t("Choose file", "选择文件")}</Button>
                <span className={cn("min-w-0 truncate text-[13px]", file ? "text-fg" : "text-fg-3")} title={file?.name}>{file ? `${file.name} · ${fmtBytes(file.size)}` : ".fmdb · .fmbackup"}</span>
              </div>
            </Field>
          )}
          <Field label={t("Backup password", "备份密码")} htmlFor="restore-pw">
            <Input id="restore-pw" type="password" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)}
              placeholder={portable ? t("Required for portable backups", "便携备份必填") : t("Only for portable backups", "仅便携备份需要")} />
          </Field>
          <div className="flex items-end">
            <Button variant="primary" loading={busy === "preview"} disabled={!canCheck || (portable && !password)} onClick={check}><ShieldCheck />{t("Check backup", "检查备份")}</Button>
          </div>
        </div>

        {preview && (
          <div className="mt-4 overflow-hidden rounded-lg border border-border">
            <div className="flex flex-wrap items-center gap-1.5 border-b border-border bg-surface-2/60 px-4 py-2.5">
              <Badge tone={preview.kind === "portable" ? "primary" : "neutral"}>{preview.kind === "portable" ? t("Portable backup", "便携备份") : t("Local snapshot", "本机快照")}</Badge>
              <Badge tone={preview.integrity === "ok" ? "success" : "danger"}>{preview.integrity === "ok" ? t("Integrity OK", "完整性正常") : t("Integrity check failed", "完整性检查失败")}</Badge>
              <Badge tone={preview.compatible ? "success" : "danger"}>{preview.compatible ? t("Compatible", "兼容") : t("Not restorable", "无法恢复")}</Badge>
              {preview.compatible && preview.needs_upgrade && <Badge tone="info">{t("Upgraded to the current format on restore", "恢复时将升级到当前格式")}</Badge>}
              {preview.manifest?.created_at && <span className="ml-auto text-xs text-fg-3">{t("Made", "创建于")} {fmtWhen(new Date(preview.manifest.created_at), lang)}{preview.manifest.environment ? ` · ${t(...envLabel(String(preview.manifest.environment)))}` : ""}{preview.manifest.app_version ? ` · v${preview.manifest.app_version}` : ""}</span>}
            </div>
            <div className="overflow-x-auto">
              <table className="data-table w-full min-w-[420px] text-[13px]">
                <thead><tr><th className="text-left">{t("Records", "记录")}</th><th className="text-right">{t("In backup", "备份中")}</th><th className="text-right">{t(`Current ${envName.toLowerCase()} data`, `当前${envName}数据`)}</th></tr></thead>
                <tbody>
                  {countKeys.map((k) => {
                    const cur = preview.current_counts[k];
                    const val = preview.counts[k];
                    return (
                      <tr key={k}>
                        <td className="text-fg-2">{t(COUNT_LABEL[k][0], COUNT_LABEL[k][1])}</td>
                        <td className="num text-right font-medium">{val === null || val === undefined ? "—" : fmtNumber(Number(val))}</td>
                        <td className="num text-right text-fg-2">{cur === undefined ? "—" : fmtNumber(cur)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div className="flex flex-wrap gap-x-5 gap-y-1 border-t border-border px-4 py-2.5 text-[12.5px] text-fg-2">
              {preview.counts.first_date && <span>{t("Period", "期间")}: <b className="font-medium text-fg">{fmtDate(String(preview.counts.first_date), lang)} – {fmtDate(String(preview.counts.last_date || preview.counts.first_date), lang)}</b></span>}
              <span>{t("Original statement files", "原始账单文件")}: <b className="num font-medium text-fg">{preview.kind === "portable" || preview.statement_files > 0 ? fmtNumber(preview.statement_files) : t("kept in place", "保留现有文件")}</b></span>
              {typeof preview.counts.checksum_base_minor === "number" && (
                <span>{t("Net amount checksum", "净额校验值")}: <Money minor={preview.counts.checksum_base_minor} className="font-medium text-fg" /></span>
              )}
            </div>
            {!preview.compatible && (
              <p className="flex items-start gap-2 border-t border-danger/30 bg-danger-soft px-4 py-2.5 text-[12.5px] text-danger" role="alert">
                <XCircle className="mt-px size-4 shrink-0" />{t("This backup can't be restored: the integrity check failed or its format version is unknown.", "此备份无法恢复：完整性检查失败或格式版本未知。")}
              </p>
            )}
            <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border px-4 py-3">
              <Button variant="ghost" onClick={() => setPreview(null)} disabled={!!busy}>{t("Cancel", "取消")}</Button>
              {preview.compatible && <>
                <Button variant="outline" loading={busy === "test"} disabled={!!busy} onClick={test}><ShieldCheck />{t("Test restore", "测试恢复")}</Button>
                <Button variant="danger" loading={busy === "replace"} disabled={!!busy} onClick={replace}><ArchiveRestore />{t(`Replace ${envName.toLowerCase()} data…`, `替换${envName}数据…`)}</Button>
              </>}
            </div>
          </div>
        )}

        {result && (
          <div className="mt-4 rounded-lg border border-positive/30 bg-success-soft/50 p-4" role="status">
            <p className="flex items-center gap-2 text-[13.5px] font-semibold text-positive"><CheckCircle2 className="size-4" />{t("Test restore passed", "测试恢复通过")}</p>
            <p className="mt-1 text-[12.5px] leading-relaxed text-fg-2">
              {t("The backup was restored into an isolated copy and every total recalculated. Your current data was not changed. To replace your data, check the backup again — each check can be used once.", "备份已恢复到隔离副本并重新计算了所有合计，当前数据未被更改。如需替换数据，请重新检查备份 — 每次检查只能使用一次。")}
            </p>
            <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2.5 sm:grid-cols-3 lg:grid-cols-6">
              {([
                [t("Transactions", "交易"), <span className="num">{fmtNumber(result.transactions)}</span>],
                [t("Linked pairs", "关联记录"), <span className="num">{fmtNumber(result.relationships)}</span>],
                [t("Period", "期间"), result.period?.[0] && result.period[0] !== "None" ? `${fmtDate(result.period[0], lang)} – ${fmtDate(result.period[1], lang)}` : "—"],
                [t("Income", "收入"), <Money minor={result.totals?.income_minor} />],
                [t("Expenses", "支出"), <Money minor={result.totals?.expense_minor} />],
                [t("Net savings", "净储蓄"), <Money minor={result.totals?.net_savings_minor} />],
              ] as [string, ReactNode][]).map(([k, v]) => (
                <div key={k} className="min-w-0"><dt className="text-[11.5px] text-fg-3">{k}</dt><dd className="truncate text-[13.5px] font-semibold text-fg">{v}</dd></div>
              ))}
            </dl>
          </div>
        )}
      </CardBody>
    </Card>
  );
}

/* ================================================================== data quality */
interface Check { id: string; tone: Tone; title: string; body: string; count: number | null; detail?: ReactNode; to?: string; cta?: string }

function buildChecks(d: Quality, t: (en: string, zh: string) => string, lang: "en" | "zh"): Check[] {
  const allTime = { start: "2000-01-01", end: isoDate(new Date()) };
  const ledger = (extra: Record<string, string>) => "/transactions" + qs({ ...allTime, ...extra });
  const warn = (n: number, tone: Tone = "warning"): Tone => (n > 0 ? tone : "success");
  const rec = d.reconciliation || {};
  const mismatch = rec.mismatch || 0;
  const soft = (rec.partially_reconciled || 0) + (rec.requires_review || 0);
  const extraction = (d.low_confidence_extractions || 0) + (d.invalid_records || 0);
  const out: Check[] = [
    {
      id: "review", tone: warn(d.open_review_items), count: d.open_review_items, title: t("Review queue", "审核队列"),
      body: d.open_review_items ? t("Items waiting for your decision.", "等待您处理的项目。") : t("Nothing is waiting for review.", "没有待审核的项目。"),
      to: "/review", cta: t("Open review", "打开审核"),
    },
    {
      id: "provisional", tone: warn(d.provisional_transactions), count: d.provisional_transactions, title: t("Unconfirmed transactions", "待确认交易"),
      body: t("Counted in “All data” mode and left out in “Confirmed only” mode.", "在“全部数据”模式下计入，在“仅已确认”模式下不计入。"),
      to: ledger({ review: "needs_review" }), cta: t("Show", "查看"),
    },
    {
      id: "unclassified", tone: warn(d.unclassified), count: d.unclassified, title: t("Uncategorised spending", "未分类支出"),
      body: t("Money out without a category can't appear in category breakdowns or budgets.", "没有分类的支出无法出现在分类统计或预算中。"),
      to: ledger({ uncategorised: "true" }), cta: t("Categorise", "去分类"),
    },
    {
      id: "duplicates", tone: warn(d.unresolved_duplicates, "danger"), count: d.unresolved_duplicates, title: t("Possible duplicates", "疑似重复"),
      body: t("A movement imported twice would be counted twice until resolved.", "同一笔交易被导入两次时，在处理前会被重复计算。"),
      to: "/review?group=duplicates", cta: t("Resolve", "处理"),
    },
    {
      id: "transfers", tone: warn(d.unmatched_transfers), count: d.unmatched_transfers, title: t("Transfers with unknown purpose", "用途不明的转账"),
      body: t("Payments to other people where it isn't known whether they are spending.", "转给他人的款项，尚不清楚是否属于支出。"),
      to: "/review?group=transfers", cta: t("Set purpose", "设置用途"),
    },
    {
      id: "links", tone: warn(d.suggested_links, "info"), count: d.suggested_links, title: t("Suggested links", "建议关联"),
      body: t("Possible transfer pairs and card repayments waiting for confirmation.", "等待确认的疑似转账配对和信用卡还款。"),
      to: "/review?group=transfers", cta: t("Confirm", "确认"),
    },
    d.statements === 0
      ? { id: "recon", tone: "neutral", count: null, title: t("Statement balances", "账单余额核对"), body: t("No statements imported yet.", "尚未导入账单。"), to: "/import", cta: t("Import", "导入") }
      : {
        id: "recon", tone: mismatch ? "danger" : soft ? "warning" : "success", count: mismatch + soft, title: t("Statement balances", "账单余额核对"),
        body: mismatch || soft
          ? t("Some statements' transactions don't add up to their printed balances.", "部分账单的交易合计与账单上的余额不一致。")
          : t("Imported transactions add up to every statement's printed balances.", "所有账单的交易合计均与账单余额一致。"),
        detail: (
          <div className="mt-1.5 flex flex-wrap gap-1">
            {Object.entries(rec).filter(([, n]) => n > 0).map(([k, n]) => {
              const r = RECON[k];
              return <Badge key={k} tone={r?.tone || "neutral"}>{r ? t(r.l[0], r.l[1]) : t("Other", "其他")} · <span className="num">{n}</span></Badge>;
            })}
          </div>
        ),
        to: "/history", cta: t("Open history", "查看历史"),
      },
    {
      id: "coverage", tone: warn(d.missing_months), count: d.missing_months, title: t("Missing statements", "缺失账单"),
      body: t("Account-months in the last year with no statement. Totals for those months may be understated.", "过去一年中没有账单的账户月份，这些月份的合计可能偏低。"),
      to: "/history", cta: t("See coverage", "查看覆盖"),
    },
    {
      id: "fx", tone: warn(d.missing_exchange_rates, "danger"), count: d.missing_exchange_rates, title: t("Missing exchange rates", "缺少汇率"),
      body: t("Foreign-currency transactions without a rate are left out of totals.", "缺少汇率的外币交易不计入合计。"),
      to: "/review?group=currency", cta: t("Add rates", "补充汇率"),
    },
    {
      id: "balances", tone: warn(d.stale_balances.length), count: d.stale_balances.length, title: t("Out-of-date balances", "余额过期"),
      body: t("Accounts without a balance in the last 45 days.", "45 天内没有余额记录的账户。"),
      detail: d.stale_balances.length ? (
        <ul className="mt-1.5 flex flex-wrap gap-1">
          {d.stale_balances.slice(0, 8).map((a) => (
            <li key={a.account_id}><Badge tone="outline"><span className="sensitive">{a.account}</span> · {a.last_balance_date ? fmtDate(a.last_balance_date, lang) : t("never", "从未")}</Badge></li>
          ))}
          {d.stale_balances.length > 8 && <li className="text-[11.5px] text-fg-3">+{d.stale_balances.length - 8}</li>}
        </ul>
      ) : undefined,
      to: "/accounts", cta: t("Update", "更新"),
    },
    {
      id: "extraction", tone: d.invalid_records ? "danger" : warn(d.low_confidence_extractions), count: extraction, title: t("Extraction quality", "识别质量"),
      body: extraction
        ? t(`${d.low_confidence_extractions} low-confidence and ${d.invalid_records} invalid rows read from statements.`, `从账单读取的行中有 ${d.low_confidence_extractions} 行置信度低、${d.invalid_records} 行无效。`)
        : t("Every row read from statements passed validation.", "从账单读取的所有行均通过校验。"),
      to: "/history", cta: t("Inspect", "检查"),
    },
  ];
  return out.sort((a, b) => SEVERITY[a.tone] - SEVERITY[b.tone]);
}

function CheckRow({ c }: { c: Check }) {
  const t = useT();
  return (
    <li className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:gap-4">
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <span className="mt-0.5"><ToneIcon tone={c.tone} /></span>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-[13px] font-medium text-fg">{c.title}</span>
            <Badge tone={c.tone}>{t(STATUS_LABEL[c.tone][0], STATUS_LABEL[c.tone][1])}</Badge>
          </div>
          <p className="mt-0.5 text-xs leading-relaxed text-fg-3">{c.body}</p>
          {c.detail}
        </div>
      </div>
      <div className="flex shrink-0 items-center justify-between gap-3 pl-7 sm:justify-end sm:pl-0">
        {c.count !== null && <span className={cn("num min-w-[2.5rem] text-right text-[15px] font-semibold", c.count ? "text-fg" : "text-fg-3")}>{fmtNumber(c.count)}</span>}
        {c.to && (c.count === null || c.count > 0) && (
          <Button variant="outline" size="xs" asChild><Link to={c.to}>{c.cta}<ArrowRight /></Link></Button>
        )}
      </div>
    </li>
  );
}

function QualityCard({ d, checks }: { d: Quality; checks: Check[] }) {
  const t = useT();
  const { lang } = useApp();
  const [showPassed, setShowPassed] = useState(false);
  const open = checks.filter((c) => c.tone !== "success");
  const passed = checks.filter((c) => c.tone === "success");
  const pct = d.transactions ? Math.round((d.confirmed_transactions / d.transactions) * 100) : 0;
  return (
    <Card className="min-w-0 overflow-hidden">
      <div className="grid grid-cols-2 divide-border border-b border-border sm:grid-cols-4 sm:divide-x">
        {([
          [t("Statements", "账单"), d.statements],
          [t("Rows read", "读取行数"), d.extracted_records],
          [t("Transactions", "交易"), d.transactions],
          [t("Confirmed", "已确认"), `${pct}%`],
        ] as [string, number | string][]).map(([k, v]) => (
          <div key={k} className="px-4 py-3">
            <p className="text-[11.5px] font-medium text-fg-3">{k}</p>
            <p className="num mt-0.5 text-[18px] font-semibold tracking-[-0.01em] text-fg">{typeof v === "number" ? fmtNumber(v) : v}</p>
          </div>
        ))}
      </div>
      {open.length === 0 ? (
        <div className="flex items-center gap-3 px-4 py-4">
          <CheckCircle2 className="size-5 shrink-0 text-positive" />
          <div><p className="text-[13px] font-medium text-fg">{t("Every check passes", "所有检查均通过")}</p><p className="text-xs text-fg-3">{t("Your totals are built on complete, reconciled data.", "您的合计建立在完整且已核对的数据之上。")}</p></div>
        </div>
      ) : (
        <ul className="divide-y divide-border">{open.map((c) => <CheckRow key={c.id} c={c} />)}</ul>
      )}
      {passed.length > 0 && (
        <div className="border-t border-border">
          <button type="button" onClick={() => setShowPassed(!showPassed)} aria-expanded={showPassed}
            className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-[12.5px] font-medium text-fg-2 hover:bg-surface-2">
            {showPassed ? <ChevronDown className="size-4 text-fg-3" /> : <ChevronRight className="size-4 text-fg-3" />}
            {t(`${passed.length} passing check${passed.length === 1 ? "" : "s"}`, `${passed.length} 项检查通过`)}
          </button>
          {showPassed && <ul className="divide-y divide-border border-t border-border bg-surface-2/40">{passed.map((c) => <CheckRow key={c.id} c={c} />)}</ul>}
        </div>
      )}
      {d.notes?.length > 0 && (
        <ul className="space-y-1 border-t border-border bg-surface-2/60 px-4 py-3">
          {d.notes.map((n) => (
            <li key={n} className="flex items-start gap-2 text-[12px] leading-relaxed text-fg-3"><Info className="mt-0.5 size-3.5 shrink-0" />{lang === "zh" ? QNOTE_ZH[n] || n : n}</li>
          ))}
        </ul>
      )}
    </Card>
  );
}

/* ================================================================== export & maintenance */
function ExportMaintenance({ envName }: { envName: string }) {
  const t = useT();
  const confirm = useConfirm();
  const refresh = useInvalidateAll();
  const { busy, run } = useBusy();
  const env = envName.toLowerCase();

  const exportAll = async () => {
    const ok = await confirm({
      title: t("Export all data without encryption?", "以未加密形式导出全部数据？"),
      body: t("The ZIP contains one CSV file per database table — every account, transaction and setting in readable form. Anyone with the file can read your financial records. Delete it when you no longer need it.",
        "ZIP 文件中每个数据表对应一个 CSV 文件 — 所有账户、交易和设置均为可读格式。任何获得该文件的人都能读取您的财务记录。不再需要时请删除。"),
      confirmLabel: t("Export", "导出"),
    });
    if (!ok) return;
    await run("export", async () => {
      const name = await download("POST", "/api/data/export", undefined, "FinanceManager-data-export.zip");
      toast.success(t("Export downloaded", "已下载导出文件"), { description: name });
    });
  };
  const rebuild = () => run("rebuild", async () => {
    const r = await api.post<{ rebuilt: number }>("/api/data/rebuild");
    toast.success(t("Analytics rebuilt", "分析数据已重建"), { description: t(`${fmtNumber(r.rebuilt)} transactions recalculated`, `已重新计算 ${fmtNumber(r.rebuilt)} 笔交易`) });
    await refresh();
  });
  const wipe = async () => {
    const ok = await confirm({
      title: t(`Delete all ${env} financial data?`, `删除全部${envName}财务数据？`),
      body: <div className="space-y-2">
        <p>{t("Removes every account, transaction, imported statement and original file, rule, budget, goal, holding, insight and assistant conversation in this environment. Settings and categories are kept.",
          "将删除此环境中的所有账户、交易、已导入账单及原始文件、规则、预算、目标、持仓、洞察和助手对话。设置和分类会保留。")}</p>
        <p>{t("A verified encrypted snapshot of the ledger and retained originals is saved under Backups first. It requires this Windows account and its keys.", "系统会先备份账本及保留的原件，验证加密快照后再清空。恢复快照需要本机 Windows 账户和密钥。")}</p>
      </div>,
      confirmLabel: t("Delete all data", "删除全部数据"), danger: true, typeToConfirm: "DELETE ALL DATA",
    });
    if (!ok) return;
    await run("wipe", async () => {
      const r = await api.post<{ ok: boolean; safety_snapshot: string }>("/api/data/wipe", { confirm: "DELETE ALL DATA" });
      toast.success(t("All financial data deleted", "已删除全部财务数据"), { description: t(`Safety snapshot: ${r.safety_snapshot}`, `安全快照：${r.safety_snapshot}`) });
      setTimeout(() => hardReload("/data#backups"), 1200);
    });
  };

  return (
    <div className="space-y-3">
      <div className="grid gap-3 lg:grid-cols-2">
        <Card className="min-w-0">
          <CardHeader icon={<FileArchive className="size-4 text-fg-3" />} title={t("Export", "导出")} subtitle={t("Take your data elsewhere.", "将数据带到别处使用。")} />
          <CardBody className="space-y-3">
            <div className="flex flex-col gap-3 rounded-md border border-border p-3 sm:flex-row sm:items-center">
              <div className="min-w-0 flex-1">
                <p className="flex flex-wrap items-center gap-2 text-[13px] font-medium text-fg">{t("Everything as CSV", "全部数据（CSV）")}<Badge tone="warning">{t("Not encrypted", "未加密")}</Badge></p>
                <p className="mt-0.5 text-xs text-fg-3">{t("A ZIP archive with one CSV file per table, for spreadsheets or other tools.", "ZIP 压缩包，每个数据表一个 CSV 文件，可用于电子表格或其他工具。")}</p>
              </div>
              <Button variant="outline" size="sm" loading={busy === "export"} onClick={exportAll}><Download />{t("Export ZIP", "导出 ZIP")}</Button>
            </div>
            <div className="flex flex-col gap-3 rounded-md border border-border p-3 sm:flex-row sm:items-center">
              <div className="min-w-0 flex-1">
                <p className="text-[13px] font-medium text-fg">{t("Filtered transactions or reports", "筛选后的交易或报告")}</p>
                <p className="mt-0.5 text-xs text-fg-3">{t("Export exactly what a filter shows from Transactions, or a formatted report from Reports.", "可在“交易”中导出筛选结果，或在“报告”中导出格式化报告。")}</p>
              </div>
              <div className="flex gap-2">
                <Button variant="ghost" size="sm" asChild><Link to="/transactions">{t("Transactions", "交易")}<ArrowRight /></Link></Button>
                <Button variant="ghost" size="sm" asChild><Link to="/reports">{t("Reports", "报告")}<ArrowRight /></Link></Button>
              </div>
            </div>
          </CardBody>
        </Card>
        <Card className="min-w-0">
          <CardHeader icon={<Hammer className="size-4 text-fg-3" />} title={t("Maintenance", "维护")} subtitle={t("Safe to run at any time.", "可随时运行。")} />
          <CardBody>
            <div className="flex flex-col gap-3 rounded-md border border-border p-3 sm:flex-row sm:items-center">
              <div className="min-w-0 flex-1">
                <p className="text-[13px] font-medium text-fg">{t("Rebuild analytics", "重建分析数据")}</p>
                <p className="mt-0.5 text-xs text-fg-3">{t("Recalculates every total from the ledger using your current reporting settings. Use it if figures look stale. Your transactions are not changed.", "按当前报告设置，从账本重新计算所有合计。数字看起来过时时可使用。交易本身不会被更改。")}</p>
              </div>
              <Button variant="outline" size="sm" loading={busy === "rebuild"} onClick={rebuild}><RefreshCw />{t("Rebuild", "重建")}</Button>
            </div>
          </CardBody>
        </Card>
      </div>
      <Card className="min-w-0 border-danger/30">
        <div className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center">
          <span className="hidden size-9 shrink-0 items-center justify-center rounded-lg bg-danger-soft text-danger sm:flex"><AlertTriangle className="size-[18px]" /></span>
          <div className="min-w-0 flex-1">
            <p className="text-[13.5px] font-semibold text-fg">{t(`Delete all ${env} financial data`, `删除全部${envName}财务数据`)}</p>
            <p className="mt-0.5 text-xs leading-relaxed text-fg-3">
              {t("Removes accounts, transactions, statements and their originals, rules and history in this environment. Settings and categories are kept, and a safety snapshot is created first.", "删除此环境中的账户、交易、账单及原始文件、规则和历史记录。设置和分类会保留，并会先创建安全快照。")}
            </p>
          </div>
          <Button variant="danger-outline" size="sm" loading={busy === "wipe"} onClick={wipe}><Trash2 />{t("Delete all data…", "删除全部数据…")}</Button>
        </div>
      </Card>
    </div>
  );
}

/* ================================================================== samples */
function sampleIcon(name: string) {
  const ext = name.toLowerCase().split(".").pop() || "";
  if (["csv", "xlsx", "xls"].includes(ext)) return FileSpreadsheet;
  if (["png", "jpg", "jpeg"].includes(ext)) return ImageIcon;
  return FileText;
}

function SamplesCard() {
  const t = useT();
  const { busy, run } = useBusy();
  const q = useQuery({ queryKey: ["samples"], queryFn: () => api.get<Sample[]>("/api/samples"), staleTime: 5 * 60_000 });
  const groups = useMemo(() => {
    const m = new Map<string, Sample[]>();
    for (const s of q.data || []) {
      if (!m.has(s.folder)) m.set(s.folder, []);
      m.get(s.folder)!.push(s);
    }
    const rank = (f: string) => (FOLDER_ORDER.includes(f) ? FOLDER_ORDER.indexOf(f) : FOLDER_ORDER.length);
    return [...m.entries()].sort((a, b) => rank(a[0]) - rank(b[0]));
  }, [q.data]);
  const get = (s: Sample) => run(`s-${s.name}`, async () => { await download("GET", "/api/samples/" + encodeURIComponent(s.name), undefined, s.name); });
  return (
    <Card className="min-w-0">
      <CardHeader icon={<FlaskConical className="size-4 text-fg-3" />} title={t("Synthetic statements for trying the importer", "用于试用导入功能的合成账单")}
        subtitle={t("Every file is fictional — names, account numbers and amounts are made up. Passwords for the protected files are in samples/README.md.", "所有文件均为虚构 — 姓名、账号和金额都是编造的。加密文件的密码见 samples/README.md。")}
        actions={<Button variant="link" size="sm" asChild><Link to="/import">{t("Open import", "打开导入")}<ArrowRight /></Link></Button>} />
      <CardBody>
        {q.error ? <ErrorState error={q.error} onRetry={() => q.refetch()} /> : q.isLoading ? <LoadingBlock h={160} /> : groups.length === 0 ? (
          <EmptyState compact icon={<FileText />} title={t("No sample files found", "未找到示例文件")} body={t("The samples folder isn't present in this installation. You can still import your own statements.", "此安装中没有示例文件夹。您仍可导入自己的账单。")}
            action={<Button size="sm" variant="outline" asChild><Link to="/import">{t("Import statements", "导入账单")}</Link></Button>} />
        ) : (
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            {groups.map(([folder, files]) => (
              <div key={folder} className="min-w-0">
                <p className="mb-1.5 text-[11.5px] font-semibold text-fg-3">{FOLDER[folder] ? t(FOLDER[folder][0], FOLDER[folder][1]) : t("Other", "其他")} · {files.length}</p>
                <ul className="divide-y divide-border rounded-md border border-border">
                  {files.map((s) => {
                    const Icon = sampleIcon(s.name);
                    return (
                      <li key={s.name} className="flex items-center gap-2 py-1 pl-2.5 pr-1">
                        <Icon className="size-3.5 shrink-0 text-fg-3" />
                        <span className="min-w-0 flex-1 truncate text-[12.5px] text-fg" title={s.name}>{s.name}</span>
                        <span className="num shrink-0 text-[11.5px] text-fg-3">{fmtBytes(s.size)}</span>
                        <Button variant="ghost" size="icon-sm" aria-label={t(`Download ${s.name}`, `下载 ${s.name}`)} loading={busy === `s-${s.name}`} onClick={() => get(s)}>
                          {busy !== `s-${s.name}` && <Download />}
                        </Button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </div>
        )}
      </CardBody>
    </Card>
  );
}

/* ================================================================== logs */
function LogsCard() {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [lines, setLines] = useState("200");
  const pre = useRef<HTMLPreElement>(null);
  const q = useQuery({
    queryKey: ["logs-tail", lines], queryFn: () => api.get<{ lines: string[]; path?: string }>("/api/logs/tail", { lines: Number(lines) }),
    enabled: open, staleTime: 0,
  });
  useEffect(() => {
    if (open && q.data && pre.current) pre.current.scrollTop = pre.current.scrollHeight;
  }, [open, q.data]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText((q.data?.lines || []).join("\n"));
      toast.success(t("Log copied", "日志已复制"));
    } catch {
      toast.error(t("Couldn't copy to the clipboard", "无法复制到剪贴板"));
    }
  };
  const lineTone = (l: string) => (/\b(ERROR|CRITICAL|Traceback)\b/.test(l) ? "text-danger" : /\bWARNING\b/.test(l) ? "text-warning" : "text-fg-2");
  return (
    <Card className="min-w-0 overflow-hidden">
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open} aria-controls="log-panel"
        className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-surface-2">
        <ScrollText className="size-4 shrink-0 text-fg-3" />
        <span className="min-w-0 flex-1">
          <span className="block text-[13.5px] font-semibold text-fg">{t("Recent log entries", "最近的日志")}</span>
          <span className="block text-xs text-fg-3">{t("For troubleshooting. Request bodies, statement text and passwords are never logged.", "用于排查问题。请求内容、账单文本和密码绝不会写入日志。")}</span>
        </span>
        {open ? <ChevronDown className="size-4 shrink-0 text-fg-3" /> : <ChevronRight className="size-4 shrink-0 text-fg-3" />}
      </button>
      {open && (
        <div id="log-panel" className="border-t border-border px-4 pb-4 pt-3">
          <div className="mb-2 flex flex-wrap items-center gap-2">
            <Select size="sm" className="w-[150px]" value={lines} onChange={setLines} ariaLabel={t("Lines to show", "显示行数")}
              options={["100", "200", "500", "1000"].map((n) => ({ value: n, label: t(`Last ${n} lines`, `最近 ${n} 行`) }))} />
            <Button size="sm" variant="outline" loading={q.isFetching} onClick={() => q.refetch()}><RefreshCw />{t("Refresh", "刷新")}</Button>
            <Button size="sm" variant="ghost" disabled={!q.data?.lines?.length} onClick={copy}><Copy />{t("Copy", "复制")}</Button>
            {q.data?.path && <span className="sensitive ml-auto min-w-0 truncate font-mono text-[11px] text-fg-3" title={q.data.path}>{q.data.path}</span>}
          </div>
          {q.error ? <ErrorState error={q.error} onRetry={() => q.refetch()} /> : !q.data ? <LoadingBlock h={240} /> : q.data.lines.length === 0 ? (
            <EmptyState compact icon={<Activity />} title={t("The log is empty", "日志为空")} body={t("Entries appear here as the service runs.", "服务运行时会在此显示日志。")} />
          ) : (
            <pre ref={pre} tabIndex={0} aria-label={t("Log output", "日志输出")}
              className="max-h-[420px] overflow-auto rounded-md border border-border bg-surface-2 p-3 font-mono text-[11.5px] leading-[1.6]">
              {q.data.lines.map((l, i) => <div key={i} className={cn("whitespace-pre", lineTone(l))}>{l || " "}</div>)}
            </pre>
          )}
        </div>
      )}
    </Card>
  );
}
