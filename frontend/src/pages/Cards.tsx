/* Credit cards, the way you hold them: pick a card, then see what you owe, when it's due, how much of the
   limit is used, how its spending moved over the months and where it went. */
import { useQuery } from "@tanstack/react-query";
import { CalendarClock, CircleCheck, CreditCard, ListOrdered, TriangleAlert, Upload } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router";
import { CardCaption, CardFace, productName, walletAccounts } from "@/components/cardface";
import { EChart, axisStyle, baseOption, useChartTheme } from "@/components/chart";
import { EmptyState, ErrorState, LoadingBlock, Money, PageHeader, SectionTitle } from "@/components/common";
import { PeriodBar, WhereItWent, prevCovered, useOpenOnSuggestedPeriod, usePeriodLabel } from "@/components/overview";
import { CategoryBadge } from "@/components/txn/badges";
import { TransactionDrawer } from "@/components/txn/TransactionDrawer";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader, Skeleton } from "@/components/ui/core";
import { useWealthOverview, type AccountRow, type WealthOverview } from "@/components/wealth";
import { api } from "@/lib/api";
import { fmtAxisMoney, fmtDate, fmtMoney, fmtMonth, fmtPct, toMajor } from "@/lib/format";
import { useApp, useFilterParams, useT } from "@/lib/store";
import { cn, readPref, writePref } from "@/lib/utils";

export default function Cards() {
  const t = useT();
  const { filters } = useApp();
  const wq = useWealthOverview(useFilterParams(useMemo(() => ({ accounts: undefined }), [])));
  const w = wq.data;
  const cards = walletAccounts(w).cards;
  useOpenOnSuggestedPeriod(w);
  const [sel, setSelState] = useState<number | null>(() => readPref<number | null>("cards.selected", null));
  const setSel = (id: number) => { setSelState(id); writePref("cards.selected", id); };
  const card = cards.find((c) => c.account_id === sel) || cards[0];
  const params = useMemo(() => (card ? { start: filters.start, end: filters.end, accounts: [card.account_id], trend_months: "12" } : null), [card?.account_id, filters.start, filters.end]);
  const dq = useQuery({ queryKey: ["dashboard", params], queryFn: () => api.get("/api/dashboard", params!), enabled: !!params });
  const nav = useNavigate();
  const [txnId, setTxnId] = useState<number | null>(null);

  if (wq.error) return <ErrorState error={wq.error} onRetry={() => wq.refetch()} />;
  return (
    <div>
      <PageHeader title={t("Credit cards", "信用卡")}
        subtitle={t("What each card owes, when it's due, and where its money went.", "每张卡欠多少、什么时候还、钱花在哪。")}
        actions={<PeriodBar />} />
      {!w ? <div className="flex gap-5">{[0, 1].map((i) => <Skeleton key={i} className="aspect-[1.586] w-[340px] rounded-[16px]" />)}</div>
        : !cards.length ? (
          <Card className="rounded-[24px]">
            <EmptyState icon={<CreditCard />} title={t("No credit cards yet", "还没有信用卡")}
              body={t("Import a card statement. Each card then appears here with its bill, due date and spending.", "导入信用卡账单后，每张卡都会出现在这里，并显示账单、还款日和消费。")}
              action={<Button asChild variant="primary" className="rounded-full"><Link to="/import"><Upload />{t("Import a card statement", "导入信用卡账单")}</Link></Button>} />
          </Card>
        ) : <>
          <ul className="-mx-1 flex snap-x gap-6 overflow-x-auto px-1 pb-4 pt-2" aria-label={t("Your cards", "你的卡")}>
            {cards.map((c) => {
              const on = c.account_id === card?.account_id;
              return (
                <li key={c.account_id} className="snap-start">
                  <button type="button" onClick={() => setSel(c.account_id)} aria-pressed={on} aria-label={c.name}
                    className={cn("wallet-item block rounded-[18px] text-left outline-none", on && "is-on", cards.length > 1 && !on && "is-dim")}>
                    <CardFace a={c} size="lg" />
                    <CardCaption a={c} />
                  </button>
                </li>
              );
            })}
          </ul>
          {card && <CardDetail card={card} w={w} d={dq.data} loading={dq.isLoading}
            onCategory={(id) => nav(`/transactions?account_ids=${card.account_id}&category_ids=${id}&start=${filters.start}&end=${filters.end}`)}
            onTxn={setTxnId} />}
        </>}
      <TransactionDrawer id={txnId} onClose={() => setTxnId(null)} />
    </div>
  );
}

function CardDetail({ card, w, d, loading, onCategory, onTxn }: {
  card: AccountRow; w: WealthOverview; d: any; loading: boolean; onCategory: (id: number) => void; onTxn: (id: number) => void;
}) {
  const t = useT();
  const label = usePeriodLabel();
  return (
    <>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <BillPanel card={card} />
        <CreditPanel card={card} />
      </div>
      <SectionTitle>{t(`${productName(card)} · ${label}`, `${productName(card)} · ${label}`)}</SectionTitle>
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
        <CardMonths card={card} w={w} />
        {loading || !d ? <LoadingBlock h={320} /> : <WhereItWent d={d} comparable={prevCovered(w, d, [card.account_id])} onPick={onCategory} />}
      </div>
      <div className="mt-4"><CardTransactions card={card} onTxn={onTxn} /></div>
    </>
  );
}

/* ------------------------------------------------------------------ the bill */
function BillPanel({ card }: { card: AccountRow }) {
  const t = useT();
  const { lang } = useApp();
  const b = card.bill;
  if (!b) {
    return (
      <Card className="rounded-[22px]">
        <CardHeader icon={<CalendarClock className="size-4 text-fg-3" />} title={t("This card's bill", "本期账单")} />
        <CardBody><p className="text-[13px] text-fg-3">{t("Import this card's statement to see the amount to pay and the due date.", "导入这张卡的账单后，这里会显示应还金额和还款日。")}</p></CardBody>
      </Card>
    );
  }
  const days = b.days_to_due;
  const head = b.status === "nothing_due" ? t("Nothing to pay", "无需还款")
    : b.status === "paid" ? t("Paid in full", "已还清")
      : b.status === "unverified" ? t("Payment unverified", "还款待核实")
      : b.status === "overdue" ? t("Overdue", "已逾期") : t("To pay", "应还");
  const tone = b.status === "unverified" ? "text-warning" : b.status === "overdue" ? "text-negative" : b.status === "due" && days != null && days <= 5 ? "text-warning" : b.status === "due" ? "text-fg" : "text-positive";
  return (
    <Card className="rounded-[22px]">
      <CardHeader icon={<CalendarClock className="size-4 text-fg-3" />} title={t("Latest bill", "最新账单")}
        subtitle={b.statement_date ? t(`Statement of ${fmtDate(b.statement_date, "en")}`, `${fmtDate(b.statement_date, "zh")} 的账单`) : undefined} />
      <CardBody>
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className={cn("flex items-center gap-1.5 text-[13px] font-medium", tone)}>
              {b.status === "overdue" || b.status === "unverified" ? <TriangleAlert className="size-4" /> : b.status === "due" ? null : <CircleCheck className="size-4" />}{head}
            </p>
            <p className="figure-lg mt-1 text-fg sensitive">{fmtMoney(b.status === "unverified" || b.status === "due" || b.status === "overdue" ? b.remaining_minor : 0)}</p>
            {(card.balance_minor ?? 0) > 0 && <p className="mt-1 text-[12.5px] text-positive">{t("In credit ", "溢缴 ")}<Money minor={card.balance_minor} /></p>}
          </div>
          {b.status === "unverified" && <p>{t("Statement coverage ends before the due date. Import later records to verify payment.", "账单未覆盖到期日，需后续记录核实还款。")}</p>}
          {b.due_date && (b.status === "due" || b.status === "overdue") && (
            <div className="text-right">
              <p className="text-[12px] text-fg-3">{t("Due", "还款日")}</p>
              <p className="text-[17px] font-semibold text-fg">{fmtDate(b.due_date, lang)}</p>
              {days != null && <p className={cn("text-[12.5px] font-medium", tone)}>{days >= 0 ? t(`${days} days left`, `还剩 ${days} 天`) : t(`${-days} days late`, `已过 ${-days} 天`)}</p>}
            </div>
          )}
        </div>
        <dl className="mt-5 grid grid-cols-2 gap-x-6 gap-y-3 border-t border-[var(--glass-edge)] pt-4 text-[13px] sm:grid-cols-3">
          <Fact label={t("Statement balance", "账单金额")} value={b.owed_minor ? <Money minor={b.owed_minor} /> : (b.statement_balance_minor ?? 0) > 0 ? <span className="text-positive">{t("In credit", "溢缴")} <Money minor={b.statement_balance_minor} /></span> : <Money minor={0} />} />
          <Fact label={t("Minimum payment", "最低还款")} value={b.minimum_payment_minor != null ? <Money minor={b.minimum_payment_minor} /> : "—"} />
          <Fact label={t("Paid since", "账单后已还")} value={<Money minor={b.paid_since_minor} />} />
          {b.period_start && b.period_end && <Fact label={t("Covers", "账单周期")} value={`${fmtDate(b.period_start, lang, false)} – ${fmtDate(b.period_end, lang, false)}`} />}
          {b.due_date && <Fact label={t("Due date", "还款日")} value={fmtDate(b.due_date, lang)} />}
        </dl>
        {b.breakdown && <BillMath b={b} />}
      </CardBody>
    </Card>
  );
}

/** The amount owed is not what you spent: it carries last bill's balance and nets off your payment. */
function BillMath({ b }: { b: NonNullable<AccountRow["bill"]> }) {
  const t = useT();
  const x = b.breakdown!;
  const owed = x.previous_minor + x.charges_minor - x.credits_minor;
  const term = (label: string, minor: number, sign?: string) => (
    <span className="inline-flex flex-col">
      <span className="text-[11.5px] text-fg-3">{label}</span>
      <span className="num font-medium text-fg">{sign}<Money minor={minor} /></span>
    </span>
  );
  return (
    <div className="mt-4 rounded-[14px] bg-[rgb(118_118_128/0.07)] px-4 py-3">
      <p className="text-[12px] font-medium text-fg-2">{t("How this bill adds up", "这张账单怎么算出来的")}</p>
      <div className="mt-2 flex flex-wrap items-end gap-x-3 gap-y-2 text-[13px]">
        {term(t("Previous balance", "上期结欠"), x.previous_minor)}
        <span className="pb-0.5 text-fg-3">+</span>
        {term(t("New charges", "本期新消费"), x.charges_minor)}
        <span className="pb-0.5 text-fg-3">−</span>
        {term(t("Payments, refunds, rebates", "还款、退款和回扣"), x.credits_minor)}
        <span className="pb-0.5 text-fg-3">=</span>
        {term(owed >= 0 ? t("Owed", "本期应还") : t("In credit", "溢缴"), Math.abs(owed))}
      </div>
      {b.period_start && b.period_end && (
        <p className="mt-2 text-[12px] text-fg-3">{t(
          `So the amount owed is not your spending. Charges are those from ${fmtDate(b.period_start, "en", false)} to ${fmtDate(b.period_end, "en", false)}; monthly spending on the overview counts calendar months.`,
          `所以应还金额不等于花费。本期新消费是 ${fmtDate(b.period_start, "zh", false)}–${fmtDate(b.period_end, "zh", false)} 的消费；总览里的每月花费按自然月统计。`)}</p>
      )}
    </div>
  );
}

function Fact({ label, value }: { label: string; value: ReactNode }) {
  return <div className="min-w-0"><dt className="text-[12px] text-fg-3">{label}</dt><dd className="mt-0.5 truncate font-medium text-fg sensitive">{value}</dd></div>;
}

/* ------------------------------------------------------------------ the limit */
function CreditPanel({ card }: { card: AccountRow }) {
  const t = useT();
  const limit = card.credit_limit_minor;
  const owed = card.owed_minor;
  const used = limit ? Math.min(100, (owed / limit) * 100) : null;
  const tone = used == null ? "" : used > 70 ? "bg-[var(--negative)]" : used > 30 ? "bg-[var(--warning)]" : "bg-[var(--positive)]";
  return (
    <Card className="rounded-[22px]">
      <CardHeader icon={<CreditCard className="size-4 text-fg-3" />} title={t("Credit used", "额度使用")}
        subtitle={card.bill?.shared_limit ? t("The limit is shared with your other cards from this bank.", "额度与这家银行的其他卡共用。") : undefined} />
      <CardBody>
        {limit ? <>
          <div className="flex items-end justify-between gap-4">
            <div>
              <p className="text-[12px] text-fg-3">{t("Available", "可用额度")}</p>
              <p className="figure-lg mt-1 text-fg sensitive">{fmtMoney(Math.max(limit - owed, 0))}</p>
            </div>
            <p className="pb-1 text-right text-[13px] text-fg-2"><span className="num">{fmtPct(used!, 0)}</span> {t("used", "已用")}</p>
          </div>
          <div className="mt-4 h-2.5 overflow-hidden rounded-full bg-[rgb(118_118_128/0.14)]" role="img" aria-label={t(`${fmtPct(used!, 0)} of limit used`, `已用额度 ${fmtPct(used!, 0)}`)}>
            <div className={cn("h-full rounded-full", tone)} style={{ width: `${Math.max(used!, owed ? 1.5 : 0)}%` }} />
          </div>
          <dl className="mt-5 grid grid-cols-2 gap-x-6 gap-y-3 border-t border-[var(--glass-edge)] pt-4 text-[13px] sm:grid-cols-3">
            <Fact label={t("Credit limit", "信用额度")} value={<Money minor={limit} />} />
            <Fact label={t("Owed now", "目前欠款")} value={<Money minor={owed} />} />
            {card.spend_minor < 0
              ? <Fact label={t("Net refund this period", "本期净退款")} value={<span className="text-positive"><Money minor={-card.spend_minor} /></span>} />
              : <Fact label={t("Spent this period", "本期花费")} value={<Money minor={card.spend_minor} />} />}
          </dl>
        </> : (
          <p className="text-[13px] text-fg-3">{t("The statement didn't show a credit limit. You can add one under Accounts → Edit.", "账单里没有信用额度。可以在“账户 → 编辑”里填写。")}</p>
        )}
      </CardBody>
    </Card>
  );
}

/* ------------------------------------------------------------------ months */
function CardMonths({ card, w }: { card: AccountRow; w: WealthOverview }) {
  const t = useT();
  const th = useChartTheme();
  const { lang, filters } = useApp();
  const row = w.spending.by_account.find((r) => r.account_id === card.account_id);
  const series = row?.spend_series || card.spend_series || [];
  const months = w.spending.months;
  const first = series.findIndex((v) => v > 0);
  const from = first < 0 ? Math.max(0, months.length - 6) : Math.min(first, Math.max(0, months.length - 6));
  const ms = months.slice(from), vs = series.slice(from);
  const inRange = (ym: string) => ym >= filters.start.slice(0, 7) && ym <= filters.end.slice(0, 7);
  const avg = vs.filter((v) => v > 0);
  const mean = avg.length ? avg.reduce((a, v) => a + v, 0) / avg.length : 0;
  const opt = {
    ...baseOption(th),
    grid: { left: 4, right: 8, top: 16, bottom: 4, containLabel: true },
    tooltip: { ...(baseOption(th) as any).tooltip, trigger: "axis", axisPointer: { type: "shadow" },
      formatter: (ps: any[]) => { const v = vs[ps[0].dataIndex];
        return `${fmtMonth(ms[ps[0].dataIndex], lang)}<br/><b>${v < 0 ? t("Net refund ", "净退款 ") + fmtMoney(-v) : fmtMoney(v)}</b>`; } },
    xAxis: { type: "category", data: ms.map((m) => fmtMonth(m, lang, true)), ...axisStyle(th), splitLine: { show: false } },
    yAxis: { type: "value", ...axisStyle(th), axisLabel: { ...axisStyle(th).axisLabel, formatter: (v: number) => fmtAxisMoney(v) } },
    series: [{ type: "bar", barMaxWidth: 28, data: ms.map((m, i) => ({ value: toMajor(Math.max(0, vs[i])), itemStyle: { color: inRange(m) ? th.primary : th.primary + (th.dark ? "55" : "40"), borderRadius: [5, 5, 0, 0] } })),
      markLine: mean ? { silent: true, symbol: "none", label: { formatter: t("avg", "平均"), color: th.text3, fontSize: 11 }, lineStyle: { color: th.text3, type: [4, 4] }, data: [{ yAxis: toMajor(mean) }] } : undefined }],
  };
  return (
    <Card className="min-w-0">
      <CardHeader title={t("Spending on this card", "这张卡每月花了多少")}
        subtitle={<span>{card.spend_minor < 0
          ? <>{t("This period: net refund ", "本期净退款 ")}<Money minor={-card.spend_minor} className="font-semibold text-positive" /></>
          : <>{t("This period ", "本期 ")}<Money minor={card.spend_minor} className="font-semibold text-fg" /></>}
          {card.spend_count ? t(` · ${card.spend_count} purchases`, ` · ${card.spend_count} 笔`) : ""}
          {mean ? <span className="text-fg-3">{t(" · monthly average ", " · 月均 ")}<Money minor={Math.round(mean)} /></span> : null}</span>} />
      <CardBody>
        {first < 0 ? <EmptyState compact title={t("No spending on this card yet", "这张卡还没有消费记录")} />
          : <EChart option={opt as any} height={240} ariaLabel={t("Monthly spending on this card", "这张卡的每月花费")} />}
      </CardBody>
    </Card>
  );
}

/* ------------------------------------------------------------------ transactions */
function CardTransactions({ card, onTxn }: { card: AccountRow; onTxn: (id: number) => void }) {
  const t = useT();
  const { lang, filters } = useApp();
  const q = useQuery({
    queryKey: ["transactions", "card", card.account_id, filters.start, filters.end],
    queryFn: () => api.get("/api/transactions", { account_ids: String(card.account_id), start: filters.start, end: filters.end, page_size: 30 }),
  });
  const rows: any[] = q.data?.items || q.data?.rows || [];
  const byDay = useMemo(() => {
    const m = new Map<string, any[]>();
    for (const r of rows) m.set(r.date, [...(m.get(r.date) || []), r]);
    return [...m.entries()];
  }, [rows]);
  return (
    <Card className="min-w-0">
      <CardHeader icon={<ListOrdered className="size-4 text-fg-3" />} title={t("Transactions on this card", "这张卡的交易")}
        subtitle={q.data ? t(`${q.data.total} in this period`, `这段时间共 ${q.data.total} 笔`) : undefined}
        actions={<Button asChild variant="link" size="sm"><Link to={`/transactions?account_ids=${card.account_id}&start=${filters.start}&end=${filters.end}`}>{t("View all", "查看全部")}</Link></Button>} />
      <CardBody>
        {q.isLoading ? <LoadingBlock h={200} /> : !rows.length ? <EmptyState compact title={t("No transactions in this period", "这段时间没有交易")} /> : (
          <div className="gap-x-8 md:columns-2">
            {byDay.map(([day, items]) => (
              <section key={day} className="break-inside-avoid py-1.5">
                <h3 className="px-1 pb-1 text-[12px] font-medium text-fg-3">{fmtDate(day, lang)}</h3>
                <ul>
                  {items.map((r) => (
                    <li key={r.id}>
                      <button onClick={() => onTxn(r.id)} className="flex w-full items-center gap-3 rounded-[10px] px-1 py-1.5 text-left text-[13px] hover:bg-[rgb(118_118_128/0.08)]">
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-fg">{r.merchant || r.description}</span>
                          <span className="block truncate"><CategoryBadge name={r.category} nameZh={r.category_zh} color={r.category_color} /></span>
                        </span>
                        <Money minor={r.amount_minor} currency={r.currency} tone="auto" className="font-medium" />
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
        )}
      </CardBody>
    </Card>
  );
}

