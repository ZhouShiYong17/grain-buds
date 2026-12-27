/* Shared react-query hooks and option builders for reference data. */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import { api } from "./api";
import { useApp } from "./store";
import type { Option } from "@/components/ui/controls";

export interface Category {
  id: number; key: string; name: string; name_zh: string | null; parent_id: number | null; kind: string; color: string | null;
  icon: string | null; essential: boolean | null; fixed: boolean | null; is_archived: boolean; default_txn_type: string | null;
  transaction_count: number;
}
export interface Account {
  id: number; name: string; type: string; type_label: string; group: string; liability: boolean; currency: string;
  institution: string | null; institution_code: string | null; institution_id: number | null; number: string | null; last4: string | null;
  owner: string | null; credit_limit_minor: number | null; include_in_net_worth: boolean; include_in_reports: boolean;
  is_archived: boolean; auto_created: boolean; color: string | null; notes: string | null; transaction_count: number;
  balance: { balance_minor: number | null; as_of: string | null; source: string; estimated?: boolean } | null;
  last_statement_date: string | null; opening_balance_minor: number | null; opening_balance_date: string | null;
}
export interface Tag { id: number; name: string; color: string | null; transactions: number }
export interface RefData {
  txn_types: { key: string; label: string; group: string }[];
  purposes: { key: string; label: string; expense: boolean }[];
  account_types: { key: string; label: string; liability: boolean; liquid: boolean; group: string }[];
  institutions: { id: number; code: string; name: string }[];
  currencies: string[];
}

export const useCategories = (includeArchived = false) =>
  useQuery({ queryKey: ["categories", includeArchived], queryFn: () => api.get<Category[]>("/api/categories", { include_archived: includeArchived }), staleTime: 60_000 });
export const useAccounts = (includeArchived = false) =>
  useQuery({ queryKey: ["accounts", includeArchived], queryFn: () => api.get<Account[]>("/api/accounts", { include_archived: includeArchived }), staleTime: 30_000 });
export const useTags = () => useQuery({ queryKey: ["tags"], queryFn: () => api.get<Tag[]>("/api/tags"), staleTime: 60_000 });
export const useReference = () => useQuery({ queryKey: ["reference"], queryFn: () => api.get<RefData>("/api/reference"), staleTime: Infinity });
export const useSettings = () => useQuery({ queryKey: ["settings"], queryFn: () => api.get<Record<string, any>>("/api/settings"), staleTime: 30_000 });
export const useReviewCount = () =>
  useQuery({ queryKey: ["review-count"], queryFn: () => api.get<{ open: number }>("/api/review/count"), refetchInterval: 20_000 });

export function useCatName() {
  const { lang } = useApp();
  return useCallback((c?: { name: string; name_zh?: string | null } | null) => (c ? (lang === "zh" && c.name_zh ? c.name_zh : c.name) : ""), [lang]);
}

/** Category options grouped by parent; parents are selectable too. */
export function useCategoryOptions(kinds?: string[]): Option[] {
  const { data } = useCategories();
  const name = useCatName();
  return useMemo(() => {
    if (!data) return [];
    const parents = data.filter((c) => !c.parent_id && (!kinds || kinds.includes(c.kind)));
    const out: Option[] = [];
    for (const p of parents) {
      const g = name(p);
      out.push({ value: String(p.id), label: g, group: g, color: p.color });
      for (const c of data.filter((x) => x.parent_id === p.id)) out.push({ value: String(c.id), label: name(c), group: g, color: c.color || p.color });
    }
    return out;
  }, [data, kinds, name]);
}

export function useAccountOptions(): Option[] {
  const { data } = useAccounts();
  return useMemo(() => (data || []).map((a) => ({ value: String(a.id), label: a.name, hint: a.number || a.type_label })), [data]);
}

export function useTxnTypeOptions(): Option[] {
  const { data } = useReference();
  const { lang } = useApp();
  return useMemo(() => (data?.txn_types || []).map((t) => ({ value: t.key, label: lang === "zh" ? TXN_TYPE_ZH[t.key] || t.label : t.label, group: groupLabel(t.group, lang) })), [data, lang]);
}

function groupLabel(g: string, lang: string) {
  const zh: Record<string, string> = { income: "收入", expense: "支出", transfer: "转账", investment: "投资", offset: "冲抵", cash: "现金", financing: "融资", system: "系统", unknown: "未知" };
  if (lang === "zh") return zh[g] || g;
  return g.charAt(0).toUpperCase() + g.slice(1);
}

export const TXN_TYPE_ZH: Record<string, string> = {
  income_salary: "工资收入", income_bonus: "奖金", income_interest: "利息收入", income_dividend: "股息收入", income_other: "其他收入",
  expense: "支出", fee: "手续费", tax: "税款", transfer_internal: "内部转账", transfer_external: "个人转账", cc_payment: "信用卡还款",
  refund: "退款", reimbursement: "报销", cash_withdrawal: "取现", cash_deposit: "存现", investment_buy: "投资买入",
  investment_sell: "投资卖出", fx_exchange: "货币兑换", loan_proceeds: "贷款发放", loan_repayment: "还贷本金", loan_interest: "贷款利息",
  opening_balance: "期初余额", balance_adjustment: "余额调整", unclassified: "未分类",
};

export const PURPOSE_ZH: Record<string, string> = {
  pass_through: "代收代付", cpf_contribution: "CPF 缴费", wallet_funding: "钱包充值",
  personal_payment: "个人付款", family_support: "家庭支持", shared_meal: "分摊餐费/费用", gift: "礼物", donation: "捐款",
  merchant_payment: "商户付款", reimbursement: "报销", loan_to_others: "借出/还款", internal: "本人账户", unknown: "用途不明",
};

export const ACCOUNT_TYPE_ZH: Record<string, string> = {
  savings: "储蓄账户", current: "活期账户", credit_card: "信用卡", cash_wallet: "现金钱包", digital_wallet: "电子钱包",
  srs: "补充退休计划账户", brokerage: "证券账户", investment: "投资账户", cpf_oa: "公积金普通账户", cpf_sa: "公积金特别账户", cpf_ma: "公积金保健储蓄",
  cpf_ra: "公积金退休账户", fixed_deposit: "定期存款", loan: "贷款", mortgage: "房贷", other_asset: "其他资产", other_liability: "其他负债",
};

export function usePurposeOptions(): Option[] {
  const { data } = useReference();
  const { lang } = useApp();
  return useMemo(() => (data?.purposes || []).map((p) => ({ value: p.key, label: lang === "zh" ? PURPOSE_ZH[p.key] || p.label : p.label })), [data, lang]);
}

export function useTypeLabel() {
  const { data } = useReference();
  const { lang } = useApp();
  return useCallback((key?: string | null) => {
    if (!key) return "";
    if (lang === "zh" && TXN_TYPE_ZH[key]) return TXN_TYPE_ZH[key];
    return data?.txn_types.find((t) => t.key === key)?.label || key;
  }, [data, lang]);
}

export function useInvalidateAll() {
  const qc = useQueryClient();
  return useCallback(() => qc.invalidateQueries(), [qc]);
}
