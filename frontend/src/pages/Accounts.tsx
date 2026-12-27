/* Accounts: banks, cards, wallets, investments, CPF and loans — latest known balance, snapshots, edit, merge, archive. */
import { useMutation, useQuery } from "@tanstack/react-query";
import { instColor } from "@/components/wealth";
import {
  Archive, ArchiveRestore, ArrowRightLeft, Boxes, CircleAlert, Clock, CreditCard, HandCoins, History, Landmark, ListOrdered,
  MoreHorizontal, PencilLine, PiggyBank, Plus, Sparkles, Trash2, TrendingUp, Upload, Wallet,
} from "lucide-react";
import { Fragment, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router";
import { toast } from "sonner";
import { EmptyState, ErrorState, KpiCard, LoadingBlock, LoadingCards, Money, PageHeader, SectionTitle, StatRow } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Combobox, SearchInput, Segmented, Select, Switch, type Option } from "@/components/ui/controls";
import { Badge, Card, CardHeader, Field, Input, ProgressBar, Skeleton, Textarea } from "@/components/ui/core";
import { Dialog, Menu, Sheet, Tip, useConfirm, type MenuItem } from "@/components/ui/overlays";
import { api } from "@/lib/api";
import { decimals, fmtDate, fmtMoney, fmtPct, isoDate, toMajor } from "@/lib/format";
import { ACCOUNT_TYPE_ZH, useAccounts, useInvalidateAll, useReference, type Account } from "@/lib/queries";
import { useApp, useT } from "@/lib/store";
import { cn, errMsg, readPref, writePref } from "@/lib/utils";

/* ------------------------------------------------------------------ shared bits */
interface Bal {
  balance_minor: number | null; as_of?: string | null; basis?: string; known_date?: string | null; estimated?: boolean; stale?: boolean;
}
interface Snapshot { id: number; as_of_date: string; balance_minor: number; source: string; is_estimated: boolean; note: string | null }

const bal = (a: Account) => (a.balance as unknown as Bal | null) ?? null;
type BalState = "unknown" | "stale" | "estimated" | "known";
function balState(a: Account): BalState {
  const b = bal(a);
  if (!b || b.balance_minor === null || b.balance_minor === undefined) return "unknown";
  if (b.stale) return "stale";
  if (b.estimated) return "estimated";
  return "known";
}
const needsAttention = (a: Account) => ["unknown", "stale"].includes(balState(a)) || a.auto_created;

const GROUPS = [
  { id: "cash", en: "Bank accounts & cash", zh: "银行账户与现金", icon: Landmark },
  { id: "credit", en: "Credit cards", zh: "信用卡", icon: CreditCard },
  { id: "investment", en: "Investments", zh: "投资账户", icon: TrendingUp },
  { id: "cpf", en: "CPF", zh: "中央公积金", icon: PiggyBank },
  { id: "loan", en: "Loans & mortgages", zh: "贷款与房贷", icon: HandCoins },
  { id: "other", en: "Other assets & liabilities", zh: "其他资产与负债", icon: Boxes },
] as const;
const GROUP_IDS = new Set<string>(GROUPS.map((g) => g.id));
const groupOf = (a: { group?: string | null }) => (a.group && GROUP_IDS.has(a.group) ? a.group : "other");

const SNAP_SOURCE: Record<string, [string, string]> = {
  statement: ["Statement", "账单"], manual: ["Manual", "手动"], derived: ["Derived", "推算"],
};

function useTypeName() {
  const { data } = useReference();
  const { lang } = useApp();
  return useCallback((key?: string | null) => {
    if (!key) return "";
    if (lang === "zh" && ACCOUNT_TYPE_ZH[key]) return ACCOUNT_TYPE_ZH[key];
    return data?.account_types.find((x) => x.key === key)?.label || key.replace(/_/g, " ");
  }, [data, lang]);
}

/** Translate the backend's balance-basis sentence into a bilingual label. */
function useBasisText() {
  const t = useT();
  const { lang } = useApp();
  return useCallback((basis?: string | null) => {
    if (!basis) return "";
    let m = /^(statement|manual|derived) balance on (\d{4}-\d{2}-\d{2})( \+ later transactions)?$/.exec(basis);
    if (m) {
      const src = { statement: t("Statement balance", "账单余额"), manual: t("Manual balance", "手动余额"), derived: t("Derived balance", "推算余额") }[m[1]];
      return `${src} · ${fmtDate(m[2], lang)}${m[3] ? t(" + later transactions", " + 其后交易") : ""}`;
    }
    m = /^opening balance (\d{4}-\d{2}-\d{2}) \+ transactions$/.exec(basis);
    if (m) return t(`Opening balance ${fmtDate(m[1], "en")} + transactions`, `期初余额（${fmtDate(m[1], "zh")}）+ 其后交易`);
    if (basis.startsWith("sum of recorded cash")) return t("Sum of recorded cash movements", "已记录现金收支合计");
    if (basis.startsWith("unknown")) return t("Unknown — no statement balance, snapshot or opening balance", "未知 — 没有账单余额、快照或期初余额");
    if (basis.startsWith("holdings valuation"))
      return basis.includes("unpriced") ? t("Holdings valuation (some holdings unpriced)", "持仓估值（部分持仓缺少价格）") : t("Holdings valuation", "持仓估值");
    return basis;
  }, [t, lang]);
}

function joinNodes(nodes: ReactNode[]) {
  const list = nodes.filter((n) => n !== null && n !== undefined && n !== false && n !== "");
  return list.map((n, i) => <Fragment key={i}>{i > 0 && <span className="px-1 text-fg-3">·</span>}{n}</Fragment>);
}

function subtotals(rows: Account[]) {
  const m = new Map<string, number>();
  for (const a of rows) {
    const b = bal(a)?.balance_minor;
    if (b !== null && b !== undefined) m.set(a.currency, (m.get(a.currency) || 0) + b);
  }
  return [...m.entries()];
}

/* ------------------------------------------------------------------ page */
export default function Accounts() {
  const t = useT();
  const nav = useNavigate();
  const confirm = useConfirm();
  const refresh = useInvalidateAll();
  const typeName = useTypeName();
  const q = useAccounts(true);
  const [showArchived, setShowArchivedState] = useState<boolean>(() => readPref("accounts.showArchived", false));
  const setShowArchived = (v: boolean) => { setShowArchivedState(v); writePref("accounts.showArchived", v); };
  const [view, setView] = useState<"all" | "attention">("all");
  const [groupBy, setGroupByState] = useState<"bank" | "type">(() => readPref("accounts.groupBy", "bank"));
  const setGroupBy = (v: "bank" | "type") => { setGroupByState(v); writePref("accounts.groupBy", v); };
  const [search, setSearch] = useState("");
  const [editing, setEditing] = useState<Account | "new" | null>(null);
  const [detailId, setDetailId] = useState<number | null>(null);
  const [mergingId, setMergingId] = useState<number | null>(null);

  const all = q.data || [];
  const active = all.filter((a) => !a.is_archived);
  const archived = all.filter((a) => a.is_archived);
  const detail = all.find((a) => a.id === detailId) || null;
  const merging = all.find((a) => a.id === mergingId) || null;
  const matches = (a: Account) => {
    if (!search.trim()) return true;
    const hay = `${a.name} ${a.institution || ""} ${a.last4 || ""} ${a.owner || ""} ${typeName(a.type)} ${a.currency}`.toLowerCase();
    return hay.includes(search.trim().toLowerCase());
  };
  const visible = active.filter((a) => matches(a) && (view === "all" || needsAttention(a)));
  const typeGroups = GROUPS.map((g) => ({ id: g.id as string, title: t(g.en, g.zh), icon: <g.icon className="size-4 text-fg-3" />, rows: visible.filter((a) => groupOf(a) === g.id) })).filter((g) => g.rows.length);
  const bankKeys = [...new Set(visible.map((a) => a.institution_code || ""))];
  const worth = (g: { rows: Account[] }) => g.rows.reduce((s, a) => s + Math.abs(bal(a)?.balance_minor || 0), 0);
  const rank = (g: { id: string; rows: Account[] }) => (g.id === "bank:" ? 3 : g.id === "bank:cpf" ? 2 : g.rows.every((a) => groupOf(a) === "investment") ? 1 : 0);
  const bankGroups = bankKeys.map((code) => {
    const rows = visible.filter((a) => (a.institution_code || "") === code);
    const name = rows[0]?.institution?.replace(/ Bank$/, "") || t("No bank set", "未设置银行");
    return { id: "bank:" + code, title: name, icon: <span className="h-4 w-1.5 rounded-full" style={{ background: instColor(code || null) }} />, rows };
  }).sort((a, b) => rank(a) - rank(b) || worth(b) - worth(a) || a.title.localeCompare(b.title));
  const groups = groupBy === "bank" ? bankGroups : typeGroups;
  const archivedVisible = archived.filter(matches);
  const counts = {
    unknown: active.filter((a) => balState(a) === "unknown").length,
    stale: active.filter((a) => balState(a) === "stale").length,
    auto: active.filter((a) => a.auto_created).length,
    attention: active.filter(needsAttention).length,
  };

  const archiveMut = useMutation({
    mutationFn: (a: Account) => api.patch(`/api/accounts/${a.id}`, { is_archived: !a.is_archived }),
    onSuccess: (_r, a) => {
      toast.success(a.is_archived ? t(`“${a.name}” restored`, `已恢复“${a.name}”`) : t(`“${a.name}” archived`, `已归档“${a.name}”`));
      void refresh();
    },
    onError: (e) => toast.error(errMsg(e)),
  });
  const toggleArchive = async (a: Account) => {
    if (!a.is_archived) {
      const ok = await confirm({
        title: t(`Archive “${a.name}”?`, `归档“${a.name}”？`),
        body: t("Archived accounts are hidden from lists and excluded from net worth. Transactions and history are kept, and you can restore the account at any time from “Show archived”.",
          "归档后账户将从列表中隐藏，并且不计入净资产。交易和历史会保留，可随时通过“显示已归档”恢复。"),
        confirmLabel: t("Archive", "归档"),
      });
      if (!ok) return;
    }
    archiveMut.mutate(a);
  };

  const menuFor = (a: Account): MenuItem[] => [
    { label: t("Edit details", "编辑信息"), icon: <PencilLine />, onSelect: () => setEditing(a) },
    { label: t("Balance & snapshots", "余额与快照"), icon: <History />, onSelect: () => setDetailId(a.id) },
    { label: t("View transactions", "查看交易"), icon: <ListOrdered />, onSelect: () => nav(`/transactions?account_ids=${a.id}`) },
    { label: "", separator: true },
    { label: t("Merge into another account…", "合并到其他账户…"), icon: <ArrowRightLeft />, onSelect: () => setMergingId(a.id) },
    a.is_archived
      ? { label: t("Restore account", "恢复账户"), icon: <ArchiveRestore />, onSelect: () => toggleArchive(a), disabled: archiveMut.isPending }
      : { label: t("Archive account", "归档账户"), icon: <Archive />, onSelect: () => toggleArchive(a), disabled: archiveMut.isPending },
  ];

  return (
    <div>
      <PageHeader
        title={t("All accounts", "全部账户")}
        subtitle={t("Money you owe shows as negative. Setting a balance for a date fixes it on that day; later transactions are added on top.",
          "欠款显示为负数。为某一天设置余额后，之后的交易会在此基础上自动累加。")}
        actions={
          <>
            <label className="flex cursor-pointer items-center gap-2 text-[13px] text-fg-2">
              <Switch checked={showArchived} onChange={setShowArchived} label={t("Show archived", "显示已归档")} />
              <span>{t("Show archived", "显示已归档")}{archived.length ? <span className="num ml-1 text-fg-3">({archived.length})</span> : null}</span>
            </label>
            <Button variant="primary" onClick={() => setEditing("new")}><Plus />{t("Add account", "添加账户")}</Button>
          </>
        }
      />

      {q.error ? (
        <Card><ErrorState error={q.error} onRetry={() => q.refetch()} /></Card>
      ) : !q.data ? (
        <><LoadingCards /><LoadingBlock className="mt-3" h={320} /></>
      ) : all.length === 0 ? (
        <Card>
          <EmptyState icon={<Wallet />} title={t("No accounts yet", "还没有账户")}
            body={t("Import a bank or card statement and its account is created automatically, or add an account by hand — for example CPF, a wallet or a loan.",
              "导入银行或信用卡账单会自动创建账户；也可以手动添加账户，例如公积金、钱包或贷款。")}
            action={
              <div className="flex flex-wrap justify-center gap-2">
                <Button variant="primary" onClick={() => setEditing("new")}><Plus />{t("Add account", "添加账户")}</Button>
                <Button asChild variant="outline"><Link to="/import"><Upload />{t("Import statements", "导入账单")}</Link></Button>
              </div>
            } />
        </Card>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
            <KpiCard icon={<Wallet />} label={t("Active accounts", "活跃账户")} value={<span className="num">{active.length}</span>}
              sub={archived.length ? t(`${archived.length} archived`, `${archived.length} 个已归档`) : t("None archived", "无已归档")} />
            <KpiCard icon={<CircleAlert />} label={t("Balance unknown", "余额未知")} value={<span className="num">{counts.unknown}</span>}
              hint={t("No statement balance, snapshot or opening balance yet. These accounts are left out of net worth until you add one.", "尚无账单余额、快照或期初余额。添加之前，这些账户不计入净资产。")}
              sub={counts.unknown ? t("Add a balance snapshot", "请添加余额快照") : t("All balances known", "所有余额已知")}
              onClick={counts.unknown ? () => setView("attention") : undefined} />
            <KpiCard icon={<Clock />} label={t("Stale balances", "余额已过时")} value={<span className="num">{counts.stale}</span>}
              hint={t("The latest known balance is more than 45 days old.", "最近一次已知余额距今超过 45 天。")}
              sub={counts.stale ? t("Import a newer statement", "请导入较新的账单") : t("Up to date", "已是最新")}
              onClick={counts.stale ? () => setView("attention") : undefined} />
            <KpiCard icon={<Sparkles />} label={t("Created by import", "导入时自动创建")} value={<span className="num">{counts.auto}</span>}
              hint={t("Accounts created automatically from a statement. Check the details, or merge them into an account you already have.", "从账单自动创建的账户。请核对信息，或合并到已有账户。")}
              sub={counts.auto ? t("Review or merge", "请核对或合并") : t("Nothing to check", "无需核对")}
              onClick={counts.auto ? () => setView("attention") : undefined} />
          </div>

          <div className="mt-4 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-wrap items-center gap-2">
              <Segmented value={groupBy} onChange={setGroupBy}
                options={[{ value: "bank", label: t("By bank", "按银行") }, { value: "type", label: t("By type", "按类型") }]} />
              <Segmented value={view} onChange={setView}
                options={[
                  { value: "all", label: t("All accounts", "全部账户") },
                  { value: "attention", label: <>{t("Needs attention", "需要处理")}{counts.attention ? <span className="num ml-1 text-fg-3">{counts.attention}</span> : null}</> },
                ]} />
            </div>
            <SearchInput value={search} onChange={setSearch} placeholder={t("Search name, bank, last 4 digits…", "搜索名称、银行、尾号…")} className="w-full sm:w-[300px]" />
          </div>

          {groups.length === 0 ? (
            <Card className="mt-3">
              <EmptyState compact icon={view === "attention" ? <CircleAlert /> : undefined}
                title={view === "attention" && !search ? t("Nothing needs attention", "没有需要处理的账户") : t("No matching accounts", "没有匹配的账户")}
                body={view === "attention" && !search ? t("Every active account has a recent known balance.", "所有活跃账户都有近期的已知余额。") : t("Try a different search.", "请尝试其他搜索词。")}
                action={<Button size="sm" onClick={() => { setView("all"); setSearch(""); }}>{t("Show all accounts", "显示全部账户")}</Button>} />
            </Card>
          ) : (
            groups.map((g) => (
              <GroupCard key={g.id} title={g.title} icon={g.icon} rows={g.rows}
                onOpen={(a) => setDetailId(a.id)} menuFor={menuFor} />
            ))
          )}

          {showArchived && (
            archivedVisible.length ? (
              <GroupCard title={t("Archived", "已归档")} icon={<Archive className="size-4 text-fg-3" />} rows={archivedVisible}
                onOpen={(a) => setDetailId(a.id)} menuFor={menuFor} muted />
            ) : (
              <Card className="mt-3"><EmptyState compact icon={<Archive />} title={t("No archived accounts", "没有已归档账户")}
                body={t("Accounts you archive or merge away appear here.", "归档或被合并的账户会显示在这里。")} /></Card>
            )
          )}
        </>
      )}

      <AccountDialog open={editing !== null} account={editing === "new" ? null : editing} onClose={() => setEditing(null)} />
      <AccountSheet account={detail} onClose={() => setDetailId(null)}
        onEdit={() => detail && setEditing(detail)} onMerge={() => detail && setMergingId(detail.id)} />
      <MergeDialog source={merging} accounts={all} onClose={() => setMergingId(null)}
        onMerged={() => { if (mergingId === detailId) setDetailId(null); setMergingId(null); }} />
    </div>
  );
}

/* ------------------------------------------------------------------ group table */
function GroupCard({ title, icon, rows, onOpen, menuFor, muted }: {
  title: string; icon: ReactNode; rows: Account[]; onOpen: (a: Account) => void;
  menuFor: (a: Account) => MenuItem[]; muted?: boolean;
}) {
  const t = useT();
  const sums = subtotals(rows);
  return (
    <Card className="mt-3 min-w-0">
      <CardHeader icon={icon} title={title}
        subtitle={t(`${rows.length} account${rows.length === 1 ? "" : "s"}`, `${rows.length} 个账户`)}
        actions={sums.length ? (
          <div className="flex flex-wrap items-center justify-end gap-x-2 text-right text-[13px]">
            <span className="text-xs text-fg-3">{t("Total", "合计")}</span>
            {sums.map(([cur, v]) => <Money key={cur} minor={v} currency={cur} className="font-semibold" />)}
          </div>
        ) : undefined} />
      <div className="overflow-x-auto pb-1">
        <table className="data-table w-full text-[13px]">
          <thead>
            <tr>
              <th className="text-left">{t("Account", "账户")}</th>
              <th className="hidden text-left md:table-cell">{t("Type", "类型")}</th>
              <th className="hidden text-left lg:table-cell">{t("Last statement", "最近账单")}</th>
              <th className="hidden text-right lg:table-cell">{t("Transactions", "交易笔数")}</th>
              <th className="text-right">{t("Balance", "余额")}</th>
              <th className="w-10"><span className="sr-only">{t("Actions", "操作")}</span></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((a) => <AccountRow key={a.id} a={a} onOpen={onOpen} menu={menuFor(a)} muted={muted} />)}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function AccountRow({ a, onOpen, menu, muted }: {
  a: Account; onOpen: (a: Account) => void; menu: MenuItem[]; muted?: boolean;
}) {
  const t = useT();
  const { lang } = useApp();
  const typeName = useTypeName();
  const basisText = useBasisText();
  const b = bal(a);
  const state = balState(a);
  return (
    <tr className={cn("cursor-pointer", muted && "text-fg-2")} onClick={() => onOpen(a)}>
      <td className="w-full max-w-0">
        <div className="flex min-w-0 items-center gap-1.5">
          <button type="button" className="truncate text-left font-medium text-fg hover:text-primary hover:underline"
            onClick={(e) => { e.stopPropagation(); onOpen(a); }}>{a.name}</button>
          {a.auto_created && <Badge tone="info">{t("From import", "自动创建")}</Badge>}
          {a.is_archived && <Badge>{t("Archived", "已归档")}</Badge>}
          {!a.include_in_net_worth && <Badge tone="outline" title={t("Not counted in net worth", "不计入净资产")}>{t("Not in net worth", "不计入净资产")}</Badge>}
          {!a.include_in_reports && <Badge tone="outline" title={t("Excluded from spending and income reports", "不计入收支报表")}>{t("Not in reports", "不计入报表")}</Badge>}
        </div>
        <div className="mt-0.5 flex min-w-0 items-center truncate text-xs text-fg-3">
          <span className="mr-1.5 md:hidden">{typeName(a.type)}</span>
          {joinNodes([
            a.institution,
            a.number ? <span key="n" className="sensitive num">{a.number}</span> : null,
            a.owner && a.owner !== "self" ? a.owner : null,
            a.currency !== "SGD" ? a.currency : null,
          ])}
        </div>
      </td>
      <td className="hidden whitespace-nowrap text-fg-2 md:table-cell">{typeName(a.type)}</td>
      <td className="hidden whitespace-nowrap text-fg-2 lg:table-cell">{a.last_statement_date ? fmtDate(a.last_statement_date, lang) : <span className="text-fg-3">—</span>}</td>
      <td className="num hidden text-right text-fg-2 lg:table-cell">{a.transaction_count.toLocaleString("en-SG")}</td>
      <td className="whitespace-nowrap text-right">
        {state === "unknown" ? (
          <Badge tone="danger">{t("Unknown", "未知")}</Badge>
        ) : (
          <Money minor={b!.balance_minor} currency={a.currency} className="font-semibold" />
        )}
        <Tip content={basisText(b?.basis)}>
          <div className="mt-0.5 flex items-center justify-end gap-1 text-[11.5px] text-fg-3">
            {state === "stale" && <Badge tone="warning">{t("Stale", "已过时")}</Badge>}
            {state === "estimated" && <span>{t("Estimated", "估算")}</span>}
            {state === "unknown" ? <span>{t("Add a balance", "请添加余额")}</span>
              : b?.known_date ? <span>{t(`as of ${fmtDate(b.known_date, "en")}`, `截至 ${fmtDate(b.known_date, "zh")}`)}</span> : null}
          </div>
        </Tip>
      </td>
      <td onClick={(e) => e.stopPropagation()} className="text-right">
        <Menu trigger={<Button variant="ghost" size="icon-sm" aria-label={t(`Actions for ${a.name}`, `${a.name} 的操作`)}><MoreHorizontal /></Button>} items={menu} />
      </td>
    </tr>
  );
}

/* ------------------------------------------------------------------ detail sheet with snapshots */
function AccountSheet({ account: a, onClose, onEdit, onMerge }: { account: Account | null; onClose: () => void; onEdit: () => void; onMerge: () => void }) {
  const t = useT();
  const { lang } = useApp();
  const confirm = useConfirm();
  const refresh = useInvalidateAll();
  const typeName = useTypeName();
  const basisText = useBasisText();
  const snaps = useQuery({
    queryKey: ["accounts", a?.id, "snapshots"],
    queryFn: () => api.get<Snapshot[]>(`/api/accounts/${a!.id}/snapshots`),
    enabled: !!a,
  });
  const blank = () => ({ as_of_date: isoDate(new Date()), balance: "", note: "" });
  const [f, setF] = useState(blank);
  useEffect(() => setF(blank()), [a?.id]);
  const balNum = Number(f.balance);
  const validSnap = !!f.as_of_date && f.balance.trim() !== "" && Number.isFinite(balNum);

  const add = useMutation({
    mutationFn: () => api.post(`/api/accounts/${a!.id}/snapshots`, { as_of_date: f.as_of_date, balance: f.balance.trim(), note: f.note.trim() || null }),
    onSuccess: () => {
      toast.success(t("Balance snapshot added", "已添加余额快照"));
      setF((x) => ({ ...x, balance: "", note: "" }));
      void refresh();
    },
    onError: (e) => toast.error(errMsg(e)),
  });
  const del = useMutation({
    mutationFn: (id: number) => api.del(`/api/snapshots/${id}`),
    onSuccess: () => { toast.success(t("Snapshot deleted", "已删除快照")); void refresh(); },
    onError: (e) => toast.error(errMsg(e)),
  });
  const removeSnap = async (s: Snapshot) => {
    const ok = await confirm({
      title: t("Delete this balance snapshot?", "删除此余额快照？"),
      body: t(`The manual balance of ${fmtMoney(s.balance_minor, { currency: a?.currency })} on ${fmtDate(s.as_of_date, "en")} will be removed. The balance will be recalculated from the next most recent snapshot or statement.`,
        `${fmtDate(s.as_of_date, "zh")} 的手动余额 ${fmtMoney(s.balance_minor, { currency: a?.currency })} 将被删除，余额会根据其前一个快照或账单重新计算。`),
      confirmLabel: t("Delete", "删除"), danger: true,
    });
    if (ok) del.mutate(s.id);
  };

  const b = a ? bal(a) : null;
  const state = a ? balState(a) : "unknown";
  const limit = a?.credit_limit_minor ?? null;
  const used = b?.balance_minor !== null && b?.balance_minor !== undefined ? Math.max(0, -b.balance_minor) : null;
  const util = limit && used !== null ? (used / limit) * 100 : null;
  const step = a ? 1 / 10 ** decimals(a.currency) : 0.01;
  const holdingsBased = !!a && ["brokerage", "investment"].includes(a.type);

  return (
    <Sheet open={!!a} onOpenChange={(o) => !o && onClose()} width={580}
      title={a?.name ?? ""}
      description={a ? <span className="flex flex-wrap items-center">{joinNodes([typeName(a.type), a.institution, a.number ? <span key="n" className="sensitive">{a.number}</span> : null, a.currency])}</span> : undefined}
      footer={a && (
        <>
          <Button variant="outline" onClick={onMerge}><ArrowRightLeft />{t("Merge…", "合并…")}</Button>
          <Button variant="primary" onClick={onEdit}><PencilLine />{t("Edit details", "编辑信息")}</Button>
        </>
      )}>
      {a && (
        <div className="space-y-5">
          <div className="rounded-lg border border-border bg-surface-2 px-4 py-3">
            <div className="text-[12.5px] font-medium text-fg-3">{t("Latest known balance", "最近已知余额")}</div>
            <div className="mt-0.5 text-[24px] font-semibold leading-8 tracking-[-0.02em]">
              {state === "unknown" ? <span className="text-fg-3">—</span> : <Money minor={b!.balance_minor} currency={a.currency} />}
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-fg-3">
              {state === "unknown" && <Badge tone="danger">{t("Unknown", "未知")}</Badge>}
              {state === "stale" && <Badge tone="warning">{t("Stale · over 45 days old", "已过时 · 超过 45 天")}</Badge>}
              {state === "estimated" && <Badge>{t("Estimated", "估算")}</Badge>}
              <span>{basisText(b?.basis)}</span>
            </div>
            {limit ? (
              <div className="mt-3">
                <div className="mb-1 flex justify-between text-xs text-fg-3">
                  <span>{t("Credit used", "已用额度")}</span>
                  <span className="num sensitive">{fmtMoney(used, { currency: a.currency })} / {fmtMoney(limit, { currency: a.currency })}{util !== null ? ` · ${fmtPct(util, 0)}` : ""}</span>
                </div>
                <ProgressBar value={util ?? 0} tone={util !== null && util > 90 ? "danger" : util !== null && util > 70 ? "warning" : "primary"} />
              </div>
            ) : null}
          </div>

          <div>
            <SectionTitle className="mt-0">{t("Details", "账户信息")}</SectionTitle>
            <div className="divide-y divide-border">
              <StatRow label={t("Type", "类型")} value={typeName(a.type)} />
              <StatRow label={t("Currency", "币种")} value={a.currency} />
              <StatRow label={t("Bank or provider", "银行/机构")} value={a.institution || "—"} />
              <StatRow label={t("Last four digits", "尾号")} value={a.number ? <span className="sensitive num">{a.number}</span> : "—"} />
              <StatRow label={t("Owner", "持有人")} value={a.owner || "—"} />
              <StatRow label={t("Opening balance", "期初余额")}
                value={a.opening_balance_date ? <span><Money minor={a.opening_balance_minor} currency={a.currency} /> <span className="text-fg-3">· {fmtDate(a.opening_balance_date, lang)}</span></span> : <span className="text-fg-3">{t("Not set", "未设置")}</span>} />
              {limit ? <StatRow label={t("Credit limit", "信用额度")} value={<Money minor={limit} currency={a.currency} />} /> : null}
              <StatRow label={t("Last statement", "最近账单")} value={a.last_statement_date ? fmtDate(a.last_statement_date, lang) : "—"} />
              <StatRow label={t("Transactions", "交易笔数")}
                value={<Link to={`/transactions?account_ids=${a.id}`} className="num text-primary hover:underline">{a.transaction_count.toLocaleString("en-SG")}</Link>} />
              <StatRow label={t("Counted in net worth", "计入净资产")} value={a.include_in_net_worth ? t("Yes", "是") : t("No", "否")} />
              <StatRow label={t("Counted in reports", "计入报表")} value={a.include_in_reports ? t("Yes", "是") : t("No", "否")} />
            </div>
            {a.notes && <p className="mt-2 whitespace-pre-wrap rounded-md bg-surface-2 px-3 py-2 text-[12.5px] text-fg-2">{a.notes}</p>}
          </div>

          <div>
            <SectionTitle className="mt-0">{t("Balance snapshots", "余额快照")}</SectionTitle>
            <div className="rounded-lg border border-border p-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label={t("Balance date", "余额日期")}>
                  <Input type="date" value={f.as_of_date} max={isoDate(new Date())} onChange={(e) => setF({ ...f, as_of_date: e.target.value })} />
                </Field>
                <Field label={t(`Balance (${a.currency})`, `余额（${a.currency}）`)}>
                  <Input type="number" inputMode="decimal" step={step} value={f.balance} placeholder={a.liability ? "-1200.00" : "0.00"}
                    onChange={(e) => setF({ ...f, balance: e.target.value })} />
                </Field>
                <Field label={t("Note (optional)", "备注（可选）")} className="sm:col-span-2">
                  <Input value={f.note} maxLength={500} onChange={(e) => setF({ ...f, note: e.target.value })}
                    placeholder={t("e.g. From CPF statement", "例如：来自公积金结单")} />
                </Field>
              </div>
              <p className="mt-2 text-xs text-fg-3">
                {a.liability
                  ? t("Enter money owed as a negative number, e.g. −1,200 for a card balance of 1,200.", "欠款请输入负数，例如信用卡欠款 1,200 输入 −1200。")
                  : holdingsBased
                    ? t("For investment accounts with holdings, enter the cash balance only — holdings are valued from their prices.", "对于有持仓的投资账户，只需输入现金余额 — 持仓按价格估值。")
                    : t("The snapshot sets the balance at the end of that day. Transactions after it are added on top.", "快照设定当天结束时的余额，其后交易在此基础上累加。")}
              </p>
              <div className="mt-3 flex justify-end">
                <Button variant="primary" size="sm" loading={add.isPending} disabled={!validSnap} onClick={() => add.mutate()}>
                  <Plus />{t("Add snapshot", "添加快照")}
                </Button>
              </div>
            </div>

            <div className="mt-3">
              {snaps.error ? <ErrorState error={snaps.error} onRetry={() => snaps.refetch()} />
                : !snaps.data ? <div className="space-y-2">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-8 w-full" />)}</div>
                  : snaps.data.length === 0 ? (
                    <EmptyState compact icon={<History />} title={t("No snapshots yet", "还没有快照")}
                      body={t("Statement imports add closing balances automatically. Add one above for accounts without statements, such as CPF or property.", "导入账单会自动添加期末余额。对于没有账单的账户（如公积金或房产），请在上方手动添加。")} />
                  ) : (
                    <div className="overflow-x-auto rounded-lg border border-border">
                      <table className="data-table w-full text-[13px]">
                        <thead>
                          <tr>
                            <th className="text-left">{t("Date", "日期")}</th>
                            <th className="text-left">{t("Source", "来源")}</th>
                            <th className="text-right">{t("Balance", "余额")}</th>
                            <th className="w-10"><span className="sr-only">{t("Actions", "操作")}</span></th>
                          </tr>
                        </thead>
                        <tbody>
                          {snaps.data.map((s) => {
                            const src = SNAP_SOURCE[s.source];
                            return (
                              <tr key={s.id}>
                                <td className="whitespace-nowrap">
                                  {fmtDate(s.as_of_date, lang)}
                                  {s.note && <div className="max-w-[220px] truncate text-[11.5px] text-fg-3" title={s.note}>{s.note}</div>}
                                </td>
                                <td>
                                  <Badge tone={s.source === "manual" ? "primary" : "neutral"}>{src ? t(src[0], src[1]) : s.source}</Badge>
                                  {s.is_estimated && <span className="ml-1 text-[11.5px] text-fg-3">{t("estimated", "估算")}</span>}
                                </td>
                                <td className="text-right"><Money minor={s.balance_minor} currency={a.currency} /></td>
                                <td className="text-right">
                                  {s.source === "manual" ? (
                                    <Button variant="ghost" size="icon-sm" aria-label={t("Delete snapshot", "删除快照")}
                                      disabled={del.isPending} onClick={() => removeSnap(s)}><Trash2 /></Button>
                                  ) : (
                                    <Tip content={t("Statement balances are removed by deleting the statement import.", "账单余额需通过删除该账单导入来移除。")}>
                                      <span className="inline-block w-7" aria-hidden />
                                    </Tip>
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
            </div>
          </div>
        </div>
      )}
    </Sheet>
  );
}

/* ------------------------------------------------------------------ create / edit dialog */
interface AccForm {
  name: string; account_type: string; currency: string; institution_id: string; number_last4: string; owner: string;
  opening_balance: string; opening_balance_date: string; credit_limit: string; notes: string;
  include_in_net_worth: boolean; include_in_reports: boolean; is_archived: boolean;
}

function formFrom(a: Account | null): AccForm {
  const cur = a?.currency || "SGD";
  const major = (m: number | null | undefined) => (m === null || m === undefined ? "" : String(toMajor(m, cur)));
  return {
    name: a?.name || "", account_type: a?.type || "savings", currency: cur, institution_id: a?.institution_id ? String(a.institution_id) : "",
    number_last4: a?.last4 || "", owner: a?.owner || "", opening_balance: a ? major(a.opening_balance_minor) : "",
    opening_balance_date: a?.opening_balance_date || "", credit_limit: major(a?.credit_limit_minor), notes: a?.notes || "",
    include_in_net_worth: a ? a.include_in_net_worth : true, include_in_reports: a ? a.include_in_reports : true, is_archived: !!a?.is_archived,
  };
}

function payloadFrom(f: AccForm): Record<string, unknown> {
  return {
    name: f.name.trim(), account_type: f.account_type, institution_id: f.institution_id ? Number(f.institution_id) : null,
    number_last4: f.number_last4 || null, owner: f.owner.trim() || null,
    opening_balance: f.opening_balance.trim() === "" ? null : Number(f.opening_balance),
    opening_balance_date: f.opening_balance_date || null,
    credit_limit: f.credit_limit.trim() === "" ? null : Number(f.credit_limit),
    notes: f.notes.trim() || null, include_in_net_worth: f.include_in_net_worth, include_in_reports: f.include_in_reports,
    is_archived: f.is_archived,
  };
}

function AccountDialog({ open, account, onClose }: { open: boolean; account: Account | null; onClose: () => void }) {
  const t = useT();
  const { lang } = useApp();
  const refresh = useInvalidateAll();
  const ref = useReference().data;
  const isNew = !account;
  const [f, setF] = useState<AccForm>(() => formFrom(account));
  useEffect(() => { if (open) setF(formFrom(account)); }, [open, account]);
  const set = <K extends keyof AccForm>(k: K, v: AccForm[K]) => setF((x) => ({ ...x, [k]: v }));

  const groupName = (g: string) => {
    const m = GROUPS.find((x) => x.id === g);
    return m ? t(m.en, m.zh) : g;
  };
  const typeOptions: Option[] = useMemo(() => (ref?.account_types || []).map((x) => ({
    value: x.key, label: lang === "zh" ? ACCOUNT_TYPE_ZH[x.key] || x.label : x.label, group: groupName(x.group),
  })), [ref, lang]); // eslint-disable-line react-hooks/exhaustive-deps
  const instOptions: Option[] = (ref?.institutions || []).map((i) => ({ value: String(i.id), label: i.name }));
  const curOptions: Option[] = (ref?.currencies || ["SGD"]).map((c) => ({ value: c, label: c }));
  const typeMeta = ref?.account_types.find((x) => x.key === f.account_type);
  const showLimit = !!typeMeta?.liability || f.credit_limit !== "";
  const step = 1 / 10 ** decimals(f.currency);

  const num = (s: string) => s.trim() === "" || Number.isFinite(Number(s));
  const errors = {
    name: !f.name.trim() ? t("Enter a name", "请输入名称") : null,
    opening: !num(f.opening_balance) ? t("Enter a number", "请输入数字") : null,
    limit: !num(f.credit_limit) ? t("Enter a number", "请输入数字") : f.credit_limit.trim() !== "" && Number(f.credit_limit) < 0 ? t("Use a positive limit", "额度应为正数") : null,
  };
  const valid = !errors.name && !errors.opening && !errors.limit && !!f.account_type;

  const save = useMutation({
    mutationFn: async () => {
      const body = payloadFrom(f);
      if (isNew) {
        delete body.is_archived;
        return api.post<Account>("/api/accounts", { ...body, currency: f.currency });
      }
      const before = payloadFrom(formFrom(account));
      const diff: Record<string, unknown> = {};
      for (const k of Object.keys(body)) if (JSON.stringify(body[k]) !== JSON.stringify(before[k])) diff[k] = body[k];
      // An empty PATCH still confirms an auto-created account; send the name so the request is meaningful.
      return api.patch<Account>(`/api/accounts/${account!.id}`, Object.keys(diff).length ? diff : { name: body.name });
    },
    onSuccess: () => {
      toast.success(isNew ? t("Account created", "已创建账户") : t("Account saved", "已保存账户"));
      void refresh();
      onClose();
    },
    onError: (e) => toast.error(errMsg(e)),
  });

  const rebuildNote = !isNew && account && (f.account_type !== account.type || f.include_in_reports !== account.include_in_reports);

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()} size="lg"
      title={isNew ? t("Add account", "添加账户") : t("Edit account", "编辑账户")}
      description={isNew
        ? t("For accounts without statements (CPF, wallets, loans, property) set an opening balance or add a snapshot later.", "对于没有账单的账户（公积金、钱包、贷款、房产），可设置期初余额或之后添加快照。")
        : account?.auto_created ? t("Created automatically from an import — saving confirms these details.", "此账户由导入自动创建 — 保存即表示确认这些信息。") : undefined}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>{t("Cancel", "取消")}</Button>
          <Button variant="primary" loading={save.isPending} disabled={!valid} onClick={() => save.mutate()}>
            {isNew ? t("Create account", "创建账户") : t("Save account", "保存账户")}
          </Button>
        </>
      }>
      <form className="grid gap-3 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); if (valid) save.mutate(); }} autoComplete="off">
        <Field label={t("Account name", "账户名称")} className="sm:col-span-2" error={f.name !== "" || !isNew ? errors.name : null}>
          <Input autoFocus value={f.name} maxLength={120} onChange={(e) => set("name", e.target.value)} placeholder={t("e.g. DBS Multiplier", "例如：DBS Multiplier")} />
        </Field>
        <Field label={t("Account type", "账户类型")}>
          <Select value={f.account_type} onChange={(v) => set("account_type", v)} options={typeOptions} ariaLabel={t("Account type", "账户类型")} />
        </Field>
        <Field label={t("Currency", "币种")} hint={isNew ? undefined : t("Fixed after creation", "创建后不可更改")}>
          <Select value={f.currency} onChange={(v) => set("currency", v)} options={curOptions} disabled={!isNew} ariaLabel={t("Currency", "币种")} />
        </Field>
        <Field label={t("Bank or provider", "银行/机构")}>
          <Select value={f.institution_id} onChange={(v) => set("institution_id", v)} options={instOptions} allowEmpty emptyLabel={t("None", "无")} ariaLabel={t("Bank or provider", "银行/机构")} />
        </Field>
        <Field label={t("Last four digits", "账号尾号")} hint={t("Used to match statements to this account", "用于将账单匹配到此账户")}>
          <Input value={f.number_last4} inputMode="numeric" maxLength={4} placeholder="1234"
            onChange={(e) => set("number_last4", e.target.value.replace(/\D/g, "").slice(0, 4))} />
        </Field>
        <Field label={t("Owner", "持有人")} hint={t("e.g. self, joint, spouse", "例如：本人、联名、配偶")}>
          <Input value={f.owner} maxLength={60} onChange={(e) => set("owner", e.target.value)} />
        </Field>
        {showLimit ? (
          <Field label={t(`Credit limit (${f.currency})`, `信用额度（${f.currency}）`)} error={errors.limit}>
            <Input type="number" inputMode="decimal" min={0} step={step} value={f.credit_limit} onChange={(e) => set("credit_limit", e.target.value)} />
          </Field>
        ) : <div className="hidden sm:block" />}
        <Field label={t(`Opening balance (${f.currency})`, `期初余额（${f.currency}）`)} error={errors.opening}
          hint={typeMeta?.liability ? t("Negative for money owed", "欠款为负数") : t("Signed; negative if overdrawn", "带正负号；透支为负数")}>
          <Input type="number" inputMode="decimal" step={step} value={f.opening_balance} onChange={(e) => set("opening_balance", e.target.value)} placeholder="0.00" />
        </Field>
        <Field label={t("Opening balance date", "期初余额日期")}
          error={f.opening_balance.trim() !== "" && Number(f.opening_balance) !== 0 && !f.opening_balance_date ? t("Add the date — without it the opening balance is not used", "请填写日期 — 否则期初余额不会被使用") : null}
          hint={t("Transactions from this date are added to it", "从该日起的交易会累加到期初余额")}>
          <Input type="date" value={f.opening_balance_date} onChange={(e) => set("opening_balance_date", e.target.value)} />
        </Field>
        <Field label={t("Notes", "备注")} className="sm:col-span-2">
          <Textarea rows={2} value={f.notes} maxLength={2000} onChange={(e) => set("notes", e.target.value)} />
        </Field>
        <div className="space-y-2 rounded-lg border border-border p-3 sm:col-span-2">
          <ToggleRow checked={f.include_in_net_worth} onChange={(v) => set("include_in_net_worth", v)}
            label={t("Count in net worth", "计入净资产")} hint={t("Turn off for accounts you manage for someone else.", "代他人管理的账户可关闭此项。")} />
          <ToggleRow checked={f.include_in_reports} onChange={(v) => set("include_in_reports", v)}
            label={t("Count in spending & income reports", "计入收支报表")} hint={t("Turn off for business or pass-through accounts.", "商业或代收代付账户可关闭此项。")} />
          {!isNew && (
            <ToggleRow checked={f.is_archived} onChange={(v) => set("is_archived", v)}
              label={t("Archived", "已归档")} hint={t("Hidden from lists and net worth; history is kept.", "从列表和净资产中隐藏；历史保留。")} />
          )}
        </div>
        {rebuildNote && (
          <p className="text-xs text-fg-3 sm:col-span-2">{t("Changing the type or report setting recalculates all reports when you save. This can take a moment.", "更改类型或报表设置会在保存时重新计算所有报表，可能需要片刻。")}</p>
        )}
      </form>
    </Dialog>
  );
}

function ToggleRow({ checked, onChange, label, hint }: { checked: boolean; onChange: (b: boolean) => void; label: string; hint?: string }) {
  return (
    <label className="flex cursor-pointer items-start justify-between gap-3">
      <span className="min-w-0">
        <span className="block text-[13px] font-medium text-fg">{label}</span>
        {hint && <span className="block text-xs text-fg-3">{hint}</span>}
      </span>
      <Switch checked={checked} onChange={onChange} label={label} />
    </label>
  );
}

/* ------------------------------------------------------------------ merge dialog */
function MergeDialog({ source, accounts, onClose, onMerged }: { source: Account | null; accounts: Account[]; onClose: () => void; onMerged: () => void }) {
  const t = useT();
  const confirm = useConfirm();
  const refresh = useInvalidateAll();
  const typeName = useTypeName();
  const [target, setTarget] = useState("");
  useEffect(() => setTarget(""), [source?.id]);
  const options: Option[] = accounts
    .filter((a) => source && a.id !== source.id && !a.is_archived && a.currency === source.currency && a.liability === source.liability)
    .map((a) => ({ value: String(a.id), label: a.name, hint: [a.last4 ? `••${a.last4}` : null, a.currency].filter(Boolean).join(" · "), group: typeName(a.type) }));
  const dst = accounts.find((a) => String(a.id) === target) || null;

  const merge = useMutation({
    mutationFn: () => api.post<{ moved_transactions: number }>(`/api/accounts/${source!.id}/merge`, { into_account_id: Number(target) }),
    onSuccess: (r) => {
      const n = r?.moved_transactions ?? 0;
      toast.success(t(`Merged — ${n} transaction${n === 1 ? "" : "s"} moved to “${dst?.name}”`, `已合并 — ${n} 笔交易已移至“${dst?.name}”`));
      void refresh();
      onMerged();
    },
    onError: (e) => toast.error(errMsg(e)),
  });
  const submit = async () => {
    if (!source || !dst) return;
    const ok = await confirm({
      title: t(`Merge “${source.name}” into “${dst.name}”?`, `将“${source.name}”合并到“${dst.name}”？`),
      body: t("Transactions, statements, balances, holdings and savings goal links move to the target account and the source account is archived. This cannot be undone automatically.",
        "交易、账单、余额、持仓和储蓄目标关联将移至目标账户，源账户将被归档。此操作无法自动撤销。"),
      confirmLabel: t("Merge accounts", "合并账户"), danger: true,
    });
    if (ok) merge.mutate();
  };

  return (
    <Dialog open={!!source} onOpenChange={(o) => !o && onClose()}
      title={t("Merge account", "合并账户")}
      description={t("Use this when an import created a second copy of an account you already have.", "当导入为已有账户创建了重复账户时使用。")}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>{t("Cancel", "取消")}</Button>
          <Button variant="danger" loading={merge.isPending} disabled={!dst} onClick={submit}><ArrowRightLeft />{t("Merge…", "合并…")}</Button>
        </>
      }>
      {source && (
        <div className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t("Merge this account", "合并此账户")}>
              <div className="flex h-9 items-center truncate rounded-md border border-border bg-surface-2 px-2.5 text-sm">{source.name}</div>
            </Field>
            <Field label={t("Into", "合并到")}>
              <Combobox value={target} onChange={(v: string) => setTarget(v)} options={options} placeholder={t("Choose account…", "选择账户…")} ariaLabel={t("Target account", "目标账户")} />
            </Field>
          </div>
          <div className="rounded-lg border border-border bg-surface-2 px-3.5 py-3 text-[13px] text-fg-2">
            <p className="mb-1.5 font-medium text-fg">{t("What happens", "合并后的影响")}</p>
            <ul className="list-disc space-y-1 pl-4">
              <li>{t(`${source.transaction_count} transaction${source.transaction_count === 1 ? "" : "s"}, every statement and every balance snapshot move to ${dst ? `“${dst.name}”` : "the chosen account"}.`,
                `${source.transaction_count} 笔交易、所有账单和余额快照将移至${dst ? `“${dst.name}”` : "所选账户"}。`)}</li>
              <li>{t(`“${source.name}” is archived afterwards (still visible under Show archived).`, `“${source.name}”随后会被归档（仍可在“显示已归档”中查看）。`)}</li>
              {source.last4 && <li>{t("If the target has no last four digits, it takes this account's digits.", "如果目标账户没有尾号，将沿用此账户的尾号。")}</li>}
              <li>{t("Balances, reports and any open “new account” review items are updated.", "余额、报表以及待处理的“新账户”复核项会随之更新。")}</li>
            </ul>
          </div>
          <p className="text-xs text-fg-3">{t("Only accounts in the same currency and of the same asset or liability class are shown.", "仅显示币种相同且同属资产或同属负债的账户。")}</p>
        </div>
      )}
    </Dialog>
  );
}
