/* Wealth building blocks shared by Overview, Accounts, Spending and Investments:
   institution identity, account glyphs, the "set balance" and unit trust dialogs, and spending per account. */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Banknote, BriefcaseBusiness, CreditCard, Landmark, PiggyBank, Smartphone, Wallet, type LucideIcon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import { toast } from "sonner";
import { Money } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Segmented, Select } from "@/components/ui/controls";
import { Field, Input } from "@/components/ui/core";
import { Dialog, Tip } from "@/components/ui/overlays";
import { api } from "@/lib/api";
import { fmtDate, fmtMoney, fmtMonth, isoDate } from "@/lib/format";
import { useAccounts } from "@/lib/queries";
import { useApp, useT } from "@/lib/store";
import { cn } from "@/lib/utils";

/* ------------------------------------------------------------------ types (GET /api/wealth/overview) */
export interface TopCategory { id: number; name: string; name_zh: string | null; color: string | null; amount_minor: number }
export interface HoldingRow {
  holding_id: number; name: string; asset_class: string; currency: string; units: string; price: string | null; price_date: string | null;
  stale_price: boolean; market_value_minor: number | null; cost_minor: number | null; gain_minor: number | null; gain_pct: string | null;
  account_id: number | null; platform: string | null;
}
export interface CardBill {
  statement_id: number; statement_date: string | null; period_start: string | null; period_end: string | null;
  statement_balance_minor: number | null; owed_minor: number; paid_since_minor: number; remaining_minor: number;
  minimum_payment_minor: number | null; due_date: string | null; days_to_due: number | null; shared_limit: boolean;
  status: "nothing_due" | "paid" | "due" | "overdue" | "unverified";
  /** previous balance + new charges - payments and credits = the amount owed (only when it adds up). */
  breakdown: { previous_minor: number; charges_minor: number; credits_minor: number } | null;
}
export interface Coverage { statements: number; first_date: string | null; last_date: string | null; last_txn_date: string | null }
export interface AccountRow {
  account_id: number; name: string; type: string; group: string; liability: boolean; currency: string; last4: string | null; color: string | null;
  institution: string | null; institution_code: string | null; balance_minor: number | null; base_minor: number | null; known_date: string | null;
  estimated: boolean; stale: boolean; basis: string | null; include_in_net_worth: boolean; credit_limit_minor: number | null; owed_minor: number;
  available_credit_minor: number | null; spend_minor: number; spend_prev_minor: number; spend_count: number; spend_series: number[];
  top_category: TopCategory | null; holdings?: HoldingRow[]; bill: CardBill | null; coverage: Coverage;
}
export interface WealthGroup {
  key: string; kind: "institution" | "investments" | "cpf" | "other"; name: string; code: string | null; color: string | null;
  accounts: AccountRow[]; holdings: HoldingRow[]; total_minor: number; assets_minor: number; liabilities_minor: number; unknown: number;
  spend_minor: number; spend_prev_minor: number; cost_minor?: number; gain_minor?: number | null;
}
export interface SpendRow {
  account_id: number; name: string; type: string; liability: boolean; last4: string | null; institution: string | null; institution_code: string | null;
  color: string | null; spend_minor: number; spend_prev_minor: number; spend_count: number; spend_series: number[]; top_category: TopCategory | null;
  credit_limit_minor: number | null; owed_minor: number; bill: CardBill | null; coverage: Coverage;
}
export interface WealthOverview {
  as_of: string; base_currency: string;
  period: { start: string; end: string; prev_start: string; prev_end: string };
  totals: {
    net_worth_minor: number; assets_minor: number; liabilities_minor: number; cash_minor: number; investments_minor: number; cpf_minor: number;
    cards_owed_minor: number; loans_minor: number; complete: boolean; unknown: string[]; change_vs_last_month_minor: number | null;
  };
  groups: WealthGroup[];
  spending: {
    total_minor: number; prev_total_minor: number; months: string[]; by_account: SpendRow[];
    daily: [string, number][]; daily_prev: [string, number][];
  };
  history: { date: string; net_worth_minor: number; complete: boolean; unknown: number }[];
  outdated_statements: { statement_id: number; file_name: string; account_id: number | null; account_name: string | null }[];
  suggested_period: { start: string; end: string; covered_through: string; limited_by: string; latest_statement_end: string } | null;
}

export function useWealthOverview(params: Record<string, unknown>, live = false) {
  return useQuery({ queryKey: ["wealth-overview", params], queryFn: () => api.get<WealthOverview>("/api/wealth/overview", params as any),
    refetchInterval: live ? 3000 : false });
}

/** Everything a balance or holding change can move. */
export function useInvalidateWealth() {
  const qc = useQueryClient();
  return () => {
    for (const k of ["wealth-overview", "dashboard", "accounts", "networth", "investments"]) qc.invalidateQueries({ queryKey: [k] });
  };
}

/* ------------------------------------------------------------------ identity */
const INST_VAR: Record<string, string> = {
  dbs: "var(--inst-dbs)", posb: "var(--inst-1)", ocbc: "var(--inst-ocbc)", uob: "var(--inst-2)", citi: "var(--inst-3)",
  cpf: "var(--inst-cpf)",
};
const FALLBACK = ["var(--inst-1)", "var(--inst-2)", "var(--inst-3)"];

/** Colour follows the institution, never its rank. */
export function instColor(code: string | null | undefined, kind?: string): string {
  if (kind === "investments") return "var(--inst-invest)";
  if (kind === "cpf") return "var(--inst-cpf)";
  if (!code) return "var(--inst-other)";
  if (INST_VAR[code]) return INST_VAR[code];
  let h = 0;
  for (const ch of code) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return FALLBACK[h % FALLBACK.length];
}

export function useGroupName() {
  const t = useT();
  return (g: Pick<WealthGroup, "kind" | "name">) =>
    g.kind === "investments" ? t("Investments", "投资") : g.kind === "cpf" ? t("CPF", "公积金") : g.kind === "other" ? t("Other accounts", "其他账户") : g.name.replace(/ Bank$/, "");
}

/** "DBS Bank Savings ••1234" shown inside the DBS panel reads better as "Savings ••1234". */
export function shortName(name: string, institution?: string | null) {
  if (!institution) return name;
  const stems = [institution, institution.replace(/ Bank$/, "")];
  for (const s of stems) if (name.toLowerCase().startsWith(s.toLowerCase() + " ")) return name.slice(s.length + 1);
  return name;
}

const GLYPH: Record<string, LucideIcon> = {
  savings: Landmark, current: Landmark, fixed_deposit: PiggyBank, credit_card: CreditCard, cash_wallet: Banknote,
  digital_wallet: Smartphone, brokerage: BriefcaseBusiness, investment: BriefcaseBusiness,
};

export function AccountGlyph({ type, color, className }: { type: string; color: string; className?: string }) {
  const Icon = GLYPH[type] || Wallet;
  return (
    <span className={cn("relative grid size-9 shrink-0 place-items-center overflow-hidden rounded-[11px] text-white", className)}
      style={{ background: color }} aria-hidden>
      <span className="absolute inset-0 bg-gradient-to-b from-white/25 to-transparent" />
      <Icon className="relative size-[17px]" strokeWidth={2} />
    </span>
  );
}

/* ------------------------------------------------------------------ set a balance */
export function SetBalanceDialog({ account, onClose }: {
  account: { account_id: number; name: string; liability: boolean; currency: string; balance_minor?: number | null } | null; onClose: () => void;
}) {
  const t = useT();
  const invalidate = useInvalidateWealth();
  const [amount, setAmount] = useState("");
  const [owedOrCredit, setOwedOrCredit] = useState<"owed" | "credit">("owed");
  const [date, setDate] = useState(isoDate(new Date()));
  useEffect(() => {
    if (!account) return;
    const b = account.balance_minor;
    setAmount(b == null ? "" : String(Math.abs(b) / 100));
    setOwedOrCredit(account.liability && b != null && b > 0 ? "credit" : "owed");
    setDate(isoDate(new Date()));
  }, [account]);
  const value = Number(amount.replace(/,/g, ""));
  const valid = amount.trim() !== "" && Number.isFinite(value) && value >= 0;
  const save = useMutation({
    mutationFn: () => {
      const signed = account!.liability ? (owedOrCredit === "owed" ? -value : value) : value;
      return api.post(`/api/accounts/${account!.account_id}/snapshots`, { as_of_date: date, balance: signed.toFixed(2), note: "Set from overview" });
    },
    onSuccess: () => { invalidate(); toast.success(t("Balance saved", "余额已保存")); onClose(); },
    onError: (e: any) => toast.error(e.message),
  });
  return (
    <Dialog open={!!account} onOpenChange={(o) => !o && onClose()} size="sm"
      title={account?.liability ? t("Set card balance", "设置信用卡余额") : t("Set account balance", "设置账户余额")}
      description={account?.name}
      footer={<><Button variant="ghost" onClick={onClose}>{t("Cancel", "取消")}</Button>
        <Button variant="primary" disabled={!valid} loading={save.isPending} onClick={() => save.mutate()}>{t("Save balance", "保存余额")}</Button></>}>
      <div className="space-y-4">
        <p className="text-[13px] leading-relaxed text-fg-3">
          {account?.liability
            ? t("Use the balance on your latest card statement or banking app. Later transactions are added on top automatically.", "填写最新信用卡账单或银行 App 上的余额。之后的交易会自动累加。")
            : t("Use the balance shown in your banking app or on your latest statement. Later transactions are added on top automatically.", "填写银行 App 或最新账单上显示的余额。之后的交易会自动累加。")}
        </p>
        {account?.liability && (
          <Segmented value={owedOrCredit} onChange={setOwedOrCredit} className="w-full [&>*]:flex-1 [&>*]:justify-center"
            options={[{ value: "owed", label: t("I owe", "我欠款") }, { value: "credit", label: t("I'm in credit", "有溢缴款") }]} />
        )}
        <Field label={`${account?.liability ? (owedOrCredit === "owed" ? t("Amount owed", "欠款金额") : t("Credit balance", "溢缴金额")) : t("Balance", "余额")} (${account?.currency || "SGD"})`}>
          <Input inputMode="decimal" autoFocus value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.00" className="num text-[17px] h-11" />
        </Field>
        <Field label={t("Balance date", "余额日期")} hint={t("The day this balance was correct.", "这个余额对应的日期。")}>
          <Input type="date" value={date} max={isoDate(new Date())} onChange={(e) => setDate(e.target.value)} />
        </Field>
      </div>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ unit trusts */
export function AddFundDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useT();
  const invalidate = useInvalidateWealth();
  const accounts = useAccounts().data || [];
  const blank = { name: "", account_id: "", units: "", invested: "", mode: "value" as "value" | "nav", value: "", value_date: isoDate(new Date()), trade_date: "" };
  const [f, setF] = useState(blank);
  useEffect(() => { if (open) setF(blank); }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const set = (k: keyof typeof blank) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));
  const num = (s: string) => Number(s.replace(/,/g, ""));
  const ok = f.name.trim() && num(f.units) > 0 && f.invested.trim() !== "" && num(f.invested) >= 0 && (f.value.trim() === "" || num(f.value) > 0);
  const preview = f.value && num(f.units) > 0 ? (f.mode === "nav" ? num(f.value) * num(f.units) : num(f.value)) : null;
  const gain = preview != null && f.invested ? preview - num(f.invested) : null;
  const platforms = accounts.filter((a) => !a.liability && !a.is_archived);
  const save = useMutation({
    mutationFn: () => api.post("/api/holdings/quick", {
      name: f.name.trim(), asset_class: "unit_trust", account_id: f.account_id ? Number(f.account_id) : null, units: f.units, invested: f.invested,
      ...(f.value ? (f.mode === "nav" ? { nav: f.value } : { market_value: f.value }) : {}), value_date: f.value_date,
      trade_date: f.trade_date || f.value_date,
    }),
    onSuccess: () => { invalidate(); toast.success(t("Fund added", "已添加基金")); onClose(); },
    onError: (e: any) => toast.error(e.message),
  });
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()} title={t("Add a unit trust", "添加 UT 基金")}
      description={t("Copy the figures from your bank app or latest investment statement.", "从银行 App 或最新投资账单抄录数字即可。")}
      footer={<><Button variant="ghost" onClick={onClose}>{t("Cancel", "取消")}</Button>
        <Button variant="primary" disabled={!ok} loading={save.isPending} onClick={() => save.mutate()}>{t("Add fund", "添加基金")}</Button></>}>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label={t("Fund name", "基金名称")} className="sm:col-span-2">
          <Input autoFocus value={f.name} onChange={set("name")} placeholder={t("e.g. Global Equity Fund SGD", "例如：Global Equity Fund SGD")} />
        </Field>
        <Field label={t("Bought through", "购买渠道")} hint={t("Optional. Links the fund to that bank in your overview.", "可选。总览中会显示在该银行名下。")} className="sm:col-span-2">
          <Select ariaLabel={t("Bought through", "购买渠道")} value={f.account_id} onChange={(v) => setF((x) => ({ ...x, account_id: v }))} allowEmpty emptyLabel={t("Another platform / not linked", "其他平台 / 不关联")}
            options={platforms.map((a) => ({ value: String(a.id), label: a.name, hint: a.institution || undefined }))} />
        </Field>
        <Field label={t("Units held", "持有份额")}>
          <Input inputMode="decimal" value={f.units} onChange={set("units")} placeholder="1,234.5678" className="num" />
        </Field>
        <Field label={t("Amount invested (S$)", "投入本金 (S$)")} hint={t("Total paid, including sales charges.", "实际支付总额，含认购费。")}>
          <Input inputMode="decimal" value={f.invested} onChange={set("invested")} placeholder="10,000.00" className="num" />
        </Field>
        <div className="sm:col-span-2">
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <span className="text-[12.5px] font-medium text-fg-2">{t("Latest value", "最新价值")}</span>
            <Segmented size="xs" value={f.mode} onChange={(v) => setF((x) => ({ ...x, mode: v }))}
              options={[{ value: "value", label: t("Market value", "市值") }, { value: "nav", label: t("NAV per unit", "每份净值") }]} />
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <Input inputMode="decimal" value={f.value} onChange={set("value")} className="num" aria-label={t("Latest value", "最新价值")}
              placeholder={f.mode === "nav" ? "1.2345" : "10,850.00"} />
            <Input type="date" value={f.value_date} max={isoDate(new Date())} onChange={set("value_date")} aria-label={t("Value date", "价值日期")} />
          </div>
          {preview != null && (
            <p className="mt-2 text-[12.5px] text-fg-3">
              {t("Worth", "市值")} <b className="font-semibold text-fg num">{fmtMoney(Math.round(preview * 100))}</b>
              {gain != null && <span className={cn("ml-2 num font-medium", gain >= 0 ? "text-positive" : "text-negative")}>{fmtMoney(Math.round(gain * 100), { sign: "always" })}</span>}
            </p>
          )}
        </div>
        <Field label={t("First bought on", "首次买入日期")} hint={t("Optional. Used for the net worth history.", "可选，用于净资产走势。")}>
          <Input type="date" value={f.trade_date} max={f.value_date} onChange={set("trade_date")} />
        </Field>
      </div>
    </Dialog>
  );
}

export function UpdateFundValueDialog({ fund, onClose }: { fund: HoldingRow | null; onClose: () => void }) {
  const t = useT();
  const invalidate = useInvalidateWealth();
  const [mode, setMode] = useState<"value" | "nav">("value");
  const [v, setV] = useState("");
  const [date, setDate] = useState(isoDate(new Date()));
  useEffect(() => { if (fund) { setV(""); setDate(isoDate(new Date())); } }, [fund]);
  const n = Number(v.replace(/,/g, ""));
  const save = useMutation({
    mutationFn: () => api.post(`/api/holdings/${fund!.holding_id}/prices`, mode === "nav" ? { price: v.replace(/,/g, ""), date } : { market_value: v.replace(/,/g, ""), date }),
    onSuccess: () => { invalidate(); toast.success(t("Value updated", "价值已更新")); onClose(); },
    onError: (e: any) => toast.error(e.message),
  });
  return (
    <Dialog open={!!fund} onOpenChange={(o) => !o && onClose()} size="sm" title={t("Update value", "更新价值")} description={fund?.name}
      footer={<><Button variant="ghost" onClick={onClose}>{t("Cancel", "取消")}</Button>
        <Button variant="primary" disabled={!(n > 0)} loading={save.isPending} onClick={() => save.mutate()}>{t("Save value", "保存价值")}</Button></>}>
      <div className="space-y-4">
        <Segmented value={mode} onChange={setMode} className="w-full [&>*]:flex-1 [&>*]:justify-center"
          options={[{ value: "value", label: t("Market value", "市值") }, { value: "nav", label: t("NAV per unit", "每份净值") }]} />
        <Field label={mode === "nav" ? t("NAV per unit", "每份净值") : t("Market value of all units (S$)", "全部份额市值 (S$)")}
          hint={fund ? t(`You hold ${Number(fund.units).toLocaleString()} units.`, `持有 ${Number(fund.units).toLocaleString()} 份。`) : undefined}>
          <Input inputMode="decimal" autoFocus value={v} onChange={(e) => setV(e.target.value)} className="num h-11 text-[17px]" placeholder="0.00" />
        </Field>
        <Field label={t("As of", "截至日期")}>
          <Input type="date" value={date} max={isoDate(new Date())} onChange={(e) => setDate(e.target.value)} />
        </Field>
      </div>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ spending per account */
/** Six tiny monthly bars; the selected (last) month is solid. Identity comes from the row, so one hue is enough. */
export function SpendSpark({ series, months, color }: { series: number[]; months: string[]; color: string }) {
  const { lang } = useApp();
  const max = Math.max(1, ...series);
  return (
    <span className="flex h-7 items-end gap-[3px]" aria-hidden>
      {series.map((v, i) => (
        <Tip key={i} content={<span>{fmtMonth(months[i], lang)}: <b className="num">{fmtMoney(v)}</b></span>}>
          <span className="block w-[5px] rounded-[2px]"
            style={{ height: `${Math.max(8, (v / max) * 100)}%`, background: color, opacity: v === 0 ? 0.18 : i === series.length - 1 ? 1 : 0.38 }} />
        </Tip>
      ))}
    </span>
  );
}

export function SpendByAccountList({ data, compact }: { data: WealthOverview; compact?: boolean }) {
  const t = useT();
  const { lang } = useApp();
  const rows = data.spending.by_account;
  const max = Math.max(1, ...rows.map((r) => r.spend_minor));
  const p = data.period;
  const link = (r: SpendRow) => `/transactions?account_ids=${r.account_id}&start=${p.start}&end=${p.end}&direction=out`;
  const slack = new Date(Date.parse(p.prev_start) + 10 * 86400000).toISOString().slice(0, 10);
  const comparable = (r: SpendRow) => !r.coverage?.first_date || r.coverage.first_date <= slack;
  if (!rows.length) return <p className="py-6 text-center text-[13px] text-fg-3">{t("No spending recorded for this period.", "这段时间没有消费记录。")}</p>;
  return (
    <ul className="-mx-2">
      {rows.map((r) => {
        const color = instColor(r.institution_code);
        const diff = r.spend_minor - r.spend_prev_minor;
        const name = lang === "zh" && r.top_category?.name_zh ? r.top_category.name_zh : r.top_category?.name;
        return (
          <li key={r.account_id}>
            <Link to={link(r)} className={cn("group grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 rounded-[12px] px-2 py-2.5 hover:bg-[rgb(118_118_128/0.08)]",
              compact ? "sm:grid-cols-[auto_minmax(0,1.1fr)_minmax(0,1fr)_7.5rem]" : "sm:grid-cols-[auto_minmax(0,1.1fr)_minmax(0,1fr)_46px_7.5rem]")}>
              <AccountGlyph type={r.type} color={color} className="size-8 rounded-[10px]" />
              <span className="min-w-0">
                <span className="block truncate text-[13.5px] font-medium text-fg">{r.name}</span>
                <span className="block truncate text-[12px] text-fg-3">
                  {r.spend_count ? t(`${r.spend_count} purchases`, `${r.spend_count} 笔`) : t("No purchases", "暂无消费")}
                  {name ? <>{t(", mostly ", "，主要是")}{name}</> : null}
                </span>
              </span>
              <span className="col-span-3 col-start-1 row-start-2 h-1.5 overflow-hidden rounded-full bg-[rgb(118_118_128/0.12)] sm:col-span-1 sm:col-start-auto sm:row-start-auto">
                <span className="block h-full rounded-full" style={{ width: `${(Math.max(0, r.spend_minor) / max) * 100}%`, background: color }} />
              </span>
              {!compact && <span className="hidden sm:block"><SpendSpark series={r.spend_series} months={data.spending.months} color={color} /></span>}
              <span className="text-right">
                {r.spend_minor < 0
                  ? <span className="block text-[14px] font-semibold text-positive">{t("Net refund ", "净退款 ")}<Money minor={-r.spend_minor} /></span>
                  : <Money minor={r.spend_minor} className="block text-[14px] font-semibold text-fg" />}
                {!comparable(r) ? <span className="block text-[11.5px] text-fg-3">{t("no earlier statement", "之前无账单")}</span> : (
                  <span className={cn("block text-[11.5px] num sensitive", r.spend_prev_minor === 0 && r.spend_minor === 0 ? "text-fg-3" : diff > 0 ? "text-negative" : diff < 0 ? "text-positive" : "text-fg-3")}>
                    {r.spend_prev_minor === 0 && r.spend_minor > 0 ? t("new this period", "上期无消费") : diff === 0 ? t("same as before", "与上期持平") : `${fmtMoney(diff, { sign: "always" })}`}
                  </span>)}
              </span>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

/** Small "as of / unknown / estimated" line under a balance. */
export function BalanceNote({ a }: { a: Pick<AccountRow, "known_date" | "estimated" | "stale" | "balance_minor"> }) {
  const t = useT();
  const { lang } = useApp();
  if (a.balance_minor == null) return <span className="text-warning">{t("Balance unknown", "余额未知")}</span>;
  return (
    <span className={cn(a.stale && "text-warning")}>
      {a.known_date ? t(`As of ${fmtDate(a.known_date, lang, false)}`, `截至 ${fmtDate(a.known_date, lang, false)}`) : t("From recorded movements", "按已记录流水计算")}
      {a.estimated && a.known_date ? t(" + later activity", "（含之后流水）") : ""}
      {a.stale ? t(", may be out of date", "，可能已过时") : ""}
    </span>
  );
}

export function useGroupedPlatforms(data?: WealthOverview) {
  return useMemo(() => (data?.groups || []).filter((g) => g.kind === "institution"), [data]);
}
