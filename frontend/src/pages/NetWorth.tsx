/* Net worth: assets less liabilities from the latest known balances, month-end history, allocation, per-account
   balances with as-of dates, manual balance updates and exchange-rate management. */
import { keepPreviousData, useMutation, useQuery } from "@tanstack/react-query";
import {
  ArrowLeftRight, CircleAlert, Clock, Coins, Landmark, Plus, Scale, Trash2, TrendingDown, TrendingUp, Wallet,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import { toast } from "sonner";
import { ChartCard, EChart, axisStyle, baseOption, useChartTheme } from "@/components/chart";
import { EmptyState, ErrorState, KpiCard, LoadingBlock, LoadingCards, Money, PageHeader, StatRow } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Segmented, Select, Switch, type Option } from "@/components/ui/controls";
import { Badge, Card, CardBody, CardHeader, Field, Input, Skeleton } from "@/components/ui/core";
import { Dialog, Tip, useConfirm } from "@/components/ui/overlays";
import { api } from "@/lib/api";
import { decimals, fmtAxisMoney, fmtDate, fmtMoney, fmtMonth, fmtPct, isoDate, toMajor } from "@/lib/format";
import { ACCOUNT_TYPE_ZH, useInvalidateAll, useReference, useSettings } from "@/lib/queries";
import { useApp, useT } from "@/lib/store";
import { cn, errMsg, readPref, writePref } from "@/lib/utils";

interface NwAccount {
  account_id: number; name: string; type: string; group: string | null; currency: string; balance_minor: number | null;
  base_minor: number | null; basis: string | null; estimated: boolean | null; stale: boolean | null; known_date: string | null; liability: boolean;
}
interface HistPoint { date: string; net_worth_minor: number; assets_minor: number; liabilities_minor: number; complete: boolean; unknown: number }
interface NetWorthData {
  as_of: string; assets_minor: number; liabilities_minor: number; net_worth_minor: number; liquid_minor: number; cpf_minor: number;
  investments_minor: number; credit_card_outstanding_minor: number; loans_minor: number; accounts: NwAccount[]; unknown_balances: string[];
  allocation: { group: string; amount_minor: number }[]; complete: boolean; note: string | null; history: HistPoint[];
  change_vs_last_month_minor: number | null;
}
interface FxData { rates: { id: number; base: string; quote: string; date: string; rate: string; source: string }[]; missing_conversions: number; note: string }

const RANGES = [6, 12, 24, 36, 60];
const ALLOC_ORDER = ["cash", "investment", "cpf", "other"];
const ALLOC_LABEL: Record<string, [string, string]> = {
  cash: ["Cash & deposits", "现金与存款"], investment: ["Investments", "投资"], cpf: ["CPF", "中央公积金"],
  other: ["Property & other assets", "房产及其他资产"], credit: ["Card credit balances", "信用卡溢缴款"], loan: ["Loan accounts", "贷款账户"],
};
const GROUP_ORDER = ["cash", "investment", "cpf", "other", "credit", "loan"];

function useBasisText() {
  const t = useT();
  const { lang } = useApp();
  return (basis?: string | null) => {
    if (!basis) return "";
    let m = /^(statement|manual|derived) balance on (\d{4}-\d{2}-\d{2})( \+ later transactions)?$/.exec(basis);
    if (m) {
      const src = { statement: t("Statement balance", "账单余额"), manual: t("Manual balance", "手动余额"), derived: t("Derived balance", "推算余额") }[m[1]];
      return `${src} · ${fmtDate(m[2], lang)}${m[3] ? t(" + later transactions", " + 其后交易") : ""}`;
    }
    m = /^opening balance (\d{4}-\d{2}-\d{2}) \+ transactions$/.exec(basis);
    if (m) return t(`Opening balance ${fmtDate(m[1], "en")} + transactions`, `期初余额（${fmtDate(m[1], "zh")}）+ 其后交易`);
    if (basis.startsWith("sum of recorded cash")) return t("Sum of recorded cash movements", "已记录现金收支合计");
    if (basis.startsWith("unknown")) return t("No statement balance, snapshot or opening balance", "没有账单余额、快照或期初余额");
    if (basis.startsWith("holdings valuation"))
      return basis.includes("unpriced") ? t("Holdings valuation (some holdings unpriced)", "持仓估值（部分持仓缺少价格）") : t("Holdings valuation", "持仓估值");
    return basis;
  };
}

export default function NetWorth() {
  const t = useT();
  const { lang } = useApp();
  const th = useChartTheme();
  const base: string = useSettings().data?.general?.base_currency || "SGD";
  const ref = useReference().data;
  const [months, setMonthsState] = useState<number>(() => readPref("networth.months", 12));
  const setMonths = (m: number) => { setMonthsState(m); writePref("networth.months", m); };
  const q = useQuery({
    queryKey: ["networth", months],
    queryFn: () => api.get<NetWorthData>("/api/networth", { months }),
    placeholderData: keepPreviousData,
  });
  const [updating, setUpdating] = useState<NwAccount | null>(null);
  const d = q.data;
  const hist = d?.history || [];
  const typeName = (k: string) => (lang === "zh" && ACCOUNT_TYPE_ZH[k]) || ref?.account_types.find((x) => x.key === k)?.label || k.replace(/_/g, " ");

  const prev = hist.length >= 2 ? hist[hist.length - 2] : null;
  const change = d?.change_vs_last_month_minor ?? null;
  const stale = (d?.accounts || []).filter((a) => a.balance_minor !== null && a.stale);
  const noFx = (d?.accounts || []).filter((a) => a.balance_minor !== null && a.base_minor === null);

  const option = useMemo(() => {
    const done = hist.map((h) => h.complete);
    const mj = (m: number) => toMajor(m, base);
    const dot = (c: string) => `<span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${c};margin-right:6px"></span>`;
    return {
      ...baseOption(th),
      legend: { top: 0, right: 0, itemWidth: 12, itemHeight: 8, textStyle: { color: th.text2, fontSize: 12 } },
      grid: { left: 8, right: 8, top: 34, bottom: 4, containLabel: true },
      tooltip: {
        ...(baseOption(th).tooltip as object), trigger: "axis", axisPointer: { type: "line", lineStyle: { color: th.axis } },
        formatter: (ps: any[]) => {
          const h = hist[ps[0].dataIndex];
          if (!h) return "";
          const lines = [
            `<b>${fmtDate(h.date, lang)}</b>`,
            `${dot(th.primary)}${t("Net worth", "净资产")}: <b>${fmtMoney(h.net_worth_minor, { currency: base })}</b>`,
            `${dot(th.series[1])}${t("Assets", "资产")}: ${fmtMoney(h.assets_minor, { currency: base })}`,
            `${dot(th.series[2])}${t("Liabilities", "负债")}: ${fmtMoney(h.liabilities_minor, { currency: base })}`,
          ];
          if (!h.complete)
            lines.push(`<span style="color:${th.warning}">${t(`${h.unknown} account${h.unknown === 1 ? "" : "s"} had no known balance and ${h.unknown === 1 ? "is" : "are"} excluded`, `${h.unknown} 个账户当时无已知余额，未计入`)}</span>`);
          return lines.join("<br/>");
        },
      },
      xAxis: { type: "category", data: hist.map((h) => fmtMonth(h.date.slice(0, 7), lang, true)), ...axisStyle(th), splitLine: { show: false } },
      yAxis: { type: "value", ...axisStyle(th), axisLabel: { ...axisStyle(th).axisLabel, formatter: (v: number) => fmtAxisMoney(v, base) } },
      series: [
        {
          name: t("Assets", "资产"), type: "bar", stack: "bal", barMaxWidth: 18, color: th.series[1],
          data: hist.map((h) => ({ value: mj(h.assets_minor), itemStyle: { color: th.series[1], opacity: h.complete ? 0.85 : 0.4, borderRadius: [3, 3, 0, 0] } })),
        },
        {
          name: t("Liabilities", "负债"), type: "bar", stack: "bal", barMaxWidth: 18, color: th.series[2],
          data: hist.map((h) => ({ value: -mj(h.liabilities_minor), itemStyle: { color: th.series[2], opacity: h.complete ? 0.85 : 0.4, borderRadius: [0, 0, 3, 3] } })),
        },
        {
          name: t("Net worth · incomplete month", "净资产 · 数据不完整"), type: "line", color: th.primary, symbol: "emptyCircle", symbolSize: 7,
          lineStyle: { width: 2, type: "dashed", color: th.primary }, itemStyle: { color: th.primary }, connectNulls: false, z: 3,
          data: hist.map((h, i) => (!done[i] || done[i - 1] === false || done[i + 1] === false ? mj(h.net_worth_minor) : null)),
        },
        {
          name: t("Net worth", "净资产"), type: "line", color: th.primary, symbol: "circle", symbolSize: 7,
          lineStyle: { width: 2.5, color: th.primary }, itemStyle: { color: th.primary, borderColor: th.surface, borderWidth: 2 }, connectNulls: false, z: 4,
          data: hist.map((h) => (h.complete ? mj(h.net_worth_minor) : null)),
        },
      ],
    };
  }, [hist, th, lang, t, base]);

  return (
    <div>
      <PageHeader
        title={t("Net worth", "净资产")}
        subtitle={d
          ? t(`Assets less liabilities in ${base}, from the latest known balances and valuations · as of ${fmtDate(d.as_of, "en")}`, `资产减负债（${base}），基于最近的已知余额和估值 · 截至 ${fmtDate(d.as_of, "zh")}`)
          : t("Assets less liabilities, from the latest known balances and valuations", "资产减负债，基于最近的已知余额和估值")}
        actions={<Button asChild variant="outline"><Link to="/accounts"><Landmark />{t("Manage accounts", "管理账户")}</Link></Button>}
      />

      {q.error && !d ? (
        <Card><ErrorState error={q.error} onRetry={() => q.refetch()} /></Card>
      ) : !d ? (
        <><LoadingCards /><LoadingBlock className="mt-3" h={320} /></>
      ) : d.accounts.length === 0 ? (
        <Card>
          <EmptyState icon={<Scale />} title={t("Nothing to add up yet", "暂无可计算的账户")}
            body={t("Add your accounts — or import a statement — and give each one a balance. Net worth is calculated from accounts counted in net worth.", "请添加账户或导入账单，并为每个账户提供余额。净资产根据计入净资产的账户计算。")}
            action={<Button asChild variant="primary"><Link to="/accounts"><Plus />{t("Add an account", "添加账户")}</Link></Button>} />
        </Card>
      ) : (
        <>
          {!d.complete && (
            <div className="mb-3 flex flex-col gap-2 rounded-md border border-warning/30 bg-warning-soft px-3 py-2 text-[12.5px] text-warning sm:flex-row sm:items-center sm:justify-between" role="status">
              <span className="flex items-start gap-2">
                <CircleAlert className="mt-px size-4 shrink-0" />
                <span>
                  <b className="font-semibold">{t("Incomplete", "数据不完整")}</b>{" · "}
                  {t(`${d.unknown_balances.length} account${d.unknown_balances.length === 1 ? " has" : "s have"} no known balance and ${d.unknown_balances.length === 1 ? "is" : "are"} left out: `, `${d.unknown_balances.length} 个账户没有已知余额，未计入：`)}
                  <span className="sensitive">{d.unknown_balances.join(", ")}</span>
                </span>
              </span>
              <Button asChild size="xs" variant="outline" className="shrink-0 self-start sm:self-auto"><a href="#nw-accounts">{t("Add balances", "添加余额")}</a></Button>
            </div>
          )}

          <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
            <KpiCard icon={<Scale />} tone="primary" label={t("Net worth", "净资产")} value={<Money minor={d.net_worth_minor} currency={base} />}
              sub={d.complete ? t(`${d.accounts.length} accounts`, `${d.accounts.length} 个账户`) : t(`${d.unknown_balances.length} excluded`, `${d.unknown_balances.length} 个未计入`)} />
            <KpiCard icon={change !== null && change < 0 ? <TrendingDown /> : <TrendingUp />} label={t("Change vs last month-end", "较上月末变化")}
              value={change === null ? <span className="text-fg-3">—</span>
                : <Money minor={change} currency={base} sign="always" className={change > 0 ? "text-positive" : change < 0 ? "text-negative" : ""} />}
              sub={prev ? t(`Since ${fmtDate(prev.date, "en")}`, `自 ${fmtDate(prev.date, "zh")}`) : t("Not enough history", "历史数据不足")}
              footnote={prev && !prev.complete ? (
                <span className="inline-flex items-center gap-1 text-warning"><CircleAlert className="size-3" />
                  {t(`${prev.unknown} account${prev.unknown === 1 ? " was" : "s were"} unknown then — the change may be overstated`, `当时有 ${prev.unknown} 个账户余额未知 — 变化可能被高估`)}</span>
              ) : undefined} />
            <KpiCard icon={<Wallet />} label={t("Assets", "资产")} value={<Money minor={d.assets_minor} currency={base} />}
              sub={<>{t("Liquid", "流动资产")} <Money minor={d.liquid_minor} currency={base} /></>}
              hint={t("Liquid assets are bank accounts, wallets and cash you can use right away.", "流动资产指可立即使用的银行账户、钱包和现金。")} />
            <KpiCard icon={<Coins />} label={t("Liabilities", "负债")} value={<Money minor={d.liabilities_minor} currency={base} />}
              sub={<>{t("Cards", "信用卡")} <Money minor={d.credit_card_outstanding_minor} currency={base} /> · {t("Loans", "贷款")} <Money minor={d.loans_minor} currency={base} /></>} />
          </div>

          <div className="mt-3 grid gap-3 lg:grid-cols-[minmax(0,7fr)_minmax(0,4fr)]">
            <ChartCard title={t("Month-end position", "月末资产负债")}
              subtitle={t("Faded bars and dashed line mark months where some balances were unknown", "浅色柱和虚线表示当月部分余额未知")}
              actions={
                <Segmented size="xs" value={String(months)} onChange={(v) => setMonths(Number(v))}
                  options={RANGES.map((m) => ({ value: String(m), label: m < 12 ? t(`${m}M`, `${m}个月`) : t(`${m / 12}Y`, `${m / 12}年`) }))} />
              }
              table={{
                columns: [t("Date", "日期"), t("Assets", "资产"), t("Liabilities", "负债"), t("Net worth", "净资产"), t("Coverage", "完整性")],
                rows: hist.map((h) => [fmtDate(h.date, lang), fmtMoney(h.assets_minor, { currency: base }), fmtMoney(h.liabilities_minor, { currency: base }),
                  fmtMoney(h.net_worth_minor, { currency: base }), h.complete ? t("Complete", "完整") : t(`${h.unknown} unknown`, `${h.unknown} 个未知`)]),
              }}>
              {hist.length ? (
                <div className={cn("transition-opacity", q.isFetching && "opacity-60")}>
                  <EChart option={option} height={300} className="sensitive" ariaLabel={t(`Month-end net worth, assets and liabilities in ${base}`, `月末净资产、资产与负债（${base}）`)} />
                </div>
              ) : <EmptyState compact title={t("No history yet", "暂无历史")} />}
            </ChartCard>
            <Allocation d={d} base={base} />
          </div>

          <AccountsTable d={d} base={base} typeName={typeName} stale={stale} noFx={noFx} onUpdate={setUpdating} />
        </>
      )}

      <FxRates base={base} />
      <UpdateBalanceDialog account={updating} onClose={() => setUpdating(null)} />
    </div>
  );
}

/* ------------------------------------------------------------------ allocation */
function Allocation({ d, base }: { d: NetWorthData; base: string }) {
  const t = useT();
  const th = useChartTheme();
  const rows = [...d.allocation].sort((a, b) => {
    const ia = ALLOC_ORDER.indexOf(a.group), ib = ALLOC_ORDER.indexOf(b.group);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
  const total = rows.reduce((s, r) => s + r.amount_minor, 0);
  // Colour follows the group (fixed order), never its rank.
  const color = (g: string) => {
    const i = ALLOC_ORDER.indexOf(g);
    return th.series[(i >= 0 ? i : ALLOC_ORDER.length + Math.max(0, GROUP_ORDER.indexOf(g))) % th.series.length];
  };
  const label = (g: string) => (ALLOC_LABEL[g] ? t(ALLOC_LABEL[g][0], ALLOC_LABEL[g][1]) : g);
  return (
    <Card className="min-w-0">
      <CardHeader title={t("Allocation", "资产配置")} subtitle={t("Share of asset accounts with a positive balance", "正余额资产账户的占比")} />
      <CardBody>
        {total > 0 ? (
          <>
            <div className="flex h-2.5 w-full gap-[2px] overflow-hidden rounded-full" role="img"
              aria-label={rows.map((r) => `${label(r.group)} ${fmtPct((r.amount_minor / total) * 100)}`).join(", ")}>
              {rows.map((r) => <div key={r.group} className="h-full first:rounded-l-full last:rounded-r-full" style={{ width: `${(r.amount_minor / total) * 100}%`, background: color(r.group) }} />)}
            </div>
            <ul className="mt-3 space-y-0.5">
              {rows.map((r) => (
                <li key={r.group} className="flex items-center justify-between gap-3 py-1 text-[13px]">
                  <span className="flex min-w-0 items-center gap-2 text-fg-2">
                    <span className="size-2 shrink-0 rounded-full" style={{ background: color(r.group) }} />
                    <span className="truncate">{label(r.group)}</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-3">
                    <span className="num w-12 text-right text-xs text-fg-3">{fmtPct((r.amount_minor / total) * 100)}</span>
                    <Money minor={r.amount_minor} currency={base} className="w-[110px] text-right font-medium" />
                  </span>
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p className="py-4 text-center text-[13px] text-fg-3">{t("No asset balances yet.", "暂无资产余额。")}</p>
        )}
        <div className="mt-3 border-t border-border pt-2">
          <div className="pb-1 text-[11.5px] font-semibold text-fg-3">{t("Liabilities", "负债")}</div>
          <StatRow label={t("Credit cards outstanding", "信用卡未还金额")} value={<Money minor={d.credit_card_outstanding_minor} currency={base} />} />
          <StatRow label={t("Loans & other debts", "贷款及其他负债")} value={<Money minor={d.loans_minor} currency={base} />} />
          <StatRow className="border-t border-border" label={<span className="font-medium text-fg">{t("Total liabilities", "负债合计")}</span>}
            value={<Money minor={d.liabilities_minor} currency={base} className="font-semibold" />} />
        </div>
        {total > 0 && d.assets_minor > 0 && (
          <p className="mt-2 text-[11.5px] text-fg-3">
            {t(`Debt is ${fmtPct((d.liabilities_minor / d.assets_minor) * 100)} of assets.`, `负债占资产的 ${fmtPct((d.liabilities_minor / d.assets_minor) * 100)}。`)}
          </p>
        )}
      </CardBody>
    </Card>
  );
}

/* ------------------------------------------------------------------ per-account balances */
function AccountsTable({ d, base, typeName, stale, noFx, onUpdate }: {
  d: NetWorthData; base: string; typeName: (k: string) => string; stale: NwAccount[]; noFx: NwAccount[]; onUpdate: (a: NwAccount) => void;
}) {
  const t = useT();
  const { lang } = useApp();
  const basisText = useBasisText();
  const showBase = d.accounts.some((a) => a.currency !== base);
  const order = (a: NwAccount) => { const i = GROUP_ORDER.indexOf(a.group || "other"); return i < 0 ? 99 : i; };
  const sorted = (list: NwAccount[]) => [...list].sort((a, b) => order(a) - order(b) || Math.abs(b.base_minor ?? 0) - Math.abs(a.base_minor ?? 0));
  const sections = [
    { key: "assets", label: t("Assets", "资产"), rows: sorted(d.accounts.filter((a) => !a.liability)), total: d.assets_minor },
    { key: "liabilities", label: t("Liabilities", "负债"), rows: sorted(d.accounts.filter((a) => a.liability)), total: -d.liabilities_minor },
  ].filter((s) => s.rows.length);
  const cols = showBase ? 5 : 4;

  return (
    <Card className="mt-3 min-w-0" id="nw-accounts">
      <CardHeader title={t("Balances by account", "各账户余额")}
        subtitle={t("Latest known balance for each account counted in net worth, with the date it is known from", "每个计入净资产账户的最近已知余额及其日期")} />
      {(stale.length > 0 || noFx.length > 0) && (
        <div className="space-y-2 px-4 pb-3">
          {stale.length > 0 && (
            <div className="flex items-start gap-2 rounded-md border border-warning/30 bg-warning-soft px-3 py-2 text-[12.5px] text-warning" role="status">
              <Clock className="mt-px size-4 shrink-0" />
              <span>{t(`${stale.length} balance${stale.length === 1 ? " is" : "s are"} out of date (over 45 days old, or holdings without a recent price): `, `${stale.length} 个余额已过时（超过 45 天，或持仓缺少近期价格）：`)}
                <span className="sensitive">{stale.map((a) => a.name).join(", ")}</span>{t(". Import a newer statement or record the current balance.", "。请导入较新的账单或记录当前余额。")}</span>
            </div>
          )}
          {noFx.length > 0 && (
            <div className="flex items-start gap-2 rounded-md border border-warning/30 bg-warning-soft px-3 py-2 text-[12.5px] text-warning" role="status">
              <ArrowLeftRight className="mt-px size-4 shrink-0" />
              <span>{t(`No exchange rate from the last 7 days for ${noFx.map((a) => a.currency).filter((c, i, l) => l.indexOf(c) === i).join(", ")}, so ${noFx.length === 1 ? "this account is" : "these accounts are"} left out of the total. Add a rate below.`,
                `${noFx.map((a) => a.currency).filter((c, i, l) => l.indexOf(c) === i).join("、")} 缺少近 7 天的汇率，相关账户未计入合计。请在下方添加汇率。`)}</span>
            </div>
          )}
        </div>
      )}
      <div className="overflow-x-auto pb-1">
        <table className="data-table w-full text-[13px]">
          <thead>
            <tr>
              <th className="text-left">{t("Account", "账户")}</th>
              <th className="hidden text-left md:table-cell">{t("Known from", "余额依据")}</th>
              <th className="text-right">{t("Balance", "余额")}</th>
              {showBase && <th className="hidden text-right sm:table-cell">{t(`In ${base}`, `折合 ${base}`)}</th>}
              <th className="w-10"><span className="sr-only">{t("Actions", "操作")}</span></th>
            </tr>
          </thead>
          {sections.map((s) => (
            <tbody key={s.key}>
              <tr className="bg-surface-2 hover:bg-surface-2">
                <td colSpan={cols} className="!py-1.5">
                  <div className="flex items-center justify-between gap-3 text-[12px] font-semibold text-fg-3">
                    <span>{s.label} <span className="num font-normal normal-case">· {s.rows.length}</span></span>
                    <Money minor={s.total} currency={base} className="text-[13px] normal-case tracking-normal text-fg" />
                  </div>
                </td>
              </tr>
              {s.rows.map((a) => {
                const unknown = a.balance_minor === null;
                const missingFx = !unknown && a.base_minor === null;
                return (
                  <tr key={a.account_id}>
                    <td className="w-full max-w-0">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate font-medium">{a.name}</span>
                        {unknown && <Badge tone="danger">{t("Unknown", "未知")}</Badge>}
                        {missingFx && <Badge tone="warning">{t("No FX rate", "缺少汇率")}</Badge>}
                        {!unknown && a.stale && <Badge tone="warning">{t("Stale", "已过时")}</Badge>}
                        {!unknown && !a.stale && a.estimated && <Badge>{t("Estimated", "估算")}</Badge>}
                      </div>
                      <div className="mt-0.5 truncate text-xs text-fg-3">
                        {typeName(a.type)}{a.currency !== base ? ` · ${a.currency}` : ""}
                        <span className="md:hidden"> · {a.known_date ? fmtDate(a.known_date, lang) : basisText(a.basis)}</span>
                      </div>
                    </td>
                    <td className="hidden max-w-[280px] md:table-cell">
                      <Tip content={basisText(a.basis)}>
                        <div className="min-w-0">
                          <div className="whitespace-nowrap text-fg-2">{a.known_date ? fmtDate(a.known_date, lang) : <span className="text-fg-3">{t("No dated balance", "无日期余额")}</span>}</div>
                          <div className="truncate text-[11.5px] text-fg-3">{basisText(a.basis)}</div>
                        </div>
                      </Tip>
                    </td>
                    <td className="whitespace-nowrap text-right">
                      {unknown ? <span className="text-fg-3">—</span> : <Money minor={a.balance_minor} currency={a.currency} className="font-semibold" />}
                    </td>
                    {showBase && (
                      <td className="hidden whitespace-nowrap text-right sm:table-cell">
                        {a.base_minor === null ? <span className="text-fg-3">—</span> : <Money minor={a.base_minor} currency={base} className="text-fg-2" />}
                      </td>
                    )}
                    <td className="text-right">
                      <Tip content={t("Record current balance", "记录当前余额")}>
                        <Button variant={unknown || a.stale ? "soft" : "ghost"} size="icon-sm" aria-label={t(`Record balance for ${a.name}`, `记录 ${a.name} 的余额`)} onClick={() => onUpdate(a)}>
                          <Plus />
                        </Button>
                      </Tip>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          ))}
        </table>
      </div>
      <p className="px-4 pb-3 pt-1 text-[11.5px] text-fg-3">
        {t("Accounts set to “not counted in net worth” and archived accounts are left out. ", "设置为“不计入净资产”的账户和已归档账户不在此列。")}
        <Link to="/accounts" className="text-primary hover:underline">{t("Manage accounts", "管理账户")}</Link>
      </p>
    </Card>
  );
}

/* ------------------------------------------------------------------ manual balance */
function UpdateBalanceDialog({ account: a, onClose }: { account: NwAccount | null; onClose: () => void }) {
  const t = useT();
  const refresh = useInvalidateAll();
  const [f, setF] = useState({ as_of_date: isoDate(new Date()), balance: "", note: "" });
  useEffect(() => { if (a) setF({ as_of_date: isoDate(new Date()), balance: "", note: "" }); }, [a]);
  const n = Number(f.balance);
  const valid = !!f.as_of_date && f.balance.trim() !== "" && Number.isFinite(n);
  const holdings = !!a && (a.basis || "").startsWith("holdings valuation");
  const save = useMutation({
    mutationFn: () => api.post(`/api/accounts/${a!.account_id}/snapshots`, { as_of_date: f.as_of_date, balance: f.balance.trim(), note: f.note.trim() || null }),
    onSuccess: () => { toast.success(t("Balance recorded", "已记录余额")); void refresh(); onClose(); },
    onError: (e) => toast.error(errMsg(e)),
  });
  return (
    <Dialog open={!!a} onOpenChange={(o) => !o && onClose()} size="sm"
      title={t("Record balance", "记录余额")}
      description={a ? <span className="sensitive">{a.name}</span> : undefined}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>{t("Cancel", "取消")}</Button>
          <Button variant="primary" loading={save.isPending} disabled={!valid} onClick={() => save.mutate()}>{t("Save balance", "保存余额")}</Button>
        </>
      }>
      {a && (
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (valid) save.mutate(); }}>
          {a.balance_minor !== null && (
            <p className="text-[12.5px] text-fg-3">{t("Current known balance", "当前已知余额")}: <Money minor={a.balance_minor} currency={a.currency} className="font-medium text-fg" /></p>
          )}
          <Field label={t("Balance date", "余额日期")}>
            <Input type="date" value={f.as_of_date} max={isoDate(new Date())} onChange={(e) => setF({ ...f, as_of_date: e.target.value })} />
          </Field>
          <Field label={t(`Balance (${a.currency})`, `余额（${a.currency}）`)}
            hint={a.liability ? t("Enter money owed as a negative number.", "欠款请输入负数。")
              : holdings ? t("Cash balance only — holdings are valued from their prices on the Investments page.", "仅填写现金余额 — 持仓按投资页面中的价格估值。")
                : t("The balance at the end of that day. Later transactions are added on top.", "当天结束时的余额，其后交易在此基础上累加。")}>
            <Input autoFocus type="number" inputMode="decimal" step={1 / 10 ** decimals(a.currency)} value={f.balance}
              onChange={(e) => setF({ ...f, balance: e.target.value })} placeholder={a.liability ? "-1200.00" : "0.00"} />
          </Field>
          <Field label={t("Note (optional)", "备注（可选）")}>
            <Input value={f.note} maxLength={500} onChange={(e) => setF({ ...f, note: e.target.value })} placeholder={t("e.g. From CPF statement", "例如：来自公积金结单")} />
          </Field>
        </form>
      )}
    </Dialog>
  );
}

/* ------------------------------------------------------------------ exchange rates */
function FxRates({ base }: { base: string }) {
  const t = useT();
  const { lang } = useApp();
  const confirm = useConfirm();
  const refresh = useInvalidateAll();
  const ref = useReference().data;
  const q = useQuery({ queryKey: ["fx-rates"], queryFn: () => api.get<FxData>("/api/fx-rates") });
  const [f, setF] = useState({ base: "USD", rate: "", date: isoDate(new Date()), apply: true });
  const [filter, setFilter] = useState("");
  const [showAll, setShowAll] = useState(false);
  const curOptions: Option[] = (ref?.currencies || ["USD"]).filter((c) => c !== base).map((c) => ({ value: c, label: c }));
  const rateNum = Number(f.rate);
  const valid = !!f.base && !!f.date && f.rate.trim() !== "" && Number.isFinite(rateNum) && rateNum > 0;

  const add = useMutation({
    mutationFn: () => api.post<{ ok: boolean; converted: number }>("/api/fx-rates", { base: f.base, quote: base, rate: f.rate.trim(), date: f.date, apply: f.apply }),
    onSuccess: (r) => {
      const n = r?.converted ?? 0;
      toast.success(n ? t(`Rate saved · ${n} transaction${n === 1 ? "" : "s"} converted`, `汇率已保存 · 已换算 ${n} 笔交易`) : t("Rate saved", "汇率已保存"));
      setF((x) => ({ ...x, rate: "" }));
      void refresh();
    },
    onError: (e) => toast.error(errMsg(e)),
  });
  const del = useMutation({
    mutationFn: (id: number) => api.del(`/api/fx-rates/${id}`),
    onSuccess: () => { toast.success(t("Rate removed", "已删除汇率")); void refresh(); },
    onError: (e) => toast.error(errMsg(e)),
  });
  const remove = async (r: FxData["rates"][number]) => {
    const ok = await confirm({
      title: t(`Remove the ${r.base} rate for ${fmtDate(r.date, "en")}?`, `删除 ${fmtDate(r.date, "zh")} 的 ${r.base} 汇率？`),
      body: t(`Amounts already converted with it keep their ${base} values. Balances valued today in ${r.base} need a rate from the last 7 days.`, `已用此汇率换算的金额保持不变。以 ${r.base} 计价的余额需要近 7 天内的汇率才能折算。`),
      confirmLabel: t("Remove", "删除"), danger: true,
    });
    if (ok) del.mutate(r.id);
  };

  const rates = (q.data?.rates || []).filter((r) => !filter || r.base === filter || r.quote === filter);
  const shown = showAll ? rates : rates.slice(0, 10);
  const used = [...new Set((q.data?.rates || []).flatMap((r) => [r.base, r.quote]).filter((c) => c !== base))];

  return (
    <Card className="mt-3 min-w-0" id="fx">
      <CardHeader icon={<ArrowLeftRight className="size-4 text-fg-3" />} title={t("Exchange rates", "汇率")}
        subtitle={t(`Entered by you — nothing is downloaded. Amounts your bank already settled in ${base} are never re-converted.`, `由您手动录入 — 不会自动下载。银行已按 ${base} 结算的金额不会被重新换算。`)}
        actions={q.data ? (q.data.missing_conversions > 0
          ? <Badge tone="warning">{t(`${q.data.missing_conversions} transactions need a rate`, `${q.data.missing_conversions} 笔交易缺少汇率`)}</Badge>
          : <Badge tone="success">{t("All transactions converted", "所有交易已换算")}</Badge>) : undefined} />
      <CardBody>
        <form className="grid items-end gap-3 rounded-lg border border-border p-3 sm:grid-cols-2 lg:grid-cols-[120px_minmax(0,1fr)_160px_auto_auto]"
          onSubmit={(e) => { e.preventDefault(); if (valid) add.mutate(); }}>
          <Field label={t("Currency", "币种")}>
            <Select value={f.base} onChange={(v) => setF({ ...f, base: v })} options={curOptions} ariaLabel={t("Currency", "币种")} />
          </Field>
          <Field label={t(`${base} per 1 ${f.base}`, `1 ${f.base} 兑 ${base}`)}>
            <Input type="number" inputMode="decimal" min={0} step="any" value={f.rate} placeholder="1.3450" onChange={(e) => setF({ ...f, rate: e.target.value })} />
          </Field>
          <Field label={t("Effective date", "生效日期")}>
            <Input type="date" value={f.date} max={isoDate(new Date())} onChange={(e) => setF({ ...f, date: e.target.value })} />
          </Field>
          <label className="flex h-9 cursor-pointer items-center gap-2 text-[13px] text-fg-2">
            <Switch checked={f.apply} onChange={(v) => setF({ ...f, apply: v })} label={t("Fill missing conversions", "补全缺失换算")} />
            <span className="whitespace-nowrap">{t("Fill missing conversions", "补全缺失换算")}</span>
          </label>
          <Button type="submit" variant="primary" loading={add.isPending} disabled={!valid}><Plus />{t("Save rate", "保存汇率")}</Button>
        </form>
        <p className="mt-2 text-xs text-fg-3">{t("A rate covers transactions dated that day and the following 7 days. Saving a rate for a date that already has one replaces it.", "一个汇率适用于当天及之后 7 天内的交易。对同一日期再次保存将替换原汇率。")}</p>

        <div className="mt-4">
          {q.error ? <ErrorState error={q.error} onRetry={() => q.refetch()} />
            : !q.data ? <div className="space-y-2">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-8 w-full" />)}</div>
              : q.data.rates.length === 0 ? (
                <EmptyState compact icon={<ArrowLeftRight />} title={t("No exchange rates yet", "还没有汇率")}
                  body={t(`Add a rate when you have accounts, holdings or transactions in a currency other than ${base}.`, `当您有非 ${base} 的账户、持仓或交易时，请添加汇率。`)} />
              ) : (
                <>
                  {used.length > 1 && (
                    <div className="mb-2 flex items-center gap-2">
                      <Select size="sm" className="w-[160px]" value={filter} onChange={setFilter} allowEmpty emptyLabel={t("All currencies", "全部币种")}
                        options={used.map((c) => ({ value: c, label: c }))} ariaLabel={t("Filter by currency", "按币种筛选")} />
                    </div>
                  )}
                  <div className="overflow-x-auto rounded-lg border border-border">
                    <table className="data-table w-full text-[13px]">
                      <thead>
                        <tr>
                          <th className="text-left">{t("Date", "日期")}</th>
                          <th className="text-left">{t("Rate", "汇率")}</th>
                          <th className="hidden text-left sm:table-cell">{t("Source", "来源")}</th>
                          <th className="w-10"><span className="sr-only">{t("Actions", "操作")}</span></th>
                        </tr>
                      </thead>
                      <tbody>
                        {shown.map((r) => (
                          <tr key={r.id}>
                            <td className="whitespace-nowrap">{fmtDate(r.date, lang)}</td>
                            <td className="num whitespace-nowrap">1 {r.base} = {r.rate} {r.quote}</td>
                            <td className="hidden sm:table-cell"><Badge>{r.source === "manual" ? t("Manual", "手动") : r.source}</Badge></td>
                            <td className="text-right">
                              <Button variant="ghost" size="icon-sm" aria-label={t(`Remove ${r.base} rate for ${r.date}`, `删除 ${r.date} 的 ${r.base} 汇率`)}
                                disabled={del.isPending} onClick={() => remove(r)}><Trash2 /></Button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  {rates.length > 10 && (
                    <div className="mt-2 flex justify-center">
                      <Button variant="ghost" size="sm" onClick={() => setShowAll((v) => !v)}>
                        {showAll ? t("Show fewer", "收起") : t(`Show all ${rates.length}`, `显示全部 ${rates.length} 条`)}
                      </Button>
                    </div>
                  )}
                </>
              )}
        </div>
      </CardBody>
    </Card>
  );
}
