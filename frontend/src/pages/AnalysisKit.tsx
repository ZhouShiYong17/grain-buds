import { isValidElement, useState, type ReactNode } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Link } from "react-router";
import { toast } from "sonner";
import { EChart, axisStyle, baseOption, useChartTheme } from "@/components/chart";
import { ErrorState, KpiCard, LoadingBlock, Money, PageHeader } from "@/components/common";
import { MobileFilters } from "@/app/Shell";
import { TransactionDrawer } from "@/components/txn/TransactionDrawer";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/core";
import { api, qs } from "@/lib/api";
import { fmtDate, fmtPct, fmtMonth, toMajor } from "@/lib/format";
import { useApp, useFilterParams, useT } from "@/lib/store";
import { useInvalidateAll } from "@/lib/queries";

export function useRead(path: string, params: any = {}, enabled = true) {
  return useQuery({ queryKey: [path, params], queryFn: () => api.get("/api/" + path, params), enabled });
}
export function useWrite(onSuccess?: (data: any) => void) {
  const invalidate = useInvalidateAll();
  return useMutation({
    mutationFn: ({ url, body, method = "post" }: { url: string; body?: any; method?: "post" | "patch" | "del" }) =>
      api[method]("/api/" + url, body),
    onSuccess(data) {
      invalidate();
      onSuccess?.(data);
    },
    onError: (e) => toast.error(e.message),
  });
}
export function Screen({
  title,
  subtitle,
  actions,
  children,
  period = true,
}: {
  title: string;
  subtitle?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  period?: boolean;
}) {
  return (
    <div className="min-w-0 space-y-4 pb-8">
      <PageHeader title={title} subtitle={subtitle} actions={actions} />
      {period && <MobileFilters />}
      {children}
    </div>
  );
}
export function Result({ query, children }: { query: any; children: (data: any) => ReactNode }) {
  return query.error ? (
    <ErrorState error={query.error} onRetry={() => query.refetch()} />
  ) : query.data ? (
    children(query.data)
  ) : (
    <LoadingBlock />
  );
}
export function Panel({
  title,
  actions,
  children,
  subtitle,
}: {
  title: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  subtitle?: ReactNode;
}) {
  return (
    <Card className="min-w-0">
      <CardHeader title={title} actions={actions} subtitle={subtitle} />
      <CardBody className="space-y-3">{children}</CardBody>
    </Card>
  );
}
export function Stats({ items }: { items: [string, any, ReactNode?][] }) {
  return (
    <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,190px),1fr))]">
      {items.map(([label, v, sub]) => (
        <KpiCard
          key={label}
          label={label}
          tone="default"
          value={typeof v === "number" || v == null ? <Money minor={v} /> : v}
          sub={sub}
        />
      ))}
    </div>
  );
}
const NUMERIC = /^[\s(]*[−+\-]?\s*(?:[A-Z]{0,3}\$|S\$|€|£|¥|RM)?\s*[\d.,]+\s*(?:%|[kKMB]|x)?\)?$/;
function isNumericCell(x: ReactNode): boolean {
  if (typeof x === "number") return true;
  if (typeof x === "string") return NUMERIC.test(x.trim());
  if (isValidElement(x)) return x.type === Money || (x.props as any)?.["data-num"] === true;
  return false;
}
/** Simple table: text columns align left, numeric/money columns align right (detected, or forced with `align`). */
export function Grid({ labels, rows, align }: { labels: string[]; rows: ReactNode[][]; align?: ("l" | "r")[] }) {
  const t = useT();
  const al = labels.map((_, j) => {
    if (align?.[j]) return align[j];
    if (j === 0) return "l";
    const cells = rows.map((r) => r[j]).filter((x) => x !== null && x !== undefined && x !== "" && x !== "—");
    return cells.length > 0 && cells.every(isNumericCell) ? "r" : "l";
  });
  return rows.length ? (
    <div className="overflow-x-auto">
      <table className="w-full whitespace-nowrap text-[13px] tabular-nums">
        <thead>
          <tr>
            {labels.map((l) => (
              <th key={l} className={"bg-surface-2 px-3 py-2 text-xs font-medium text-fg-2 " + (al[labels.indexOf(l)] === "r" ? "text-right" : "text-left")}>
                {l}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr className="border-b border-border last:border-none hover:bg-surface-2" key={i}>
              {r.map((x, j) => (
                <td key={j} className={"px-3 py-2.5 " + (al[j] === "r" ? "text-right" : "text-left")}>
                  {x ?? "—"}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  ) : (
    <p className="text-sm text-fg-3 py-4">{t("No matching records.", "暂无匹配记录。")}</p>
  );
}
export function LedgerLink({ params, children }: { params: any; children: ReactNode }) {
  const f = useFilterParams();
  return (
    <Link
      className="text-primary hover:underline font-medium"
      to={"/transactions" + qs({ start: f.start, end: f.end, account_ids: f.accounts, ...params })}
    >
      {children}
    </Link>
  );
}
export function Entries({ rows }: { rows: any[] }) {
  const [id, set] = useState<number | null>(null);
  return (
    <>
      <Grid
        labels={["Transaction", "Date", "Account", "Amount"]}
        rows={rows.map((r) => [
          <Button variant="link" onClick={() => set(r.id)}>
            {r.merchant || r.description}
          </Button>,
          fmtDate(r.date),
          r.account,
          <Money minor={r.amount_minor} currency={r.currency} />,
        ])}
      />
      <TransactionDrawer id={id} onClose={() => set(null)} />
    </>
  );
}
export function Bars({ rows }: { rows: any[] }) {
  const max = Math.max(1, ...rows.map((r) => Math.abs(r.value_minor)));
  return (
    <div className="space-y-2 text-[13px]">
      {rows.map((r, i) => (
        <div key={i} className="grid grid-cols-[minmax(0,1fr)_1fr_auto] gap-3 items-center">
          <span className="break-words">{r.label}</span>
          <span className="h-2 rounded bg-surface-3 overflow-hidden">
            <span
              className={"block h-full " + (r.value_minor < 0 ? "bg-danger" : "bg-primary")}
              style={{ width: (100 * Math.abs(r.value_minor)) / max + "%" }}
            />
          </span>
          <Money minor={r.value_minor} />
        </div>
      ))}
    </div>
  );
}
export function Trend({ rows, cash = false }: { rows: any[]; cash?: boolean }) {
  const th = useChartTheme(),
    { lang } = useApp(),
    t = useT();
  const names = cash
    ? [t("Received", "流入"), t("Paid", "流出"), t("Net", "净额")]
    : [t("Income", "收入"), t("Spending", "支出"), t("Savings", "储蓄")];
  const keys = cash ? ["in_minor", "out_minor", "net_minor"] : ["income_minor", "expense_minor", "savings_minor"];
  const title = t("Monthly trend", "每月趋势");
  return (
    <Panel title={title} subtitle="SGD">
      <div className="sensitive">
        <EChart
          ariaLabel={title}
          option={{
            ...baseOption(th),
            color: [th.income, th.expense, th.warning],
            legend: { textStyle: { color: th.text2 } },
            grid: { top: 42, left: 4, right: 8, bottom: 8, containLabel: true },
            tooltip: { trigger: "axis", confine: true, renderMode: "richText" },
            xAxis: { ...axisStyle(th), type: "category", data: rows.map((r) => fmtMonth(r.month, lang, true)) },
            yAxis: { ...axisStyle(th), type: "value" },
            series: keys.map((k, i) => ({
              name: names[i],
              type: i === 2 ? "line" : "bar",
              barMaxWidth: 36,
              data: rows.map((r) => (r.has_data === false ? null : toMajor(r[k]))),
            })),
          }}
        />
      </div>
      <details>
        <summary className="cursor-pointer text-xs text-fg-2">{t("View monthly figures", "查看每月数据")}</summary>
        <Grid
          labels={["Month", ...names, ...(cash ? [] : ["Savings rate"])]}
          rows={rows.map((r) => [
            fmtMonth(r.month, lang),
            ...keys.map((k) => <Money minor={r.has_data === false ? null : r[k]} />),
            ...(cash ? [] : [fmtPct(r.savings_rate, 2)]),
          ])}
        />
      </details>
    </Panel>
  );
}
export function Schedule({ items }: { items: any[] }) {
  return (
    <Grid
      labels={["Expected", "Payment", "Status", "Amount"]}
      rows={items.map((r) => [
        fmtDate(r.date),
        r.name,
        r.confirmed ? "Confirmed" : "Inferred",
        <Money minor={r.amount_minor} />,
      ])}
    />
  );
}

export function LabeledCheck({
  checked,
  onChange,
  label,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
}) {
  return (
    <label className="flex w-fit items-center gap-2 cursor-pointer text-sm text-fg-2">
      <input
        type="checkbox"
        className="size-4 accent-primary"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
      />
      {label}
    </label>
  );
}
