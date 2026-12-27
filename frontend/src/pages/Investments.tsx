/* Investments: holdings valued only from stored prices (FIFO cost basis), activity, manual prices and per-holding CSV import.
   No prices are fetched or estimated and nothing here is a recommendation. */
import { useMutation, useQuery } from "@tanstack/react-query";
import { AddFundDialog, UpdateFundValueDialog, type HoldingRow } from "@/components/wealth";
import {
  Archive, ArrowLeftRight, BadgeDollarSign, ChartPie, CircleAlert, FileUp, History, Info, LineChart, MoreHorizontal, PencilLine,
  Plus, Receipt, Tag, Trash2, TrendingUp, Wallet,
} from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { toast } from "sonner";
import { useChartTheme } from "@/components/chart";
import { EmptyState, ErrorState, KpiCard, LoadingBlock, LoadingCards, Money, PageHeader, SectionTitle } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Select, type Option } from "@/components/ui/controls";
import { Badge, Card, CardBody, CardHeader, Field, Input, Textarea } from "@/components/ui/core";
import { Dialog, Menu, Sheet, useConfirm, type MenuItem } from "@/components/ui/overlays";
import { api } from "@/lib/api";
import { fmtBytes, fmtDate, fmtMoney, fmtPct, isoDate } from "@/lib/format";
import { useAccounts, useInvalidateAll, useReference, useSettings } from "@/lib/queries";
import { MobileFilters } from "@/app/Shell";
import { useApp, useFilterParams, useT } from "@/lib/store";
import { cn, errMsg } from "@/lib/utils";

interface InvTxn { id: number; date: string; kind: string; quantity: string | null; price: string | null; amount_minor: number; fees_minor: number; note: string | null }
interface Holding {
  holding_id: number; name: string; symbol: string | null; asset_class: string; currency: string; account_id: number | null; quantity: string;
  cost_basis_minor: number | null; market_value_minor: number | null; price: string | null; price_date: string | null; price_source: string | null;
  unrealised_gain_minor: number | null; realised_gain_minor: number | null; dividends_minor: number; fees_minor: number; cost_method: string;
  cost_basis_known: boolean; unsupported_transaction_ids: number[]; stale_price: boolean; market_value_base_minor: number | null; transactions: InvTxn[];
}
interface Portfolio {
  holdings: Holding[]; total_market_value_minor: number; total_cost_minor: number; total_realised_minor: number; total_dividends_minor: number;
  total_unrealised_minor: number | null; unvalued: string[]; allocation: { asset_class: string; amount_minor: number }[]; note: string;
}

const ASSET_CLASSES = ["stock", "ETF", "fund", "unit_trust", "fixed_income", "other"];
const CLASS_LABEL: Record<string, [string, string]> = {
  stock: ["Stock", "股票"], ETF: ["ETF", "ETF"], etf: ["ETF", "ETF"], fund: ["Fund", "基金"], unit_trust: ["Unit trust", "单位信托"],
  fixed_income: ["Bonds & fixed income", "债券与固定收益"], bond: ["Bonds & fixed income", "债券与固定收益"], other: ["Other", "其他"],
};
const KINDS = ["buy", "sell", "dividend", "reinvest", "fee", "transfer_in", "transfer_out", "split"] as const;
type Kind = (typeof KINDS)[number];
const KIND_LABEL: Record<string, [string, string]> = {
  buy: ["Buy", "买入"], sell: ["Sell", "卖出"], dividend: ["Cash dividend", "现金股息"], reinvest: ["Dividend reinvested", "股息再投资"],
  fee: ["Fee", "费用"], transfer_in: ["Transfer in", "转入"], transfer_out: ["Transfer out", "转出"], split: ["Split / consolidation", "拆股/合股"],
};
const NEEDS_QTY = new Set<string>(["buy", "sell", "reinvest", "transfer_in", "transfer_out", "split"]);
const PRICED = new Set<string>(["buy", "sell", "reinvest"]);
const AMOUNT_ONLY = new Set<string>(["dividend", "fee"]);

const fmtQty = (q: string | null | undefined) =>
  q === null || q === undefined || q === "" ? "—" : Number(q).toLocaleString("en-SG", { maximumFractionDigits: 6 });
const fmtPrice = (p: string | null | undefined, cur: string) =>
  p === null || p === undefined || p === "" ? "—" : `${cur} ${Number(p).toLocaleString("en-SG", { minimumFractionDigits: 2, maximumFractionDigits: 6 })}`;
const held = (h: Holding) => Number(h.quantity || 0) !== 0;

function useLabels() {
  const t = useT();
  return {
    cls: (c: string) => (CLASS_LABEL[c] ? t(CLASS_LABEL[c][0], CLASS_LABEL[c][1]) : c.replace(/_/g, " ")),
    kind: (k: string) => (KIND_LABEL[k] ? t(KIND_LABEL[k][0], KIND_LABEL[k][1]) : k.replace(/_/g, " ")),
    source: (s: string | null) => (!s ? "" : s === "manual" ? t("Manual", "手动") : s === "import" || s === "imported" ? t("Imported", "导入") : s),
  };
}

function PL({ minor, currency, cost, className }: { minor: number | null; currency: string; cost?: number | null; className?: string }) {
  if (minor === null || minor === undefined) return <span className="text-fg-3">—</span>;
  return (
    <span className={cn("inline-flex flex-col items-end", className)}>
      <Money minor={minor} currency={currency} sign="always" className={minor > 0 ? "text-positive" : minor < 0 ? "text-negative" : ""} />
      {cost ? <span className="num sensitive text-[11.5px] text-fg-3">{fmtPct((minor / cost) * 100, 1, true)}</span> : null}
    </span>
  );
}

type DialogState = { kind: "holding"; h: Holding | null } | { kind: "activity" | "price" | "csv"; h: Holding } | null;

export default function Investments() {
  const t = useT();
  const { lang } = useApp();
  const L = useLabels();
  const confirm = useConfirm();
  const refresh = useInvalidateAll();
  const base: string = useSettings().data?.general?.base_currency || "SGD";
  const params = useFilterParams();
  const flow = useQuery({ queryKey:["statement-investments",params], queryFn:()=>api.get("/api/analytics/investment-flows",params) });
  const q = useQuery({ queryKey: ["investments"], queryFn: () => api.get<Portfolio>("/api/investments") });
  const accounts = useAccounts(true).data || [];
  const [dialog, setDialog] = useState<DialogState>(null);
  const [detailId, setDetailId] = useState<number | null>(null);
  const [addFund, setAddFund] = useState(false);
  const [valueFor, setValueFor] = useState<HoldingRow | null>(null);
  const p = q.data;
  const holdings = p?.holdings || [];
  const detail = holdings.find((h) => h.holding_id === detailId) || null;
  const accountName = (id: number | null) => (id ? accounts.find((a) => a.id === id)?.name : undefined);

  const costUnknown = holdings.filter((h) => held(h) && !h.cost_basis_known);
  const priced = holdings.filter((h) => h.price !== null).length;
  const unrealOk = !!p && p.total_unrealised_minor !== null && costUnknown.length === 0;

  const archive = useMutation({
    mutationFn: (h: Holding) => api.patch(`/api/holdings/${h.holding_id}`, { is_archived: true }),
    onSuccess: (_r, h) => { toast.success(t(`“${h.name}” archived`, `已归档“${h.name}”`)); if (detailId === h.holding_id) setDetailId(null); void refresh(); },
    onError: (e) => toast.error(errMsg(e)),
  });
  const askArchive = async (h: Holding) => {
    const ok = await confirm({
      title: t(`Archive “${h.name}”?`, `归档“${h.name}”？`),
      body: t("The holding is removed from this page, from portfolio totals and from the valuation of its account in net worth. Its activity is kept, but archived holdings can't be restored from this page.",
        "该持仓将从本页面、投资组合合计以及净资产中对应账户的估值中移除。交易记录会保留，但归档后无法在本页面恢复。"),
      confirmLabel: t("Archive holding", "归档持仓"), danger: true,
    });
    if (ok) archive.mutate(h);
  };
  const menuFor = (h: Holding): MenuItem[] => [
    { label: t("Update value", "更新价值"), icon: <Tag />, onSelect: () => setValueFor({ holding_id: h.holding_id, name: h.name, units: h.quantity } as HoldingRow) },
    { label: t("Record activity", "记录交易"), icon: <Receipt />, onSelect: () => setDialog({ kind: "activity", h }) },
    { label: t("Add price per unit", "添加单位价格"), icon: <Tag />, onSelect: () => setDialog({ kind: "price", h }) },
    { label: t("Import trades (CSV)", "导入交易（CSV）"), icon: <FileUp />, onSelect: () => setDialog({ kind: "csv", h }) },
    { label: t("Activity & details", "交易记录与详情"), icon: <History />, onSelect: () => setDetailId(h.holding_id) },
    { label: "", separator: true },
    { label: t("Edit holding", "编辑持仓"), icon: <PencilLine />, onSelect: () => setDialog({ kind: "holding", h }) },
    { label: t("Archive holding", "归档持仓"), icon: <Archive />, danger: true, onSelect: () => askArchive(h) },
  ];

  return (
    <div>
      <PageHeader
        title={t("Investments", "投资")}
        subtitle={t("Your unit trusts and other holdings. Values use only the prices you enter; nothing is fetched or estimated.", "你的 UT 基金和其他持仓。估值只使用你填写的价格，不会自动获取或估算。")}
        actions={<>
          <Button variant="ghost" onClick={() => setDialog({ kind: "holding", h: null })}><Plus />{t("Other holding", "其他持仓")}</Button>
          <Button variant="primary" className="rounded-full" onClick={() => setAddFund(true)}><Plus />{t("Add a unit trust", "添加 UT 基金")}</Button>
        </>}
      />

      <MobileFilters />
      {flow.error ? <ErrorState error={flow.error} onRetry={()=>flow.refetch()} /> : flow.data && <Card className="mb-4 flex flex-wrap items-center gap-x-8 gap-y-3 p-5">
        <div className="min-w-0 flex-1 basis-56">
          <h2 className="font-semibold">{t("Statement activity","账单投资记录")} · {fmtDate(params.start,lang)} – {fmtDate(params.end,lang)}</h2>
          <p className="mt-1 text-xs text-fg-3">{t("Bank entries show cash movements. Add holdings separately to track market value and returns.","银行账单记录资金进出。添加持仓和价格后，可在下方查看市值与盈亏。")}</p>
          {flow.data.missing_fx > 0 && <p className="text-xs text-warning">{t("Trades missing exchange rates are excluded.","不含缺少汇率的交易。")}</p>}
        </div>
        <div><p className="text-xs text-fg-3">{t("Purchases","买入")}</p><Money className="text-xl font-semibold text-primary" minor={flow.data.buys}/></div>
        <div><p className="text-xs text-fg-3">{t("Sales","卖出")}</p><Money className="text-xl font-semibold" minor={flow.data.sales}/></div>
        <Button variant="soft" asChild><Link to="/transactions?txn_types=investment_buy,investment_sell">{t("View trades","查看交易")}</Link></Button>
      </Card>}
      <h2 className="mb-3 text-[17px] font-semibold tracking-[-0.02em]">{t("Current portfolio","当前投资组合")}</h2>
      {q.error ? (
        <Card><ErrorState error={q.error} onRetry={() => q.refetch()} /></Card>
      ) : !p ? (
        <><LoadingCards /><LoadingBlock className="mt-3" h={280} /></>
      ) : (
        <>
          {p.unvalued.length > 0 && (
            <div className="mb-3 flex items-start gap-2 rounded-md border border-warning/30 bg-warning-soft px-3 py-2 text-[12.5px] text-warning" role="status">
              <CircleAlert className="mt-px size-4 shrink-0" />
              <span>
                <b className="font-semibold">{t("Incomplete valuation", "估值不完整")}</b>{" · "}
                {t(`Market value leaves out ${p.unvalued.length} holding${p.unvalued.length === 1 ? "" : "s"} with no price or no exchange rate: `, `市值未包含 ${p.unvalued.length} 个缺少价格或汇率的持仓：`)}
                {p.unvalued.join(", ")}.{" "}
                <Link to="/networth#fx" className="font-medium underline underline-offset-2">{t("Manage exchange rates", "管理汇率")}</Link>
              </span>
            </div>
          )}
          {costUnknown.length > 0 && (
            <div className="mb-3 flex items-start gap-2 rounded-md border border-border bg-surface-2 px-3 py-2 text-[12.5px] text-fg-2" role="status">
              <Info className="mt-px size-4 shrink-0" />
              <span>{t(`Cost basis is incomplete for ${costUnknown.map((h) => h.name).join(", ")} — more units were sold than recorded, or units were transferred in without a cost. Unrealised and realised P/L are not shown for ${costUnknown.length === 1 ? "it" : "them"}.`,
                `${costUnknown.map((h) => h.name).join("、")} 的成本不完整 — 卖出数量超过已记录数量，或转入时未填写成本。因此不显示其未实现和已实现盈亏。`)}</span>
            </div>
          )}

          <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
            <KpiCard icon={<Wallet />} label={t(`Market value (${base})`, `市值（${base}）`)} value={<Money minor={p.total_market_value_minor} currency={base} />}
              sub={t(`${priced} of ${holdings.length} holdings priced`, `${holdings.length} 个持仓中 ${priced} 个有价格`)}
              footnote={p.unvalued.length ? <span className="text-warning">{t(`Excludes ${p.unvalued.length} unvalued`, `未含 ${p.unvalued.length} 个未估值持仓`)}</span> : undefined} />
            <KpiCard icon={<BadgeDollarSign />} label={t("Cost basis", "成本")} value={costUnknown.length ? "—" : <Money minor={p.total_cost_minor} currency={base} />}
              sub={t("FIFO · includes fees", "先进先出 · 含费用")}
              hint={t("What you paid for the units you still hold, including purchase fees, using first-in first-out lots.", "按先进先出批次计算的当前持有份额的买入成本（含买入费用）。")} />
            <KpiCard icon={<TrendingUp />} label={t("Unrealised P/L", "未实现盈亏")}
              value={unrealOk ? <PL minor={p.total_unrealised_minor} currency={base} /> : <span className="text-fg-3">—</span>}
              sub={unrealOk
                ? p.total_cost_minor > 0 ? <span className="num sensitive">{fmtPct(((p.total_unrealised_minor || 0) / p.total_cost_minor) * 100, 1, true)} {t("on cost", "（相对成本）")}</span> : undefined
                : t("Needs a price and full cost for every holding", "需要每个持仓都有价格和完整成本")}
              hint={t("Market value minus cost basis, from your latest stored prices. Not shown when any price or cost is missing.", "市值减成本，基于最近存储的价格。任一价格或成本缺失时不显示。")} />
            <KpiCard icon={<LineChart />} label={t("Realised P/L", "已实现盈亏")} value={<PL minor={p.total_realised_minor} currency={base} />}
              sub={<>{t("Dividends", "股息")} <Money minor={p.total_dividends_minor} currency={base} /></>} />
          </div>

          <Card className="mt-3 min-w-0">
            <CardHeader title={t("Holdings", "持仓")}
              subtitle={holdings.length ? t(`${holdings.length} active · amounts in each holding's currency`, `${holdings.length} 个活跃持仓 · 金额以各持仓币种显示`) : undefined} />
            {holdings.length === 0 ? (
              <EmptyState icon={<ChartPie />} title={t("No holdings yet", "还没有持仓")}
                body={t("Add a stock, ETF, fund or bond, then record your buys and sells (or import them from a CSV) and enter a price to value it.", "添加股票、ETF、基金或债券，记录买卖（或从 CSV 导入），并录入价格以进行估值。")}
                action={<Button variant="primary" className="rounded-full" onClick={() => setAddFund(true)}><Plus />{t("Add a unit trust", "添加 UT 基金")}</Button>} />
            ) : (
              <div className="overflow-x-auto pb-1">
                <table className="data-table w-full text-[13px]">
                  <thead>
                    <tr>
                      <th className="text-left">{t("Holding", "持仓")}</th>
                      <th className="hidden text-right lg:table-cell">{t("Units", "份额")}</th>
                      <th className="hidden text-right md:table-cell">{t("Latest price", "最新价格")}</th>
                      <th className="text-right">{t("Market value", "市值")}</th>
                      <th className="hidden text-right lg:table-cell">{t("Cost", "成本")}</th>
                      <th className="hidden text-right sm:table-cell">{t("Unrealised", "未实现")}</th>
                      <th className="w-10"><span className="sr-only">{t("Actions", "操作")}</span></th>
                    </tr>
                  </thead>
                  <tbody>
                    {holdings.map((h) => (
                      <tr key={h.holding_id} className={h.holding_id > 0 ? "cursor-pointer" : ""} onClick={() => h.holding_id > 0 && setDetailId(h.holding_id)}>
                        <td className="w-full max-w-0">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <button type="button" className="truncate text-left font-medium hover:text-primary hover:underline"
                              disabled={h.holding_id < 0} onClick={(e) => { e.stopPropagation(); setDetailId(h.holding_id); }}>{h.name}</button>
                            {h.unsupported_transaction_ids.length > 0 && <Badge tone="warning">{t("Check activity", "请检查交易")}</Badge>}
                          </div>
                          <div className="mt-0.5 truncate text-xs text-fg-3">
                            {[h.symbol, L.cls(h.asset_class), accountName(h.account_id), h.currency !== base ? h.currency : null].filter(Boolean).join(" · ")}
                            <span className="lg:hidden"> · {fmtQty(h.quantity)} {t("units", "份")}</span>
                          </div>
                        </td>
                        <td className="num hidden text-right lg:table-cell">{fmtQty(h.quantity)}</td>
                        <td className="hidden whitespace-nowrap text-right md:table-cell">
                          {h.price === null ? <Badge tone="warning">{t("Price missing", "缺少价格")}</Badge> : (
                            <>
                              <div className="num">{fmtPrice(h.price, h.currency)}</div>
                              <div className="mt-0.5 flex items-center justify-end gap-1 text-[11.5px] text-fg-3">
                                {h.stale_price && <Badge tone="warning">{t("Over 31 days old", "超过 31 天")}</Badge>}
                                <span>{fmtDate(h.price_date, lang)}</span>
                              </div>
                            </>
                          )}
                        </td>
                        <td className="whitespace-nowrap text-right">
                          {h.market_value_minor === null ? <span className="text-fg-3">—</span> : <Money minor={h.market_value_minor} currency={h.currency} className="font-semibold" />}
                          {h.currency !== base && h.market_value_minor !== null && (
                            <div className="text-[11.5px] text-fg-3">{h.market_value_base_minor === null ? t("no FX rate", "缺少汇率") : <Money minor={h.market_value_base_minor} currency={base} />}</div>
                          )}
                          {h.price === null && <div className="text-[11.5px] text-warning md:hidden">{t("Price missing", "缺少价格")}</div>}
                        </td>
                        <td className="hidden whitespace-nowrap text-right lg:table-cell">
                          {h.cost_basis_minor === null ? <Badge>{t("Unknown", "未知")}</Badge> : <Money minor={h.cost_basis_minor} currency={h.currency} />}
                        </td>
                        <td className="hidden whitespace-nowrap text-right sm:table-cell">
                          <PL minor={h.unrealised_gain_minor} currency={h.currency} cost={h.cost_basis_minor} />
                        </td>
                        <td className="text-right" onClick={(e) => e.stopPropagation()}>
                          {h.holding_id < 0 ? <Badge>{t("Statement", "账单快照")}</Badge> : <Menu trigger={<Button variant="ghost" size="icon-sm" aria-label={t(`Actions for ${h.name}`, `${h.name} 的操作`)}><MoreHorizontal /></Button>} items={menuFor(h)} />}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          {holdings.length > 0 && (
            <div className="mt-3 grid gap-3 lg:grid-cols-2">
              <AllocationCard p={p} base={base} />
              <Card className="min-w-0">
                <CardHeader icon={<Info className="size-4 text-fg-3" />} title={t("How values are worked out", "估值说明")} />
                <CardBody className="space-y-2 text-[13px] leading-relaxed text-fg-2">
                  <p>{t("Cost basis uses first-in, first-out lots: each sale uses up the oldest units first. Purchase fees are part of cost; sale fees reduce proceeds.", "成本按先进先出批次计算：每次卖出先消耗最早买入的份额。买入费用计入成本，卖出费用从收入中扣除。")}</p>
                  <p>{t("Market value is units × your latest stored price. A price older than 31 days is flagged. Unrealised P/L is shown only when the price and the full cost are known.", "市值 = 份额 × 最近存储的价格。超过 31 天的价格会被标记。仅在价格和完整成本均已知时显示未实现盈亏。")}</p>
                  <p>{t(`Holdings in other currencies are converted to ${base} with a rate from the last 7 days. `, `其他币种的持仓使用近 7 天内的汇率折算为 ${base}。`)}
                    <Link to="/networth#fx" className="inline-flex items-center gap-1 text-primary hover:underline"><ArrowLeftRight className="size-3.5" />{t("Exchange rates", "汇率")}</Link></p>
                  <p>{t("For a linked brokerage or investment account, record only its cash as a balance snapshot — holdings are added from their valuation.", "对于关联的证券或投资账户，余额快照只需记录现金部分 — 持仓按估值另行计入。")}</p>
                </CardBody>
              </Card>
            </div>
          )}
        </>
      )}

      <HoldingSheet h={detail} accountName={accountName} onClose={() => setDetailId(null)} onAction={(kind) => detail && setDialog({ kind, h: detail } as DialogState)} />
      <HoldingDialog open={dialog?.kind === "holding"} h={dialog?.kind === "holding" ? dialog.h : null} onClose={() => setDialog(null)} />
      <ActivityDialog h={dialog?.kind === "activity" ? dialog.h : null} onClose={() => setDialog(null)} />
      <PriceDialog h={dialog?.kind === "price" ? dialog.h : null} onClose={() => setDialog(null)} />
      <AddFundDialog open={addFund} onClose={() => setAddFund(false)} />
      <UpdateFundValueDialog fund={valueFor} onClose={() => setValueFor(null)} />
      <CsvDialog h={dialog?.kind === "csv" ? dialog.h : null} onClose={() => setDialog(null)} />
    </div>
  );
}

/* ------------------------------------------------------------------ allocation */
function AllocationCard({ p, base }: { p: Portfolio; base: string }) {
  const t = useT();
  const th = useChartTheme();
  const L = useLabels();
  const total = p.allocation.reduce((s, r) => s + r.amount_minor, 0);
  const order = (c: string) => { const i = ASSET_CLASSES.findIndex((x) => x.toLowerCase() === c.toLowerCase()); return i < 0 ? ASSET_CLASSES.length : i; };
  const rows = [...p.allocation].sort((a, b) => order(a.asset_class) - order(b.asset_class));
  const color = (c: string) => th.series[order(c) % th.series.length];
  return (
    <Card className="min-w-0">
      <CardHeader icon={<ChartPie className="size-4 text-fg-3" />} title={t("By asset class", "按资产类别")} subtitle={t(`Share of valued holdings in ${base}`, `已估值持仓占比（${base}）`)} />
      <CardBody>
        {total > 0 ? (
          <>
            <div className="flex h-2.5 w-full gap-[2px] overflow-hidden rounded-full" role="img"
              aria-label={rows.map((r) => `${L.cls(r.asset_class)} ${fmtPct((r.amount_minor / total) * 100)}`).join(", ")}>
              {rows.map((r) => <div key={r.asset_class} className="h-full first:rounded-l-full last:rounded-r-full" style={{ width: `${(r.amount_minor / total) * 100}%`, background: color(r.asset_class) }} />)}
            </div>
            <ul className="mt-3 space-y-0.5">
              {rows.map((r) => (
                <li key={r.asset_class} className="flex items-center justify-between gap-3 py-1 text-[13px]">
                  <span className="flex min-w-0 items-center gap-2 text-fg-2">
                    <span className="size-2 shrink-0 rounded-full" style={{ background: color(r.asset_class) }} />
                    <span className="truncate">{L.cls(r.asset_class)}</span>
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
          <p className="py-6 text-center text-[13px] text-fg-3">{t("Add a price to a holding to see its share.", "为持仓添加价格后即可查看占比。")}</p>
        )}
      </CardBody>
    </Card>
  );
}

/* ------------------------------------------------------------------ holding detail */
function HoldingSheet({ h, accountName, onClose, onAction }: {
  h: Holding | null; accountName: (id: number | null) => string | undefined; onClose: () => void; onAction: (k: "activity" | "price" | "csv" | "holding") => void;
}) {
  const t = useT();
  const { lang } = useApp();
  const L = useLabels();
  const confirm = useConfirm();
  const refresh = useInvalidateAll();
  const del = useMutation({
    mutationFn: (id: number) => api.del(`/api/investment-transactions/${id}`),
    onSuccess: () => { toast.success(t("Activity deleted", "已删除交易")); void refresh(); },
    onError: (e) => toast.error(errMsg(e)),
  });
  const remove = async (x: InvTxn) => {
    const ok = await confirm({
      title: t("Delete this activity?", "删除此交易？"),
      body: t(`${L.kind(x.kind)} on ${fmtDate(x.date, "en")} will be removed and units, cost basis and P/L recalculated. This cannot be undone.`,
        `${fmtDate(x.date, "zh")} 的“${L.kind(x.kind)}”将被删除，份额、成本和盈亏会重新计算。此操作无法撤销。`),
      confirmLabel: t("Delete", "删除"), danger: true,
    });
    if (ok) del.mutate(x.id);
  };
  const stat = (label: ReactNode, value: ReactNode, sub?: ReactNode) => (
    <div className="min-w-0 rounded-lg bg-surface-2 px-3 py-2">
      <div className="text-[11.5px] font-medium text-fg-3">{label}</div>
      <div className="mt-0.5 truncate text-[14px] font-semibold">{value}</div>
      {sub && <div className="truncate text-[11.5px] text-fg-3">{sub}</div>}
    </div>
  );
  return (
    <Sheet open={!!h} onOpenChange={(o) => !o && onClose()} width={640} title={h?.name ?? ""}
      description={h ? [h.symbol, L.cls(h.asset_class), accountName(h.account_id), h.currency].filter(Boolean).join(" · ") : undefined}
      footer={h && (
        <>
          <Button variant="outline" onClick={() => onAction("holding")}><PencilLine />{t("Edit", "编辑")}</Button>
          <Button variant="primary" onClick={() => onAction("activity")}><Receipt />{t("Record activity", "记录交易")}</Button>
        </>
      )}>
      {h && (
        <div className="space-y-4">
          {(h.price === null || h.stale_price) && (
            <div className="flex items-start gap-2 rounded-md border border-warning/30 bg-warning-soft px-3 py-2 text-[12.5px] text-warning" role="status">
              <CircleAlert className="mt-px size-4 shrink-0" />
              <span>{h.price === null ? t("No price yet — this holding has no market value until you add one.", "尚无价格 — 添加价格前该持仓没有市值。")
                : t(`The latest price is from ${fmtDate(h.price_date, "en")}, more than 31 days ago.`, `最新价格来自 ${fmtDate(h.price_date, "zh")}，已超过 31 天。`)}</span>
            </div>
          )}
          {h.unsupported_transaction_ids.length > 0 && (
            <div className="flex items-start gap-2 rounded-md border border-warning/30 bg-warning-soft px-3 py-2 text-[12.5px] text-warning" role="status">
              <CircleAlert className="mt-px size-4 shrink-0" />
              <span>{t(`${h.unsupported_transaction_ids.length} activit${h.unsupported_transaction_ids.length === 1 ? "y was" : "ies were"} skipped because the units were zero or the type isn't supported (IDs ${h.unsupported_transaction_ids.join(", ")}). Delete and re-enter ${h.unsupported_transaction_ids.length === 1 ? "it" : "them"}.`,
                `${h.unsupported_transaction_ids.length} 笔交易因份额为零或类型不受支持而被跳过（编号 ${h.unsupported_transaction_ids.join("、")}），请删除后重新录入。`)}</span>
            </div>
          )}
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {stat(t("Units held", "持有份额"), <span className="num">{fmtQty(h.quantity)}</span>)}
            {stat(t("Latest price", "最新价格"), h.price === null ? <span className="text-warning">{t("Missing", "缺失")}</span> : <span className="num">{fmtPrice(h.price, h.currency)}</span>,
              h.price_date ? `${fmtDate(h.price_date, lang)} · ${L.source(h.price_source)}` : undefined)}
            {stat(t("Market value", "市值"), <Money minor={h.market_value_minor} currency={h.currency} />)}
            {stat(t("Cost basis", "成本"), h.cost_basis_minor === null ? <span className="text-fg-3">{t("Unknown", "未知")}</span> : <Money minor={h.cost_basis_minor} currency={h.currency} />, h.cost_method)}
            {stat(t("Unrealised P/L", "未实现盈亏"), <PL minor={h.unrealised_gain_minor} currency={h.currency} className="items-start" />)}
            {stat(t("Realised P/L", "已实现盈亏"), <PL minor={h.realised_gain_minor} currency={h.currency} className="items-start" />)}
            {stat(t("Dividends", "股息"), <Money minor={h.dividends_minor} currency={h.currency} />)}
            {stat(t("Fees", "费用"), <Money minor={h.fees_minor} currency={h.currency} />)}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={() => onAction("price")}><Tag />{t("Add price", "添加价格")}</Button>
            <Button size="sm" variant="outline" onClick={() => onAction("csv")}><FileUp />{t("Import trades (CSV)", "导入交易（CSV）")}</Button>
          </div>

          <div>
            <SectionTitle className="mt-2">{t("Activity", "交易记录")} <span className="num font-normal normal-case">· {h.transactions.length}</span></SectionTitle>
            {h.transactions.length === 0 ? (
              <EmptyState compact icon={<Receipt />} title={t("No activity yet", "暂无交易")}
                body={t("Record a buy, or import your trade history from a CSV file.", "记录一笔买入，或从 CSV 文件导入交易记录。")}
                action={<Button size="sm" variant="primary" onClick={() => onAction("activity")}><Plus />{t("Record activity", "记录交易")}</Button>} />
            ) : (
              <div className="overflow-x-auto rounded-lg border border-border">
                <table className="data-table w-full text-[13px]">
                  <thead>
                    <tr>
                      <th className="text-left">{t("Date", "日期")}</th>
                      <th className="text-left">{t("Activity", "类型")}</th>
                      <th className="hidden text-right sm:table-cell">{t("Units", "份额")}</th>
                      <th className="hidden text-right sm:table-cell">{t("Price", "价格")}</th>
                      <th className="text-right">{t("Amount", "金额")}</th>
                      <th className="w-10"><span className="sr-only">{t("Actions", "操作")}</span></th>
                    </tr>
                  </thead>
                  <tbody>
                    {h.transactions.map((x) => (
                      <tr key={x.id}>
                        <td className="whitespace-nowrap">{fmtDate(x.date, lang)}</td>
                        <td className="max-w-[200px]">
                          <Badge tone={x.kind === "buy" || x.kind === "transfer_in" || x.kind === "reinvest" ? "primary" : x.kind === "sell" || x.kind === "transfer_out" ? "info" : "neutral"}>{L.kind(x.kind)}</Badge>
                          <div className="truncate text-[11.5px] text-fg-3 sm:hidden">{x.quantity ? `${fmtQty(x.quantity)} @ ${fmtPrice(x.price, h.currency)}` : ""}</div>
                          {x.note && <div className="sensitive truncate text-[11.5px] text-fg-3" title={x.note}>{x.note}</div>}
                        </td>
                        <td className="num hidden text-right sm:table-cell">{fmtQty(x.quantity)}</td>
                        <td className="num hidden whitespace-nowrap text-right sm:table-cell">{fmtPrice(x.price, h.currency)}</td>
                        <td className="whitespace-nowrap text-right">
                          {x.amount_minor ? <Money minor={x.amount_minor} currency={h.currency} /> : <span className="text-fg-3">—</span>}
                          {x.fees_minor ? <div className="text-[11.5px] text-fg-3">{t("fees", "费用")} <Money minor={x.fees_minor} currency={h.currency} /></div> : null}
                        </td>
                        <td className="text-right">
                          <Button variant="ghost" size="icon-sm" aria-label={t("Delete activity", "删除交易")} disabled={del.isPending} onClick={() => remove(x)}><Trash2 /></Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}
    </Sheet>
  );
}

/* ------------------------------------------------------------------ add / edit holding */
function HoldingDialog({ open, h, onClose }: { open: boolean; h: Holding | null; onClose: () => void }) {
  const t = useT();
  const L = useLabels();
  const refresh = useInvalidateAll();
  const ref = useReference().data;
  const accounts = useAccounts(true).data || [];
  const isNew = !h;
  const init = () => ({ name: h?.name || "", symbol: h?.symbol || "", asset_class: h?.asset_class || "stock", currency: h?.currency || "SGD", account_id: h?.account_id ? String(h.account_id) : "", notes: "" });
  const [f, setF] = useState(init);
  useEffect(() => { if (open) setF(init()); }, [open, h]); // eslint-disable-line react-hooks/exhaustive-deps
  const classOptions: Option[] = [...ASSET_CLASSES, ...(h && !ASSET_CLASSES.includes(h.asset_class) ? [h.asset_class] : [])].map((c) => ({ value: c, label: L.cls(c) }));
  const accOptions: Option[] = accounts
    .filter((a) => (["investment", "brokerage"].includes(a.type) && !a.is_archived) || String(a.id) === f.account_id)
    .map((a) => ({ value: String(a.id), label: a.name, hint: a.currency }));
  const curOptions: Option[] = (ref?.currencies || ["SGD"]).map((c) => ({ value: c, label: c }));
  const valid = !!f.name.trim();
  const save = useMutation({
    mutationFn: () => {
      const common = { name: f.name.trim(), symbol: f.symbol.trim() || null, asset_class: f.asset_class, account_id: f.account_id ? Number(f.account_id) : null };
      return isNew
        ? api.post("/api/holdings", { ...common, currency: f.currency, notes: f.notes.trim() || null })
        : api.patch(`/api/holdings/${h!.holding_id}`, common);
    },
    onSuccess: () => { toast.success(isNew ? t("Holding added", "已添加持仓") : t("Holding saved", "已保存持仓")); void refresh(); onClose(); },
    onError: (e) => toast.error(errMsg(e)),
  });
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()} title={isNew ? t("Add holding", "添加持仓") : t("Edit holding", "编辑持仓")}
      description={isNew ? t("Then record your purchases and add a price to value it.", "之后记录买入并添加价格以进行估值。") : undefined}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>{t("Cancel", "取消")}</Button>
          <Button variant="primary" loading={save.isPending} disabled={!valid} onClick={() => save.mutate()}>{isNew ? t("Add holding", "添加持仓") : t("Save holding", "保存持仓")}</Button>
        </>
      }>
      <form className="grid gap-3 sm:grid-cols-2" autoComplete="off" onSubmit={(e) => { e.preventDefault(); if (valid) save.mutate(); }}>
        <Field label={t("Security name", "证券名称")} className="sm:col-span-2">
          <Input autoFocus value={f.name} maxLength={160} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder={t("e.g. STI ETF", "例如：STI ETF")} />
        </Field>
        <Field label={t("Ticker or code (optional)", "代码（可选）")}>
          <Input value={f.symbol} maxLength={40} onChange={(e) => setF({ ...f, symbol: e.target.value })} placeholder="ES3" />
        </Field>
        <Field label={t("Asset class", "资产类别")}>
          <Select value={f.asset_class} onChange={(v) => setF({ ...f, asset_class: v })} options={classOptions} ariaLabel={t("Asset class", "资产类别")} />
        </Field>
        <Field label={t("Currency", "币种")} hint={isNew ? t("Prices and trades are entered in this currency", "价格和交易以此币种录入") : t("Fixed after creation", "创建后不可更改")}>
          <Select value={f.currency} onChange={(v) => setF({ ...f, currency: v })} options={curOptions} disabled={!isNew} ariaLabel={t("Currency", "币种")} />
        </Field>
        <Field label={t("Held in account", "所属账户")} hint={t("Its value is added to this account in net worth", "其估值计入该账户的净资产")}>
          <Select value={f.account_id} onChange={(v) => setF({ ...f, account_id: v })} options={accOptions} allowEmpty emptyLabel={t("Not linked", "未关联")} ariaLabel={t("Account", "账户")} />
        </Field>
        {isNew && (
          <Field label={t("Notes (optional)", "备注（可选）")} className="sm:col-span-2">
            <Textarea rows={2} value={f.notes} maxLength={2000} onChange={(e) => setF({ ...f, notes: e.target.value })} />
          </Field>
        )}
      </form>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ record activity */
function ActivityDialog({ h, onClose }: { h: Holding | null; onClose: () => void }) {
  const t = useT();
  const L = useLabels();
  const refresh = useInvalidateAll();
  const blank = { trade_date: isoDate(new Date()), kind: "buy" as Kind, quantity: "", price: "", amount: "", fees: "", note: "" };
  const [f, setF] = useState(blank);
  useEffect(() => { if (h) setF(blank); }, [h?.holding_id]); // eslint-disable-line react-hooks/exhaustive-deps
  const set = (k: keyof typeof blank, v: string) => setF((x) => ({ ...x, [k]: v }));
  const cur = h?.currency || "SGD";
  const n = (s: string) => (s.trim() === "" ? null : Number(s));
  const qty = n(f.quantity), price = n(f.price), amount = n(f.amount), fees = n(f.fees);
  const bad = (v: number | null) => v !== null && (!Number.isFinite(v) || v < 0);
  const gross = amount !== null ? amount : qty !== null && price !== null ? qty * price : null;

  const error = useMemo(() => {
    if (!f.trade_date) return t("Choose the trade date", "请选择交易日期");
    if ([qty, price, amount, fees].some(bad)) return t("Use positive numbers", "请输入正数");
    if (NEEDS_QTY.has(f.kind) && !(qty && qty > 0)) return f.kind === "split" ? t("Enter the split ratio", "请输入拆合比例") : t("Enter the number of units", "请输入份额");
    if (PRICED.has(f.kind) && !price && !amount) return t("Enter a unit price or a gross amount", "请输入单价或总金额");
    if (AMOUNT_ONLY.has(f.kind) && !amount) return t("Enter an amount", "请输入金额");
    return null;
  }, [f, qty, price, amount, fees, t]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = useMutation({
    mutationFn: () => {
      const body: Record<string, string> = { trade_date: f.trade_date, kind: f.kind };
      for (const k of ["quantity", "price", "amount", "fees", "note"] as const) if (f[k].trim() !== "") body[k] = f[k].trim();
      return api.post(`/api/holdings/${h!.holding_id}/transactions`, body);
    },
    onSuccess: () => {
      toast.success(t(`${L.kind(f.kind)} recorded`, `已记录${L.kind(f.kind)}`));
      void refresh();
      onClose();
    },
    onError: (e) => toast.error(errMsg(e)),
  });

  const showQty = NEEDS_QTY.has(f.kind);
  const showPrice = PRICED.has(f.kind);
  const showAmount = f.kind !== "split";
  const showFees = !["split", "fee"].includes(f.kind);
  const amountLabel = AMOUNT_ONLY.has(f.kind) ? t(`Amount (${cur})`, `金额（${cur}）`)
    : f.kind === "transfer_in" ? t(`Cost value (${cur}, optional)`, `成本金额（${cur}，可选）`)
      : f.kind === "transfer_out" ? t(`Value (${cur}, optional)`, `金额（${cur}，可选）`)
        : t(`Gross amount (${cur}, optional)`, `总金额（${cur}，可选）`);

  return (
    <Dialog open={!!h} onOpenChange={(o) => !o && onClose()} title={t("Record activity", "记录交易")} description={h?.name}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>{t("Cancel", "取消")}</Button>
          <Button variant="primary" loading={save.isPending} disabled={!!error} onClick={() => save.mutate()}>{t("Save activity", "保存交易")}</Button>
        </>
      }>
      {h && (
        <form className="grid gap-3 sm:grid-cols-2" autoComplete="off" onSubmit={(e) => { e.preventDefault(); if (!error) save.mutate(); }}>
          <Field label={t("Activity", "类型")}>
            <Select value={f.kind} onChange={(v) => set("kind", v)} options={KINDS.map((k) => ({ value: k, label: L.kind(k) }))} ariaLabel={t("Activity", "类型")} />
          </Field>
          <Field label={t("Trade date", "交易日期")}>
            <Input type="date" value={f.trade_date} max={isoDate(new Date())} onChange={(e) => set("trade_date", e.target.value)} />
          </Field>
          {showQty && (
            <Field label={f.kind === "split" ? t("Split ratio", "拆合比例") : t("Units", "份额")}
              hint={f.kind === "split" ? t("New units per old unit — 2 for a 2-for-1 split, 0.5 for a 1-for-2 consolidation", "每 1 份旧份额对应的新份额 — 1 拆 2 填 2，2 合 1 填 0.5")
                : f.kind === "sell" || f.kind === "transfer_out" ? t(`You hold ${fmtQty(h.quantity)} units`, `当前持有 ${fmtQty(h.quantity)} 份`) : undefined}>
              <Input type="number" inputMode="decimal" min={0} step="any" value={f.quantity} onChange={(e) => set("quantity", e.target.value)} />
            </Field>
          )}
          {showPrice && (
            <Field label={t(`Unit price (${cur})`, `单价（${cur}）`)}>
              <Input type="number" inputMode="decimal" min={0} step="any" value={f.price} onChange={(e) => set("price", e.target.value)} />
            </Field>
          )}
          {showAmount && (
            <Field label={amountLabel}
              hint={showPrice ? t("Overrides units × price, e.g. the settled amount on your contract note", "将覆盖份额 × 单价，例如成交单上的结算金额")
                : f.kind === "transfer_in" ? t("Leave empty if unknown — cost basis will then be marked incomplete", "未知可留空 — 成本将标记为不完整") : undefined}>
              <Input type="number" inputMode="decimal" min={0} step="any" value={f.amount} onChange={(e) => set("amount", e.target.value)} />
            </Field>
          )}
          {showFees && (
            <Field label={t(`Fees (${cur})`, `费用（${cur}）`)}>
              <Input type="number" inputMode="decimal" min={0} step="any" value={f.fees} onChange={(e) => set("fees", e.target.value)} placeholder="0.00" />
            </Field>
          )}
          <Field label={t("Note (optional)", "备注（可选）")} className="sm:col-span-2">
            <Input value={f.note} maxLength={500} onChange={(e) => set("note", e.target.value)} />
          </Field>
          <div className="flex min-h-[20px] flex-wrap items-center justify-between gap-2 text-[12.5px] sm:col-span-2">
            {error ? <span className="text-fg-3">{error}</span> : <span />}
            {showPrice && gross !== null && Number.isFinite(gross) && (
              <span className="text-fg-3">{t("Gross amount", "总金额")} <b className="num sensitive text-fg">{cur} {gross.toLocaleString("en-SG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</b></span>
            )}
          </div>
        </form>
      )}
    </Dialog>
  );
}

/* ------------------------------------------------------------------ manual price */
function PriceDialog({ h, onClose }: { h: Holding | null; onClose: () => void }) {
  const t = useT();
  const { lang } = useApp();
  const refresh = useInvalidateAll();
  const [f, setF] = useState({ price: "", date: isoDate(new Date()) });
  useEffect(() => { if (h) setF({ price: "", date: isoDate(new Date()) }); }, [h?.holding_id]); // eslint-disable-line react-hooks/exhaustive-deps
  const n = Number(f.price);
  const valid = f.price.trim() !== "" && Number.isFinite(n) && n > 0 && !!f.date;
  const save = useMutation({
    mutationFn: () => api.post(`/api/holdings/${h!.holding_id}/prices`, { price: f.price.trim(), date: f.date }),
    onSuccess: () => { toast.success(t("Price saved", "已保存价格")); void refresh(); onClose(); },
    onError: (e) => toast.error(errMsg(e)),
  });
  const cur = h?.currency || "SGD";
  const units = Number(h?.quantity || 0);
  return (
    <Dialog open={!!h} onOpenChange={(o) => !o && onClose()} size="sm" title={t("Add price", "添加价格")} description={h?.name}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>{t("Cancel", "取消")}</Button>
          <Button variant="primary" loading={save.isPending} disabled={!valid} onClick={() => save.mutate()}>{t("Save price", "保存价格")}</Button>
        </>
      }>
      {h && (
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (valid) save.mutate(); }}>
          <p className="text-[12.5px] text-fg-3">
            {h.price === null ? t("No price stored yet.", "尚未存储价格。")
              : t(`Latest stored price: ${fmtPrice(h.price, cur)} on ${fmtDate(h.price_date, "en")}.`, `最近存储的价格：${fmtPrice(h.price, cur)}（${fmtDate(h.price_date, "zh")}）。`)}
          </p>
          <Field label={t(`Unit price (${cur})`, `单价（${cur}）`)} hint={t("From your broker statement, contract note or fund factsheet.", "来自券商结单、成交单或基金资料。")}>
            <Input autoFocus type="number" inputMode="decimal" min={0} step="any" value={f.price} onChange={(e) => setF({ ...f, price: e.target.value })} />
          </Field>
          <Field label={t("Price date", "价格日期")} hint={t("A second manual price for the same day replaces the first.", "同一天再次录入将替换原价格。")}>
            <Input type="date" value={f.date} max={isoDate(new Date())} onChange={(e) => setF({ ...f, date: e.target.value })} />
          </Field>
          {valid && units > 0 && (
            <p className="text-[12.5px] text-fg-3">{t("Values your", "按此价格，")} <span className="num">{fmtQty(h.quantity)}</span> {t("units at", "份估值为")}{" "}
              <b className="num sensitive text-fg">{cur} {(units * n).toLocaleString("en-SG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</b>
              {lang === "en" ? "." : "。"}</p>
          )}
        </form>
      )}
    </Dialog>
  );
}

/* ------------------------------------------------------------------ CSV import */
const SAMPLE = "trade_date,kind,quantity,price,amount,fees\n2025-06-10,buy,5,13.25,,1.00\n2025-09-02,dividend,,,12.40,\n2025-11-18,sell,2,14.10,,1.00";

function CsvDialog({ h, onClose }: { h: Holding | null; onClose: () => void }) {
  const t = useT();
  const confirm = useConfirm();
  const refresh = useInvalidateAll();
  const [file, setFile] = useState<File | null>(null);
  const [text, setText] = useState<string | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  useEffect(() => { setFile(null); setText(null); setReadError(null); }, [h?.holding_id]);

  const pick = async (f: File | undefined) => {
    setFile(f || null); setText(null); setReadError(null);
    if (!f) return;
    if (f.size > 512000) { setReadError(t("Choose a file smaller than 512 KB.", "请选择小于 512 KB 的文件。")); return; }
    try {
      setText(new TextDecoder("utf-8", { fatal: true }).decode(await f.arrayBuffer()));
    } catch {
      setReadError(t("This file isn't UTF-8 text. Save it as “CSV UTF-8” and try again.", "该文件不是 UTF-8 文本。请另存为“CSV UTF-8”后重试。"));
    }
  };
  const lines = (text || "").replace(/^﻿/, "").split(/\r?\n/).filter((l) => l.trim() !== "");
  const rows = Math.max(0, lines.length - 1);
  const header = (lines[0] || "").toLowerCase();
  const headerOk = !text || (header.includes("trade_date") && header.includes("kind"));
  const tooMany = rows > 1000;
  const valid = !!text && rows > 0 && headerOk && !tooMany;

  const upload = useMutation({
    mutationFn: () => api.post<{ imported: number }>(`/api/holdings/${h!.holding_id}/csv`, { csv: text }),
    onSuccess: (r) => {
      const n = r?.imported ?? rows;
      toast.success(t(`${n} trade${n === 1 ? "" : "s"} imported`, `已导入 ${n} 笔交易`));
      void refresh();
      onClose();
    },
    onError: (e) => toast.error(errMsg(e)),
  });
  const submit = async () => {
    if (!h || !file) return;
    const ok = await confirm({
      title: t(`Record ${rows} trade${rows === 1 ? "" : "s"} in “${h.name}”?`, `在“${h.name}”中记录 ${rows} 笔交易？`),
      body: t(`All rows from ${file.name} are checked and saved together — if any row is invalid, nothing is saved. Only an identical file is recognised as a duplicate, so make sure these trades aren't already recorded.`,
        `${file.name} 中的所有行会一起校验并保存 — 任一行无效则全部不保存。只有完全相同的文件才会被识别为重复，请确认这些交易尚未记录。`),
      confirmLabel: t("Import trades", "导入交易"),
    });
    if (ok) upload.mutate();
  };

  return (
    <Dialog open={!!h} onOpenChange={(o) => !o && onClose()} size="lg" title={t("Import trades from CSV", "从 CSV 导入交易")} description={h?.name}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>{t("Cancel", "取消")}</Button>
          <Button variant="primary" loading={upload.isPending} disabled={!valid} onClick={submit}><FileUp />{t("Import trades", "导入交易")}</Button>
        </>
      }>
      {h && (
        <div className="space-y-4">
          <div className="grid gap-4 md:grid-cols-2">
            <div className="space-y-2 text-[13px] leading-relaxed text-fg-2">
              <p>{t("One UTF-8 CSV per holding, with a header row. Up to 1,000 rows and 512 KB.", "每个持仓一个 UTF-8 CSV 文件，需包含表头。最多 1,000 行、512 KB。")}</p>
              <ul className="list-disc space-y-1 pl-4">
                <li>{t("Required columns: trade_date (YYYY-MM-DD) and kind.", "必填列：trade_date（YYYY-MM-DD）和 kind。")}</li>
                <li>{t("Optional: quantity, price, amount, fees, currency, note.", "可选列：quantity、price、amount、fees、currency、note。")}</li>
                <li>{t(`Use gross amounts in ${h.currency}; the currency column, if present, must be ${h.currency}.`, `金额请使用 ${h.currency} 总额；如有 currency 列，必须为 ${h.currency}。`)}</li>
                <li>{t("kind is one of: ", "kind 可选值：")}<span className="font-mono text-[12px]">{KINDS.join(", ")}</span></li>
              </ul>
            </div>
            <div>
              <div className="mb-1 text-[12.5px] font-medium text-fg-2">{t("Example", "示例")}</div>
              <pre className="overflow-x-auto rounded-md border border-border bg-surface-2 p-3 font-mono text-[12px] leading-relaxed text-fg-2">{SAMPLE}</pre>
            </div>
          </div>
          <Field label={t("Trade file (CSV)", "交易文件（CSV）")} htmlFor="trade-csv" error={readError}>
            <input id="trade-csv" type="file" accept=".csv,text/csv"
              className="block w-full min-w-0 text-[13px] text-fg-2 file:mr-3 file:h-8 file:cursor-pointer file:rounded-md file:border file:border-solid file:border-border-strong file:bg-surface file:px-3 file:text-[13px] file:font-medium file:text-fg hover:file:bg-surface-2"
              onChange={(e) => void pick(e.target.files?.[0])} />
          </Field>
          {file && text !== null && (
            <div className="rounded-lg border border-border">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2 text-[12.5px]">
                <span className="truncate font-medium">{file.name} <span className="font-normal text-fg-3">· {fmtBytes(file.size)}</span></span>
                <span className={cn("num", tooMany || !headerOk || rows === 0 ? "text-danger" : "text-fg-2")}>
                  {!headerOk ? t("Header must include trade_date and kind", "表头须包含 trade_date 和 kind")
                    : rows === 0 ? t("No data rows", "没有数据行")
                      : tooMany ? t(`${rows} rows — the limit is 1,000`, `${rows} 行 — 上限为 1,000 行`)
                        : t(`${rows} row${rows === 1 ? "" : "s"} to import`, `将导入 ${rows} 行`)}
                </span>
              </div>
              <pre className="sensitive max-h-40 overflow-auto p-3 font-mono text-[12px] leading-relaxed text-fg-2">{lines.slice(0, 8).join("\n")}{lines.length > 8 ? `\n… ${lines.length - 8} ${t("more", "更多")}` : ""}</pre>
            </div>
          )}
        </div>
      )}
    </Dialog>
  );
}
