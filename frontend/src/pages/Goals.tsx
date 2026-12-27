/* Goals: progress from linked balances plus amounts set aside, required monthly contribution, on-track status, and a
   what-if projection. Projections assume steady saving — no returns, inflation or advice. */
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  CalendarClock, Calculator, CircleAlert, Flag, MoreHorizontal, PencilLine, PiggyBank, Plus, Target, Trash2, TrendingUp, Wallet,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { EmptyState, ErrorState, KpiCard, LoadingBlock, LoadingCards, Money, PageHeader, SectionTitle, StatRow } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Checkbox, Combobox, Select, type Option } from "@/components/ui/controls";
import { Badge, Card, CardBody, CardHeader, Field, Input, ProgressBar, Textarea } from "@/components/ui/core";
import { Dialog, Menu, useConfirm, type MenuItem } from "@/components/ui/overlays";
import { api } from "@/lib/api";
import { addMonths, fmtDate, fmtMonth, fmtPct, isoDate, toMajor } from "@/lib/format";
import { useAccounts, useCategoryOptions, useInvalidateAll } from "@/lib/queries";
import { useApp, useT } from "@/lib/store";
import { CHART_COLORS, cn, errMsg } from "@/lib/utils";

interface Goal {
  id: number; name: string; goal_type: string; target_minor: number; current_minor: number; manual_minor: number;
  linked: { account_id: number; account: string | null; allocation_pct: number; amount_minor: number; estimated: boolean }[];
  unknown_balances: (string | number)[]; remaining_minor: number; progress_pct: string | null; target_date: string | null; months_left: number | null;
  required_monthly_minor: number | null; monthly_contribution_minor: number | null; estimated_completion: string | null; on_track: boolean | null;
  color: string | null; status: string; notes: string | null; account_ids: number[];
}
interface GoalsData { goals: Goal[]; warnings: string[] }
interface WhatIf {
  assumptions: { base_monthly_savings_minor: number; extra_monthly_minor: number; category_reduction_minor: number; months: number; note: string };
  monthly_savings_minor: number; total_over_period_minor: number; baseline_over_period_minor: number; months_to_target?: number | null; basis: string;
}

const TYPES = ["emergency_fund", "savings", "travel", "home", "education", "retirement", "investment", "custom"];
const TYPE_LABEL: Record<string, [string, string]> = {
  emergency_fund: ["Emergency fund", "应急基金"], emergency: ["Emergency fund", "应急基金"], savings: ["Savings", "储蓄"], travel: ["Travel", "旅行"],
  home: ["Home", "购房"], education: ["Education", "教育"], retirement: ["Retirement", "退休"], investment: ["Investing", "投资"], custom: ["Other", "其他"],
};
const STATUSES: [string, string, string][] = [["active", "Active", "进行中"], ["paused", "Paused", "已暂停"], ["completed", "Completed", "已完成"]];
const EXPENSE_KINDS = ["expense"];

type GoalState = { key: string; tone: "success" | "warning" | "neutral" | "primary"; en: string; zh: string };
function goalState(g: Goal): GoalState {
  if (g.status === "completed") return { key: "completed", tone: "success", en: "Completed", zh: "已完成" };
  if (g.status === "paused") return { key: "paused", tone: "neutral", en: "Paused", zh: "已暂停" };
  if (g.remaining_minor <= 0) return { key: "reached", tone: "success", en: "Target reached", zh: "已达成" };
  if (g.on_track === true) return { key: "on_track", tone: "success", en: "On track", zh: "进度正常" };
  if (g.on_track === false) return { key: "behind", tone: "warning", en: "Behind schedule", zh: "进度落后" };
  if (!g.target_date) return { key: "no_date", tone: "neutral", en: "No target date", zh: "无目标日期" };
  return { key: "no_plan", tone: "neutral", en: "No monthly plan", zh: "无月度计划" };
}

function useWarningText() {
  const t = useT();
  return (w: string) => {
    const m = /^(.*) is allocated (\d+)% across goals/.exec(w);
    return m ? t(`${m[1]} is allocated ${m[2]}% across goals — the same money is counted more than once.`, `${m[1]} 在多个目标中合计分配了 ${m[2]}% — 同一笔钱被重复计算。`) : w;
  };
}

export default function Goals() {
  const t = useT();
  const { lang } = useApp();
  const confirm = useConfirm();
  const refresh = useInvalidateAll();
  const warnText = useWarningText();
  const q = useQuery({ queryKey: ["goals"], queryFn: () => api.get<GoalsData>("/api/goals") });
  const [editing, setEditing] = useState<Goal | "new" | null>(null);
  const [modelGoal, setModelGoal] = useState<{ id: number; n: number } | null>(null);
  const whatIfRef = useRef<HTMLDivElement>(null);
  const goals = q.data?.goals || [];
  const active = goals.filter((g) => g.status !== "paused" && g.status !== "completed");

  const del = useMutation({
    mutationFn: (g: Goal) => api.del(`/api/goals/${g.id}`),
    onSuccess: (_r, g) => { toast.success(t(`“${g.name}” deleted`, `已删除“${g.name}”`)); void refresh(); },
    onError: (e) => toast.error(errMsg(e)),
  });
  const askDelete = async (g: Goal) => {
    const ok = await confirm({
      title: t(`Delete “${g.name}”?`, `删除“${g.name}”？`),
      body: t("The goal and its account links are removed. Your accounts, balances and transactions are not affected.", "目标及其账户关联将被删除。账户、余额和交易不受影响。"),
      confirmLabel: t("Delete goal", "删除目标"), danger: true,
    });
    if (ok) del.mutate(g);
  };
  const model = (g: Goal) => {
    setModelGoal((m) => ({ id: g.id, n: (m?.n || 0) + 1 }));
    setTimeout(() => whatIfRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }), 50);
  };

  const sum = (f: (g: Goal) => number | null) => active.reduce((s, g) => s + (f(g) || 0), 0);
  const scheduled = active.filter((g) => g.on_track !== null && g.remaining_minor > 0);
  const behind = scheduled.filter((g) => g.on_track === false).length;

  return (
    <div>
      <PageHeader
        title={t("Goals", "财务目标")}
        subtitle={t("Progress counts a share of linked account balances plus money you set aside. Projections assume steady saving — no returns or inflation.", "进度 = 关联账户余额的分配部分 + 您单独预留的金额。预测假设每月稳定储蓄，不计投资回报或通胀。")}
        actions={<Button variant="primary" onClick={() => setEditing("new")}><Plus />{t("New goal", "新建目标")}</Button>}
      />

      {q.error ? (
        <Card><ErrorState error={q.error} onRetry={() => q.refetch()} /></Card>
      ) : !q.data ? (
        <><LoadingCards /><LoadingBlock className="mt-3" h={260} /></>
      ) : (
        <>
          {q.data.warnings.length > 0 && (
            <div className="mb-3 flex items-start gap-2 rounded-md border border-warning/30 bg-warning-soft px-3 py-2 text-[12.5px] text-warning" role="status">
              <CircleAlert className="mt-px size-4 shrink-0" />
              <div className="space-y-0.5">{q.data.warnings.map((w) => <p key={w}><span className="sensitive">{warnText(w)}</span></p>)}</div>
            </div>
          )}

          {goals.length === 0 ? (
            <Card>
              <EmptyState icon={<Target />} title={t("No goals yet", "还没有目标")}
                body={t("Set a target such as an emergency fund or a trip, link the accounts that hold the money, and see how much you need each month.", "设定目标（如应急基金或旅行），关联存放资金的账户，即可查看每月需要储蓄多少。")}
                action={<Button variant="primary" onClick={() => setEditing("new")}><Plus />{t("New goal", "新建目标")}</Button>} />
            </Card>
          ) : (
            <>
              <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
                <KpiCard icon={<PiggyBank />} label={t("Saved towards goals", "已为目标储蓄")} value={<Money minor={sum((g) => g.current_minor)} />}
                  sub={<>{t("of", "目标合计")} <Money minor={sum((g) => g.target_minor)} /></>}
                  footnote={q.data.warnings.length ? <span className="text-warning">{t("Some money is counted in more than one goal", "部分资金被重复计入多个目标")}</span> : undefined} />
                <KpiCard icon={<Flag />} label={t("Still needed", "尚需金额")} value={<Money minor={sum((g) => g.remaining_minor)} />}
                  sub={t(`${active.length} active goal${active.length === 1 ? "" : "s"}`, `${active.length} 个进行中的目标`)} />
                <KpiCard icon={<CalendarClock />} label={t("Needed per month", "每月所需")} value={<Money minor={sum((g) => (g.remaining_minor > 0 ? g.required_monthly_minor : 0))} />}
                  sub={<>{t("Planned", "计划")} <Money minor={sum((g) => g.monthly_contribution_minor)} /> {t("/ month", "/ 月")}</>}
                  hint={t("What you'd need to save each month to reach every dated goal on time.", "为按时达成所有设有日期的目标，每月需要储蓄的金额。")} />
                <KpiCard icon={<TrendingUp />} label={t("On track", "进度正常")}
                  value={<span className="num">{scheduled.length ? `${scheduled.length - behind} / ${scheduled.length}` : "—"}</span>}
                  sub={scheduled.length ? (behind ? t(`${behind} behind schedule`, `${behind} 个进度落后`) : t("All on schedule", "全部按计划进行")) : t("Add a target date and monthly amount", "请设置目标日期和月储蓄额")} />
              </div>

              <SectionTitle>{t("Your goals", "您的目标")}</SectionTitle>
              <div className="grid gap-3 md:grid-cols-2 2xl:grid-cols-3">
                {goals.map((g) => (
                  <GoalCard key={g.id} g={g}
                    menu={[
                      { label: t("Edit goal", "编辑目标"), icon: <PencilLine />, onSelect: () => setEditing(g) },
                      { label: t("Model in what-if", "用于假设测算"), icon: <Calculator />, onSelect: () => model(g) },
                      { label: "", separator: true },
                      { label: t("Delete goal", "删除目标"), icon: <Trash2 />, danger: true, onSelect: () => askDelete(g) },
                    ]}
                    onEdit={() => setEditing(g)} />
                ))}
              </div>
            </>
          )}

          <div ref={whatIfRef} className="scroll-mt-4">
            <WhatIfCard goals={goals} preset={modelGoal} lang={lang} />
          </div>
        </>
      )}

      <GoalDialog open={editing !== null} goal={editing === "new" ? null : editing} goals={goals} onClose={() => setEditing(null)} />
    </div>
  );
}

/* ------------------------------------------------------------------ goal card */
function GoalCard({ g, menu, onEdit }: { g: Goal; menu: MenuItem[]; onEdit: () => void }) {
  const t = useT();
  const { lang } = useApp();
  const st = goalState(g);
  const pct = g.progress_pct !== null ? Number(g.progress_pct) : null;
  const typeLabel = TYPE_LABEL[g.goal_type] ? t(TYPE_LABEL[g.goal_type][0], TYPE_LABEL[g.goal_type][1]) : g.goal_type.replace(/_/g, " ");
  const gap = g.on_track === false && g.required_monthly_minor !== null ? g.required_monthly_minor - (g.monthly_contribution_minor || 0) : null;
  const dim = g.status === "paused" || g.status === "completed";
  return (
    <Card className={cn("flex min-w-0 flex-col", dim && "opacity-80")}>
      <CardHeader
        icon={<span className="size-2.5 shrink-0 rounded-full" style={{ background: g.color || "var(--primary)" }} />}
        title={<button type="button" className="truncate text-left hover:text-primary hover:underline" onClick={onEdit}>{g.name}</button>}
        subtitle={typeLabel}
        actions={
          <>
            <Badge tone={st.tone}>{t(st.en, st.zh)}</Badge>
            <Menu trigger={<Button variant="ghost" size="icon-sm" aria-label={t(`Actions for ${g.name}`, `${g.name} 的操作`)}><MoreHorizontal /></Button>} items={menu} />
          </>
        } />
      <CardBody className="flex flex-1 flex-col">
        <div className="flex items-end justify-between gap-3">
          <div className="min-w-0">
            <Money minor={g.current_minor} className="text-[22px] font-semibold leading-8 tracking-[-0.02em]" />
            <span className="ml-1.5 text-[13px] text-fg-3">{t("of", "/")} <Money minor={g.target_minor} /></span>
          </div>
          <span className="num shrink-0 text-[13px] font-semibold text-fg-2">{pct !== null ? fmtPct(pct, pct < 10 ? 1 : 0) : "—"}</span>
        </div>
        <ProgressBar className="mt-2" value={pct ?? 0}
          tone={st.key === "reached" || st.key === "completed" ? "success" : st.key === "behind" ? "warning" : dim ? "neutral" : "primary"} />

        <div className="mt-3 divide-y divide-border">
          <StatRow label={t("Remaining", "剩余")} value={<Money minor={g.remaining_minor} />} />
          <StatRow label={t("Target date", "目标日期")}
            value={g.target_date ? <span>{fmtDate(g.target_date, lang)}{g.months_left !== null && <span className="ml-1 font-normal text-fg-3">· {t(`${g.months_left} mo left`, `剩 ${g.months_left} 个月`)}</span>}</span> : <span className="text-fg-3">{t("Not set", "未设置")}</span>} />
          <StatRow label={t("Needed per month", "每月所需")}
            value={g.required_monthly_minor !== null ? <Money minor={g.required_monthly_minor} /> : <span className="text-fg-3">{t("Set a target date", "请设置目标日期")}</span>} />
          <StatRow label={t("Planned per month", "计划每月")}
            value={g.monthly_contribution_minor !== null ? <Money minor={g.monthly_contribution_minor} /> : <span className="text-fg-3">{t("Not set", "未设置")}</span>} />
          <StatRow label={t("Estimated completion", "预计达成")}
            value={g.remaining_minor <= 0 ? <span className="text-positive">{t("Reached", "已达成")}</span>
              : g.estimated_completion ? fmtMonth(g.estimated_completion.slice(0, 7), lang)
                : <span className="text-fg-3">{t("Needs a monthly amount", "需设置月储蓄额")}</span>} />
        </div>
        {gap !== null && gap > 0 && (
          <p className="mt-2 rounded-md bg-warning-soft px-2.5 py-1.5 text-[12px] text-warning">
            {t("About", "每月约需多存")} <Money minor={gap} /> {t("more per month would reach it by the target date.", "才能按目标日期达成。")}
          </p>
        )}

        <div className="mt-3 border-t border-border pt-2.5">
          <div className="mb-1 text-[11.5px] font-semibold text-fg-3">{t("Funded by", "资金来源")}</div>
          {g.linked.length === 0 && !g.manual_minor && g.unknown_balances.length === 0 ? (
            <p className="text-[12.5px] text-fg-3">{t("Nothing linked yet — link an account or enter an amount set aside.", "尚未关联 — 请关联账户或填写已预留金额。")}</p>
          ) : (
            <ul className="space-y-1 text-[12.5px]">
              {g.linked.map((l) => (
                <li key={l.account_id} className="flex items-center justify-between gap-2">
                  <span className="min-w-0 truncate text-fg-2">
                    {l.account || `#${l.account_id}`}<span className="num ml-1 text-fg-3">· {l.allocation_pct}%</span>
                    {l.estimated && <span className="ml-1 text-fg-3">· {t("estimated", "估算")}</span>}
                  </span>
                  <Money minor={l.amount_minor} className="shrink-0" />
                </li>
              ))}
              {g.manual_minor ? (
                <li className="flex items-center justify-between gap-2">
                  <span className="text-fg-2">{t("Set aside separately", "单独预留")}</span>
                  <Money minor={g.manual_minor} className="shrink-0" />
                </li>
              ) : null}
              {g.unknown_balances.length > 0 && (
                <li className="flex items-start gap-1.5 text-warning">
                  <CircleAlert className="mt-px size-3.5 shrink-0" />
                  <span>{t(`Not counted — no known balance: ${g.unknown_balances.join(", ")}`, `未计入 — 无已知余额：${g.unknown_balances.join("、")}`)}</span>
                </li>
              )}
            </ul>
          )}
        </div>
        {g.notes && <p className="mt-2 whitespace-pre-wrap text-[12px] text-fg-3">{g.notes}</p>}
      </CardBody>
    </Card>
  );
}

/* ------------------------------------------------------------------ create / edit */
function GoalDialog({ open, goal, goals, onClose }: { open: boolean; goal: Goal | null; goals: Goal[]; onClose: () => void }) {
  const t = useT();
  const refresh = useInvalidateAll();
  const accounts = useAccounts(true).data || [];
  const isNew = !goal;
  const init = () => ({
    name: goal?.name || "", goal_type: goal?.goal_type || "savings",
    target: goal ? String(toMajor(goal.target_minor)) : "", target_date: goal?.target_date || "",
    monthly: goal?.monthly_contribution_minor !== null && goal?.monthly_contribution_minor !== undefined ? String(toMajor(goal.monthly_contribution_minor)) : "",
    manual: goal?.manual_minor ? String(toMajor(goal.manual_minor)) : "", status: goal?.status || "active",
    color: goal?.color || CHART_COLORS[goals.length % CHART_COLORS.length], notes: goal?.notes || "",
  });
  const initLinks = () => {
    const m: Record<number, string> = {};
    for (const id of goal?.account_ids || []) m[id] = String(goal?.linked.find((l) => l.account_id === id)?.allocation_pct ?? 100);
    return m;
  };
  const [f, setF] = useState(init);
  const [links, setLinks] = useState<Record<number, string>>(initLinks);
  useEffect(() => { if (open) { setF(init()); setLinks(initLinks()); } }, [open, goal]); // eslint-disable-line react-hooks/exhaustive-deps
  const set = (k: keyof ReturnType<typeof init>, v: string) => setF((x) => ({ ...x, [k]: v }));

  const typeOptions: Option[] = [...TYPES, ...(goal && !TYPES.includes(goal.goal_type) ? [goal.goal_type] : [])]
    .map((k) => ({ value: k, label: TYPE_LABEL[k] ? t(TYPE_LABEL[k][0], TYPE_LABEL[k][1]) : k.replace(/_/g, " ") }));
  const linkable = accounts.filter((a) => (!a.is_archived && !a.liability) || links[a.id] !== undefined);
  // Percent of each account already promised to other goals (only known for accounts with a known balance).
  const usedElsewhere = useMemo(() => {
    const m: Record<number, number> = {};
    for (const g of goals) if (g.id !== goal?.id) for (const l of g.linked) m[l.account_id] = (m[l.account_id] || 0) + l.allocation_pct;
    return m;
  }, [goals, goal]);

  const num = (s: string) => (s.trim() === "" ? null : Number(s));
  const target = num(f.target), monthly = num(f.monthly), manual = num(f.manual);
  const pctBad = Object.values(links).some((v) => !/^\d+$/.test(v.trim()) || Number(v) < 1 || Number(v) > 100);
  const errors = {
    target: f.target.trim() === "" ? null : target === null || !Number.isFinite(target) || target <= 0 ? t("Enter an amount above zero", "请输入大于零的金额") : null,
    monthly: monthly !== null && (!Number.isFinite(monthly) || monthly < 0) ? t("Use a positive amount", "请输入正数") : null,
    manual: manual !== null && (!Number.isFinite(manual) || manual < 0) ? t("Use a positive amount", "请输入正数") : null,
  };
  const valid = !!f.name.trim() && target !== null && !errors.target && !errors.monthly && !errors.manual && !pctBad;

  const save = useMutation({
    mutationFn: () => {
      const body: Record<string, unknown> = {
        name: f.name.trim(), goal_type: f.goal_type, target_amount: target, target_date: f.target_date || null,
        monthly_contribution: monthly, manual_amount: manual ?? 0, notes: f.notes.trim() || null, color: f.color || null,
        accounts: Object.entries(links).map(([id, pct]) => ({ account_id: Number(id), allocation_pct: Number(pct) })),
      };
      if (!isNew) body.status = f.status;
      return isNew ? api.post("/api/goals", body) : api.patch(`/api/goals/${goal!.id}`, body);
    },
    onSuccess: () => { toast.success(isNew ? t("Goal created", "已创建目标") : t("Goal saved", "已保存目标")); void refresh(); onClose(); },
    onError: (e) => toast.error(errMsg(e)),
  });

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()} size="lg"
      title={isNew ? t("New goal", "新建目标") : t("Edit goal", "编辑目标")}
      description={t("Amounts are in SGD.", "金额以新元（SGD）计。")}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>{t("Cancel", "取消")}</Button>
          <Button variant="primary" loading={save.isPending} disabled={!valid} onClick={() => save.mutate()}>{isNew ? t("Create goal", "创建目标") : t("Save goal", "保存目标")}</Button>
        </>
      }>
      <form className="grid gap-3 sm:grid-cols-2" autoComplete="off" onSubmit={(e) => { e.preventDefault(); if (valid) save.mutate(); }}>
        <Field label={t("Goal name", "目标名称")} className="sm:col-span-2">
          <Input autoFocus value={f.name} maxLength={120} onChange={(e) => set("name", e.target.value)} placeholder={t("e.g. Emergency fund (6 months)", "例如：6 个月应急基金")} />
        </Field>
        <Field label={t("Type", "类型")}>
          <Select value={f.goal_type} onChange={(v) => set("goal_type", v)} options={typeOptions} ariaLabel={t("Goal type", "目标类型")} />
        </Field>
        <Field label={t("Target amount (SGD)", "目标金额（SGD）")} error={errors.target}>
          <Input type="number" inputMode="decimal" min={0} step="0.01" value={f.target} onChange={(e) => set("target", e.target.value)} placeholder="10000" />
        </Field>
        <Field label={t("Target date (optional)", "目标日期（可选）")} hint={t("Needed to work out the monthly amount", "用于计算每月所需金额")}>
          <Input type="date" value={f.target_date} min={isNew ? isoDate(new Date()) : undefined} onChange={(e) => set("target_date", e.target.value)} />
        </Field>
        <Field label={t("Planned monthly saving (SGD, optional)", "计划每月储蓄（SGD，可选）")} error={errors.monthly} hint={t("Used for on-track status and completion date", "用于判断进度和预计达成日期")}>
          <Input type="number" inputMode="decimal" min={0} step="0.01" value={f.monthly} onChange={(e) => set("monthly", e.target.value)} />
        </Field>
        <Field label={t("Already set aside (SGD)", "已预留金额（SGD）")} error={errors.manual} hint={t("Money for this goal that isn't in a linked account", "未存放在关联账户中的目标资金")}>
          <Input type="number" inputMode="decimal" min={0} step="0.01" value={f.manual} onChange={(e) => set("manual", e.target.value)} placeholder="0" />
        </Field>
        {!isNew ? (
          <Field label={t("Status", "状态")}>
            <Select value={f.status} onChange={(v) => set("status", v)} options={STATUSES.map(([v, en, zh]) => ({ value: v, label: t(en, zh) }))} ariaLabel={t("Status", "状态")} />
          </Field>
        ) : <div className="hidden sm:block" />}

        <div className="sm:col-span-2">
          <div className="mb-1.5 text-[12.5px] font-medium text-fg-2">{t("Linked accounts", "关联账户")}</div>
          <p className="mb-2 text-xs text-fg-3">{t("Count a percentage of each account's balance towards this goal. Leave unticked to ignore.", "将所选账户余额的一定比例计入此目标。未勾选则不计入。")}</p>
          {linkable.length === 0 ? (
            <p className="rounded-md border border-dashed border-border px-3 py-3 text-center text-[12.5px] text-fg-3">{t("No asset accounts yet.", "暂无资产账户。")}</p>
          ) : (
            <ul className="max-h-[240px] divide-y divide-border overflow-y-auto rounded-lg border border-border">
              {linkable.map((a) => {
                const on = links[a.id] !== undefined;
                const pct = Number(links[a.id] || 0);
                const bal = (a.balance as { balance_minor: number | null } | null)?.balance_minor ?? null;
                const over = on && (usedElsewhere[a.id] || 0) + pct > 100;
                return (
                  <li key={a.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
                    <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-[13px]">
                      <Checkbox checked={on} label={a.name}
                        onChange={(b) => setLinks((m) => { const n = { ...m }; if (b) n[a.id] = String(Math.max(1, 100 - (usedElsewhere[a.id] || 0))); else delete n[a.id]; return n; })} />
                      <span className="min-w-0">
                        <span className="block truncate">{a.name}</span>
                        <span className="block truncate text-[11.5px] text-fg-3">
                          {bal === null ? t("No known balance", "无已知余额") : <Money minor={bal} currency={a.currency} />}
                          {usedElsewhere[a.id] ? <span> · {t(`${usedElsewhere[a.id]}% in other goals`, `其他目标已用 ${usedElsewhere[a.id]}%`)}</span> : null}
                        </span>
                      </span>
                    </label>
                    {on && (
                      <div className="flex items-center gap-2">
                        {bal !== null && pct >= 1 && pct <= 100 && <Money minor={Math.floor((bal * pct) / 100)} currency={a.currency} className="text-[12px] text-fg-3" />}
                        <div className="relative w-[76px]">
                          <Input type="number" inputMode="numeric" min={1} max={100} step={1} value={links[a.id]} aria-label={t(`Share of ${a.name}`, `${a.name} 的分配比例`)}
                            className={cn("h-8 pr-6 text-right", over && "border-warning")} onChange={(e) => setLinks((m) => ({ ...m, [a.id]: e.target.value }))} />
                          <span className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-[12px] text-fg-3">%</span>
                        </div>
                      </div>
                    )}
                    {over && <p className="w-full text-[11.5px] text-warning">{t("More than 100% of this account is now allocated across goals.", "此账户在各目标中的分配合计已超过 100%。")}</p>}
                  </li>
                );
              })}
            </ul>
          )}
          {pctBad && <p className="mt-1 text-xs text-danger">{t("Each share must be a whole number from 1 to 100.", "每个比例须为 1 到 100 的整数。")}</p>}
        </div>

        <Field label={t("Colour", "颜色")} className="sm:col-span-2">
          <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label={t("Colour", "颜色")}>
            {CHART_COLORS.map((c) => (
              <button key={c} type="button" role="radio" aria-checked={f.color === c} aria-label={c}
                className={cn("size-6 rounded-full border-2 border-surface ring-1 ring-border transition-shadow", f.color === c && "ring-2 ring-fg")}
                style={{ background: c }} onClick={() => set("color", c)} />
            ))}
          </div>
        </Field>
        <Field label={t("Notes", "备注")} className="sm:col-span-2">
          <Textarea rows={2} value={f.notes} maxLength={2000} onChange={(e) => set("notes", e.target.value)} />
        </Field>
      </form>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ what-if */
function WhatIfCard({ goals, preset, lang }: { goals: Goal[]; preset: { id: number; n: number } | null; lang: "en" | "zh" }) {
  const t = useT();
  const catOpts = useCategoryOptions(EXPENSE_KINDS);
  const blank = { goal_id: "", months: "12", monthly_saving: "", extra: "", category_id: "", reduce_pct: "" };
  const [f, setF] = useState(blank);
  const [res, setRes] = useState<{ body: string; data: WhatIf; goal: Goal | null } | null>(null);
  useEffect(() => { if (preset) setF((x) => ({ ...x, goal_id: String(preset.id) })); }, [preset]);
  const set = (k: keyof typeof blank, v: string) => setF((x) => ({ ...x, [k]: v }));

  const num = (s: string) => (s.trim() === "" ? null : Number(s));
  const months = num(f.months), saving = num(f.monthly_saving), extra = num(f.extra), reduce = num(f.reduce_pct);
  const error = months === null || !Number.isInteger(months) || months < 1 || months > 600 ? t("Months must be a whole number from 1 to 600", "月数须为 1 到 600 的整数")
    : [saving, extra].some((v) => v !== null && !Number.isFinite(v)) ? t("Enter valid amounts", "请输入有效金额")
      : extra !== null && extra < 0 ? t("Extra saving can't be negative", "额外储蓄不能为负数")
        : reduce !== null && (!Number.isFinite(reduce) || reduce < 0 || reduce > 100) ? t("Reduction must be 0–100%", "削减比例须为 0–100%")
          : reduce && !f.category_id ? t("Choose a category to reduce", "请选择要削减的分类")
            : null;
  const body = useMemo(() => {
    const b: Record<string, unknown> = { months };
    if (f.goal_id) b.goal_id = Number(f.goal_id);
    if (saving !== null) b.monthly_saving = saving;
    if (extra !== null) b.extra = extra;
    if (f.category_id) b.category_id = Number(f.category_id);
    if (reduce !== null) b.reduce_pct = reduce;
    return b;
  }, [f, months, saving, extra, reduce]);
  const bodyKey = JSON.stringify(body);

  const run = useMutation({
    mutationFn: () => api.post<WhatIf>("/api/goals/what-if", body),
    onSuccess: (data) => setRes({ body: bodyKey, data, goal: goals.find((g) => String(g.id) === f.goal_id) || null }),
    onError: (e) => toast.error(errMsg(e)),
  });
  const stale = !!res && res.body !== bodyKey;
  const goalOpts: Option[] = goals.map((g) => ({ value: String(g.id), label: g.name }));

  const basisText = (b: string) => {
    const m = /over (\d+) complete month/.exec(b);
    if (m) return t(`your average net savings over the last ${m[1]} complete month${m[1] === "1" ? "" : "s"}`, `最近 ${m[1]} 个完整月份的平均月净储蓄`);
    if (b === "your input") return t("the monthly savings you entered", "您输入的月储蓄额");
    return b;
  };

  const d = res?.data;
  const mtt = d?.months_to_target;
  const eta = mtt !== null && mtt !== undefined ? isoDate(addMonths(new Date(), mtt)) : null;

  return (
    <Card className="mt-6 min-w-0">
      <CardHeader icon={<Calculator className="size-4 text-fg-3" />} title={t("What if I save more?", "如果我多存一些？")}
        subtitle={t("Model extra saving or spending cuts. A projection only — it doesn't change your goals.", "模拟额外储蓄或削减支出。仅为测算 — 不会修改您的目标。")} />
      <CardBody>
        <div className="grid gap-5 lg:grid-cols-[minmax(0,5fr)_minmax(0,6fr)]">
          <form className="grid content-start gap-3 sm:grid-cols-2" autoComplete="off" onSubmit={(e) => { e.preventDefault(); if (!error) run.mutate(); }}>
            <Field label={t("Goal (optional)", "目标（可选）")}>
              <Select value={f.goal_id} onChange={(v) => set("goal_id", v)} options={goalOpts} allowEmpty emptyLabel={t("No goal — project savings only", "不选 — 仅测算储蓄")} ariaLabel={t("Goal", "目标")} />
            </Field>
            <Field label={t("Over how many months", "测算月数")}>
              <Input type="number" inputMode="numeric" min={1} max={600} step={1} value={f.months} onChange={(e) => set("months", e.target.value)} />
            </Field>
            <Field label={t("Monthly savings now (SGD)", "当前每月储蓄（SGD）")} hint={t("Leave empty to use your recent average", "留空则使用近期平均值")}>
              <Input type="number" inputMode="decimal" step="0.01" value={f.monthly_saving} onChange={(e) => set("monthly_saving", e.target.value)} placeholder={t("Recent average", "近期平均")} />
            </Field>
            <Field label={t("Extra per month (SGD)", "每月额外储蓄（SGD）")}>
              <Input type="number" inputMode="decimal" min={0} step="0.01" value={f.extra} onChange={(e) => set("extra", e.target.value)} placeholder="0" />
            </Field>
            <Field label={t("Cut spending on", "削减支出分类")} hint={t("Uses your average over the last 3 months", "基于最近 3 个月的平均支出")}>
              <Combobox value={f.category_id} onChange={(v: string) => setF((x) => (v === x.category_id ? { ...x, category_id: "", reduce_pct: "" } : { ...x, category_id: v }))} options={catOpts}
                placeholder={t("No category", "不选择")} ariaLabel={t("Category to reduce", "要削减的分类")} />
            </Field>
            <Field label={t("Cut by (%)", "削减比例（%）")}>
              <Input type="number" inputMode="decimal" min={0} max={100} step="1" value={f.reduce_pct} onChange={(e) => set("reduce_pct", e.target.value)} placeholder="0" disabled={!f.category_id} />
            </Field>
            <div className="flex flex-wrap items-center justify-between gap-2 sm:col-span-2">
              <span className="text-xs text-fg-3">{error || (stale ? t("Inputs changed — project again to update.", "输入已更改 — 请重新测算。") : "")}</span>
              <Button type="submit" variant="primary" loading={run.isPending} disabled={!!error}><Calculator />{t("Project", "测算")}</Button>
            </div>
          </form>

          <div className={cn("min-w-0 rounded-lg border border-border bg-surface-2 p-4", stale && "opacity-60")}>
            {!d ? (
              <EmptyState compact icon={<Calculator />} title={t("See the effect of a change", "查看调整的效果")}
                body={t("Pick a goal, add an extra monthly amount or a spending cut, then press Project.", "选择目标，填写每月额外储蓄或削减支出，然后点击“测算”。")} />
            ) : (
              <div className="space-y-4">
                <div>
                  <div className="text-[12.5px] font-medium text-fg-3">{t("Monthly savings in this scenario", "此情景下每月储蓄")}</div>
                  <Money minor={d.monthly_savings_minor} className={cn("text-[24px] font-semibold leading-8 tracking-[-0.02em]", d.monthly_savings_minor < 0 && "text-negative")} />
                  <div className="mt-1 divide-y divide-border text-[12.5px]">
                    <StatRow label={t("Starting point", "基础储蓄")} value={<Money minor={d.assumptions.base_monthly_savings_minor} />} />
                    {d.assumptions.extra_monthly_minor ? <StatRow label={t("Extra saving", "额外储蓄")} value={<Money minor={d.assumptions.extra_monthly_minor} sign="always" />} /> : null}
                    {d.assumptions.category_reduction_minor ? <StatRow label={t("Spending cut", "削减支出")} value={<Money minor={d.assumptions.category_reduction_minor} sign="always" />} /> : null}
                  </div>
                  <p className="mt-1 text-[11.5px] text-fg-3">{t("Starting point is ", "基础储蓄为")}{basisText(d.basis)}{lang === "en" ? "." : "。"}</p>
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="rounded-md border border-border bg-surface px-3 py-2">
                    <div className="text-[11.5px] font-medium text-fg-3">{t(`Saved over ${d.assumptions.months} months`, `${d.assumptions.months} 个月累计储蓄`)}</div>
                    <Money minor={d.total_over_period_minor} className="text-[16px] font-semibold" />
                    <div className="text-[11.5px] text-fg-3">
                      {t("vs", "对比")} <Money minor={d.baseline_over_period_minor} /> {t("without changes", "（不调整）")}
                      {d.total_over_period_minor !== d.baseline_over_period_minor && (
                        <span className="ml-1 font-medium text-positive"><Money minor={d.total_over_period_minor - d.baseline_over_period_minor} sign="always" /></span>
                      )}
                    </div>
                  </div>
                  <div className="rounded-md border border-border bg-surface px-3 py-2">
                    <div className="text-[11.5px] font-medium text-fg-3">{res?.goal ? t(`Time to reach “${res.goal.name}”`, `达成“${res.goal.name}”所需时间`) : t("Time to target", "达成时间")}</div>
                    {!res?.goal ? (
                      <div className="text-[13px] text-fg-3">{t("Choose a goal to see this", "选择目标后显示")}</div>
                    ) : mtt === null || mtt === undefined ? (
                      <div className="text-[13px] font-medium text-warning">{t("Not reachable at this saving rate", "按此储蓄速度无法达成")}</div>
                    ) : mtt === 0 ? (
                      <div className="text-[16px] font-semibold text-positive">{t("Already reached", "已达成")}</div>
                    ) : (
                      <>
                        <div className="text-[16px] font-semibold"><span className="num">{mtt}</span> {t(mtt === 1 ? "month" : "months", "个月")}</div>
                        <div className="text-[11.5px] text-fg-3">
                          {t("around", "约")} {fmtMonth(eta!.slice(0, 7), lang)}
                          {res.goal.target_date && (
                            eta!.slice(0, 7) <= res.goal.target_date.slice(0, 7)
                              ? <span className="ml-1 text-positive">· {t("by the target date", "早于目标日期")}</span>
                              : <span className="ml-1 text-warning">· {t(`after the target (${fmtMonth(res.goal.target_date.slice(0, 7), "en")})`, `晚于目标（${fmtMonth(res.goal.target_date.slice(0, 7), "zh")}）`)}</span>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                </div>
                <p className="flex items-start gap-1.5 text-[11.5px] text-fg-3">
                  <Wallet className="mt-px size-3.5 shrink-0" />
                  {t("Assumes the same saving every month, with no investment returns or inflation. This is arithmetic, not financial advice.", "假设每月储蓄相同，不计投资回报或通胀。仅为算术测算，并非理财建议。")}
                </p>
              </div>
            )}
          </div>
        </div>
      </CardBody>
    </Card>
  );
}
