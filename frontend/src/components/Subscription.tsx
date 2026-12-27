import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";
import { ArrowRight, CheckCircle2, ChevronDown, Circle, Loader2, Sparkles, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { useApp, useT } from "@/lib/store";
import { fmtMoney, fmtMonth } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/controls";
import { cn } from "@/lib/utils";

type Provider = { id: string; config: { model?: string }; enabled: boolean; external_consent: boolean;
  tasks: string[]; models?: string[]; last_error_at?: string; last_success_at?: string };
const brand = (id: string) => id === "claude_cli" ? "Claude" : "OpenAI";
const pretty = (model: string) => model.replace(/^gpt-/, "GPT-").replace(/-(astra|luna|terra|sol)$/, x=>x[0]+x[1].toUpperCase()+x.slice(2)).replace(/^([a-z])/, x => x.toUpperCase());
function current(list: Provider[]) {
  const active = list.filter(p => p.enabled && p.external_consent && p.tasks.length);
  return active.find(p => p.tasks.includes("document")) || active[0];
}

export function ModelChip() {
  const t = useT();
  const query = useQuery({ queryKey: ["ai-providers"], queryFn: () => api.get("/api/ai/providers"), staleTime: 30000 });
  const p = current(query.data?.providers || []);
  const name = p ? (p.tasks.length===5 ? "" : p.tasks.includes("document") ? "PDF · " : "AI · ") + brand(p.id) + " · " + pretty(p.config.model || t("Default","默认模型")) : t("Local only","仅本机");
  const label = query.isLoading ? t("Checking…","检查中") : query.error ? t("Check AI","检查 AI") : name;
  return <Link to="/settings/ai" title={label} aria-label={t("AI settings","AI 设置")+" · "+label}
    className="inline-flex h-10 min-w-0 max-w-[215px] shrink-0 items-center gap-1.5 rounded-full border border-primary/20 bg-primary-soft/75 px-3 text-xs font-semibold text-primary-soft-fg transition hover:border-primary focus-visible:ring-2">
    <Sparkles className="size-3.5 shrink-0" /><span className="truncate">{label}</span><ChevronDown className="size-3.5 shrink-0" />
  </Link>;
}

export function SubscriptionPicker({ providers }: { providers: Provider[] }) {
  const t = useT();
  const client = useQueryClient();
  const active = current(providers);
  const [choice, setChoice] = useState(active?.id || "codex_cli");
  const p = providers.find(x => x.id === choice)!;
  const [draft, setDraft] = useState<Record<string,string>>({});
  const options = [...new Set([...(p.models || []), p.config.model].filter(Boolean))] as string[];
  const model = draft[choice] ?? (p.config.model || options[0] || "");
  const [custom, setCustom] = useState(false);
  const save = useMutation({
    mutationFn: () => api.put("/api/ai/subscription", { provider: choice, model, consent: true }),
    onSuccess(data) {
      client.setQueryData(["ai-providers"], data);
      void client.invalidateQueries({queryKey:["settings"]});
      toast.success(t("Subscription verified and applied","订阅验证成功，已应用到全部任务"));
    },
  });
  const on = active?.id === choice && model === active.config.model && active.tasks.length === 5;
  return <section className="rounded-2xl border border-primary/20 bg-gradient-to-br from-primary-soft/85 via-surface to-surface p-5 shadow-card md:p-6">
    <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
      <h2 className="flex items-center gap-2 font-semibold"><Sparkles className="size-5 text-primary" />{t("Choose a subscription","选择订阅")}</h2>
      <span role="status" className="rounded-full border border-border bg-surface/80 px-3 py-1.5 text-xs font-medium text-primary-soft-fg">
        {active ? t("Current","当前使用")+" · "+brand(active.id)+" / "+pretty(active.config.model || t("Default","默认模型"))+
          (active.tasks.length < 5 ? t(" · Partial"," · 部分任务") : "") : t("Local only","仅本机处理")}
      </span>
    </div>
    <div className="grid grid-cols-2 gap-3">
      {providers.map(x => <button type="button" key={x.id} aria-pressed={choice === x.id} disabled={save.isPending}
        onClick={() => {setChoice(x.id);setCustom(false);setDraft(d=>({...d,[x.id]:x.config.model || x.models?.[0] || ""}));save.reset();}}
        className={cn("flex min-h-24 items-center justify-between gap-2 rounded-xl border bg-surface/85 p-3 text-left transition focus-visible:ring-2 md:p-5", choice===x.id ? "border-primary ring-1 ring-primary" : "border-border hover:border-primary/60")}>
        <span><span className="block text-lg font-semibold">{brand(x.id)}</span>
          <span className="text-xs text-fg-2">{x.id==="codex_cli" ? "ChatGPT · Codex" : "Claude Code"}</span></span>
        {choice===x.id ? <CheckCircle2 className="size-5 shrink-0 text-primary" /> : <Circle className="size-5 shrink-0 text-fg-3" />}
      </button>)}
    </div>
    <div className="mt-5 flex flex-wrap items-end gap-3">
      <div className="min-w-0 flex-1 basis-60">
        <div className="mb-2 flex justify-between text-[13px] font-medium">{t("Model","模型")}
          {!!options.length && <button className="text-primary hover:underline" disabled={save.isPending}
            onClick={() => {if(custom) setDraft({...draft,[choice]:options[0]});setCustom(!custom);}}>{custom?t("Use list","从列表选择"):t("Enter model ID","手动填写模型 ID")}</button>}</div>
        {custom || !options.length ? <input aria-label={t("Model ID","模型 ID")} className="h-11 w-full rounded-lg border border-border bg-surface px-3 text-sm" value={model} disabled={save.isPending} onChange={e=>setDraft({...draft,[choice]:e.target.value.trim()})}/> :
          <Select className="h-11 w-full" ariaLabel={t("Model","模型")} options={options.map(x=>({value:x,label:pretty(x)}))} value={model} disabled={save.isPending} onChange={m=>{setDraft({...draft,[choice]:m});save.reset();}}/>}
      </div>
      <Button variant="primary" className="min-h-11 w-full md:w-auto" disabled={!model || save.isPending} onClick={()=>save.mutate()}>
        {save.isPending ? <Loader2 className="animate-spin"/> : <ShieldCheck/>}
        {save.isPending?t("Verifying…","正在验证…"):on?t("Verify again","重新验证"):t("Verify & enable all tasks","验证并启用全部任务")}
      </Button>
    </div>
    {save.error && <p role="alert" className="mt-3 text-sm text-danger">{t("Settings unchanged. ","设置未更改。")}{save.error.message}</p>}
    <p className="mt-4 text-[13px] leading-relaxed text-fg-2">{t("Uses your subscription. Enabling sends PDF layout markers, redacted merchant terms, amount ranges and monthly aggregates to the selected provider. Assistant questions, verified answers and report totals are sent when used. Original PDFs and passwords stay on this device.",
      "使用订阅额度。启用后，所选服务商会收到 PDF 版式标记、脱敏商户词、金额区间与月度汇总。提问和生成报告时，还会发送问题、核算结果或报告合计。PDF 原件和密码保留在本机。")}</p>
  </section>;
}

export function MonthlyBrief({month}:{month:string}) {
  const t = useT();
  const {lang} = useApp();
  const {data:b} = useQuery({queryKey:["brief",month],queryFn:()=>api.get("/api/ai/brief/"+month)});
  if (b?.stale) return <p className="mt-4 text-sm text-fg-2">{t("Ledger changed. The outdated AI briefing is hidden.", "账本数据已变化，已隐藏过期的 AI 月报。")}</p>;
  if (!b?.facts) return null;
  const f=b.facts;
  const links: Record<string,string>={review:t("Review","审核中心"),spending:t("Spending","支出分析"),recurring:t("Recurring","周期支出"),investments:t("Investments","投资"),insights:t("Insights","财务洞察")};
  const focus=b.focus==="spending"?"/analytics/spending":"/"+b.focus;
  return <section className="mt-4 rounded-2xl border border-primary/20 bg-gradient-to-r from-primary-soft/60 to-surface p-5 shadow-card">
    <div className="flex flex-wrap items-center gap-2">
      <Sparkles className="size-4 text-primary"/><h2 className="font-semibold">{fmtMonth(month,lang)} · {t("AI briefing","AI 月报")}</h2>
      <span className="text-xs text-fg-2">{brand(b.provider)} / {pretty(b.model||t("Default","默认模型"))}</span>
      <Link className="ml-auto flex items-center gap-1 text-sm font-medium text-primary" to={focus}>{links[b.focus]}<ArrowRight className="size-4"/></Link>
    </div>
    <p className="sensitive mt-3 max-w-4xl text-sm leading-relaxed">{lang==="zh"?b.zh:b.en}</p>
    <div className="sensitive mt-3 flex flex-wrap gap-x-5 gap-y-2 text-[13px] text-fg-2">
      <span>{t("Transfers & repayments","转账和还款")} · {f.confirmed_transfers+f.card_repayments}</span>
      <Link to="/recurring">{t("Subscriptions","订阅")} · {f.subscriptions} {f.price_rises>0 && t(" · Price rises "," · 涨价 ")+f.price_rises}</Link>
      <Link to="/insights">{t("Unusual / possible duplicates","异常 / 疑似重复")} · {f.unusual} / {f.duplicates}</Link>
      {f.repeated_charges>0 && <Link to="/insights">{t("Repeated charges","重复扣款提醒")} · {f.repeated_charges}</Link>}
      {f.check_matches>0 && <Link to="/review">{t("Check matches","待核对转账")} · {f.check_matches}</Link>}
      {f.investment_sales>0 && <span>{t("Investment sales","投资卖出")} · {fmtMoney(f.investment_sales)}</span>}
    </div>
    {!f.coverage_complete && <p className="mt-2 text-xs text-fg-3">{t("Some statements are missing. Comparison limited to recorded activity.","账单覆盖不完整，仅总结已记录的交易。")}</p>}
  </section>;
}
