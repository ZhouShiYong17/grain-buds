import { useState } from "react";
import { useT, useFilterParams } from "@/lib/store";
import { fmtPct, fmtDate } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/core";
import { Combobox, Segmented } from "@/components/ui/controls";
import { Dialog } from "@/components/ui/overlays";
import { CoverageNote, Money } from "@/components/common";
import { useCategoryOptions, useTags } from "@/lib/queries";
import { Screen, Stats, Panel, Trend, Grid, Entries, Bars, LedgerLink, Result, useRead } from "./AnalysisKit";
import { SpendByAccountList, useWealthOverview } from "@/components/wealth";
import { LoadingBlock } from "@/components/common";

export default function Spending() {
  const [excluded, exclude] = useState<string[]>([]),
    [tags, omit] = useState<string[]>([]),
    cats = useCategoryOptions(),
    labels = useTags();
  const t = useT(),
    params = useFilterParams({ exclude_categories: excluded, exclude_tags: tags });
  const [view, set] = useState("accounts"),
    [detail, select] = useState<any>(),
    [compare, dates] = useState({});
  const q = useRead("analytics/spending", params),
    attribution = useRead("analytics/attribution", { ...params, ...compare });
  const cat = useRead("analytics/category/" + detail?.category_id, params, !!detail);
  return (
    <Screen
      title={t("Spending analytics", "支出分析")}
      subtitle={t("Recognised spending after refunds and applicable reimbursements", "扣除退款与适用报销后的支出")}
    >
      <Result query={q}>
        {(d) => (
          <>
            <CoverageNote cov={d.coverage} />
            <Stats
              items={[
                [t("Net spending", "净支出"), d.totals.expense_minor, d.totals.expense_txn_count + " transactions"],
                [t("Gross spending", "总支出"), d.totals.gross_expense_minor],
                [t("Offsets", "抵扣"), d.totals.offsets_minor],
                [t("Daily average", "日均"), d.totals.avg_daily_expense_minor],
              ]}
            />
            <div className="-mx-1 overflow-x-auto px-1 pb-1">
              <Segmented value={view} onChange={set}
                options={["accounts", "category", "merchants", "change", "behaviour", "normalised", "largest"].map((v, i) => ({
                  value: v,
                  label: t(
                    ["Cards & accounts", "Categories", "Merchants", "What changed", "Patterns", "Adjustments", "Largest"][i],
                    ["按卡和账户", "类别", "商家", "变化", "习惯", "调整", "最大交易"][i],
                  ),
                }))} />
            </div>
            {view === "accounts" && <ByAccount />}
            {view === "category" &&
              ["categories", "subcategories"].map((k, i) => (
                <Panel
                  key={k}
                  title={i ? t("Subcategories", "子类别") : t("Categories", "类别")}
                  subtitle={"Compared with " + d.previous_period.join(" – ")}
                >
                  <Grid
                    labels={["Category", "Net", "Share", "Count", "Previous", "Change", "%"]}
                    rows={d[k].map((r: any) => [
                      r.category_id ? (
                        <Button variant="link" onClick={() => select(r)}>
                          {t(r.name, r.name_zh || r.name)}
                        </Button>
                      ) : (
                        r.name
                      ),
                      <Money minor={r.amount_minor} />,
                      fmtPct(r.share_pct),
                      r.count,
                      <Money minor={r.previous_minor} />,
                      <Money minor={r.change_minor} />,
                      fmtPct(r.change_pct),
                    ])}
                  />
                </Panel>
              ))}
            {view === "merchants" && <Merchants data={d} />}
            {view === "largest" && (
              <Panel title="Largest expenses">
                <Entries rows={d.largest} />
              </Panel>
            )}
            {view === "normalised" && (
              <Panel title="Adjusted comparisons" subtitle="These views leave your ledger unchanged.">
                <div className="grid gap-2 sm:grid-cols-2">
                  <Combobox
                    multiple
                    value={excluded}
                    onChange={exclude}
                    options={cats}
                    placeholder="Exclude categories"
                  />
                  <Combobox
                    multiple
                    value={tags}
                    onChange={omit}
                    options={(labels.data || []).map((x) => ({ value: String(x.id), label: x.name }))}
                    placeholder="Exclude tags"
                  />
                </div>
                <Grid
                  labels={["View", "Spending", "Excluded amount", "Excluded items"]}
                  rows={d.normalised.map((r: any) => [
                    r.label,
                    <Money minor={r.expense_minor} />,
                    <Money minor={r.excluded_minor} />,
                    r.excludes.join(", "),
                  ])}
                />
              </Panel>
            )}
            {view === "change" && (
              <Panel title="Spending change">
                <form
                  className="flex flex-wrap items-end gap-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const f = new FormData(e.currentTarget);
                    if (String(f.get("compare_start")) > String(f.get("compare_end")))
                      return alert("Check the date order");
                    dates(Object.fromEntries(f));
                  }}
                >
                  <Field label="Compare from">
                    <Input aria-label="Compare from" type="date" required name="compare_start" />
                  </Field>
                  <Field label="Through">
                    <Input aria-label="Through" type="date" required name="compare_end" />
                  </Field>
                  <Button>Compare</Button>
                  <Button type="reset" onClick={() => dates({})}>
                    Automatic
                  </Button>
                </form>
                <Result query={attribution}>
                  {(a) => (
                    <>
                      <CoverageNote cov={a.coverage.previous} />
                      <Stats
                        items={[
                          ["Previous", a.previous_total_minor, a.previous_period.join(" – ")],
                          ["Current", a.current_total_minor, a.current_period.join(" – ")],
                          ["Change", a.change_minor, fmtPct(a.change_pct)],
                          ["Offset timing effect", a.refund_timing.effect_minor],
                        ]}
                      />
                      <Bars
                        rows={a.waterfall.steps.map((x: any) => ({
                          ...x,
                          label: x.category_id ? (
                            <LedgerLink params={{ category_ids: x.category_id }}>{x.label}</LedgerLink>
                          ) : (
                            x.label
                          ),
                        }))}
                      />
                      <Grid
                        labels={["Category", "Driver", "Frequency effect", "Basket effect", "New merchants", "Change"]}
                        rows={a.categories.map((r: any) => [
                          r.name,
                          r.driver,
                          <Money minor={r.frequency_effect_minor} />,
                          <Money minor={r.average_amount_effect_minor} />,
                          r.new_merchants,
                          <Money minor={r.change_minor} />,
                        ])}
                      />
                    </>
                  )}
                </Result>
              </Panel>
            )}
            {view === "behaviour" && <Patterns b={d.behaviour} />}
            <Trend rows={d.monthly} />
          </>
        )}
      </Result>
      <Dialog open={!!detail} onOpenChange={(v) => !v && select(null)} title={detail?.name}>
        <Result query={cat}>
          {(c) => (
            <div className="space-y-4">
              <Stats
                items={[
                  ["Average", c.avg_minor],
                  ["Median", c.median_minor],
                  ["Per week", c.frequency_per_week],
                ]}
              />
              <LedgerLink params={{ category_ids: detail.category_id }}>View transactions →</LedgerLink>
              <Bars rows={c.trend.map((r: any) => ({ label: r.month, value_minor: r.amount_minor }))} />
              <Entries rows={[c.largest, c.smallest].filter(Boolean)} />
              <Bars rows={c.top_merchants.map((r: any) => ({ label: r.name, value_minor: r.amount_minor }))} />
            </div>
          )}
        </Result>
      </Dialog>
    </Screen>
  );
}

function Merchants({ data }: { data: any }) {
  const [order, set] = useState("amount"),
    [mid, pick] = useState(0);
  const params = useFilterParams({ merchants: mid });
  const q = useRead("analytics/spending", params, !!mid);
  return (
    <Panel
      title="Merchant activity"
      actions={
        <Segmented
          value={order}
          onChange={set}
          options={[
            { label: "Amount", value: "amount" },
            { label: "Count", value: "count" },
          ]}
        />
      }
    >
      <Grid
        labels={["Merchant", "Total", "Count", "Average", "First", "Last"]}
        rows={(order === "amount" ? data.merchants : data.merchants_by_count).map((r: any) => [
          r.merchant_id ? (
            <Button variant="link" onClick={() => pick(r.merchant_id)}>
              {r.name}
            </Button>
          ) : (
            r.name
          ),
          <Money minor={r.amount_minor} />,
          r.count,
          <Money minor={r.avg_minor} />,
          fmtDate(r.first_date),
          fmtDate(r.last_date),
        ])}
      />
      <Dialog open={!!mid} title={q.data?.merchants[0]?.name || "Merchant"} onOpenChange={(v) => !v && pick(0)}>
        <Result query={q}>
          {(d) => (
            <div className="space-y-4">
              <LedgerLink params={{ merchant_id: mid }}>View transactions →</LedgerLink>
              <Bars rows={d.categories.map((r: any) => ({ label: r.name, value_minor: r.amount_minor }))} />
              <Trend rows={d.monthly} />
            </div>
          )}
        </Result>
      </Dialog>
    </Panel>
  );
}

function Patterns({ b }: { b: any }) {
  return (
    <>
      <Stats
        items={[
          ["Weekday average", b.weekday_daily_avg_minor],
          ["Weekend average", b.weekend_daily_avg_minor],
          ["Average basket", b.avg_basket_minor],
          ["Days without recorded spending", String(b.no_spend_days)],
        ]}
      />
      <div className="grid gap-4 lg:grid-cols-2">
        <Panel title="Weekly rhythm">
          <Bars
            rows={b.by_day_of_week.map((r: any) => ({
              label: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"][r.dow] + " · " + r.count,
              value_minor: r.amount_minor,
            }))}
          />
          <p className="text-xs text-fg-3">{b.time_of_day.reason}</p>
          <details>
            <summary>Day of month</summary>
            <Bars rows={b.by_day_of_month.map((r: any) => ({ label: r.day, value_minor: r.amount_minor }))} />
          </details>
          <Grid
            labels={["High-spend day", "Total"]}
            rows={b.high_spend_days.map((r: any) => [
              <LedgerLink params={{ start: r.date, end: r.date }}>{fmtDate(r.date)}</LedgerLink>,
              <Money minor={r.amount_minor} />,
            ])}
          />
        </Panel>
        <Panel title="Spending mix" subtitle="Each dimension groups the same spending.">
          <Bars
            rows={[
              "essential",
              "discretionary",
              "unclassified_essential",
              "fixed",
              "variable",
              "recurring",
              "non_recurring",
              "domestic",
              "overseas",
              "cash",
              "card",
              "bank_and_other",
            ].map((k) => ({ label: k.replaceAll("_", " "), value_minor: b[k + "_minor"] }))}
          />
          <Grid
            labels={["Purchases", "Count", "Total"]}
            rows={[
              ["Small", b.small_frequent.count, <Money minor={b.small_frequent.amount_minor} />],
              ["Large", b.large_one_off.count, <Money minor={b.large_one_off.amount_minor} />],
            ]}
          />
          {b.large_one_off.note}
        </Panel>
      </div>
    </>
  );
}

function ByAccount() {
  const t = useT();
  const w = useWealthOverview(useFilterParams());
  return (
    <Panel title={t("Spending by card and account", "各卡和账户的消费")}
      subtitle={t("Each bar is that card or account's share of the biggest spender. The small columns show the last six months.", "条形长度相对于消费最多的卡或账户；右侧小柱为近六个月走势。")}>
      {w.data ? <SpendByAccountList data={w.data} /> : <LoadingBlock h={200} />}
    </Panel>
  );
}
