/* AI Settings: optional AI, per-task routing, explicit consent with a preview of exactly what leaves the computer. */
import { SubscriptionPicker } from "@/components/Subscription";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  Activity, Bot, CheckCircle2, Cloud, Eye, Lock, PlugZap, ShieldCheck, Sparkles, XCircle,
} from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { ErrorState, LoadingBlock, PageHeader } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Select, Switch } from "@/components/ui/controls";
import { Badge, Card, CardHeader, Field, Input } from "@/components/ui/core";
import { Dialog, useConfirm } from "@/components/ui/overlays";
import { api } from "@/lib/api";
import { fmtDateTime } from "@/lib/format";
import { useInvalidateAll } from "@/lib/queries";
import { useApp, useT } from "@/lib/store";
import { cn } from "@/lib/utils";

const TASK_TEXT: Record<string, { en: string; zh: string; dataEn: string; dataZh: string }> = {
  classification: { en: "Transaction classification", zh: "交易分类", dataEn: "Only transactions rules and history could not classify: redacted description, in/out, amount range, account type.", dataZh: "仅限规则和历史无法分类的交易：脱敏描述、收支方向、金额范围、账户类型。" },
  document: { en: "PDF extraction", zh: "PDF 解析", dataEn: "Every PDF import and retry sends layout labels, row and page positions and sign markers. The model selects transaction cells. Original values stay on this device.", dataZh: "每次导入或重试 PDF 时，发送版式标签、行号、页码和收支标记。模型识别交易行、日期归属和金额列，原始数值保留在本机。" },
  analysis: { en: "Financial analysis & insights", zh: "财务分析与洞察", dataEn: "Monthly totals, category changes, and transfer matching signals without names or account numbers.", dataZh: "月度汇总、分类变化及转账匹配标记，不含姓名和账号。" },
  assistant: { en: "Financial assistant", zh: "财务助手", dataEn: "Your question and the verified figures used to answer it.", dataZh: "您的问题及用于回答的已核实数据。" },
  reports: { en: "Report commentary", zh: "报告评述", dataEn: "Report totals and category summaries.", dataZh: "报告合计及分类摘要。" },
};

const PROVIDER_ZH: Record<string, { name: string; desc: string; cost: string }> = {
  codex_cli: { name: "OpenAI Codex（ChatGPT 登录）", desc: "通过官方 Codex 命令行工具，使用您的 ChatGPT 订阅额度。", cost: "使用 ChatGPT 套餐的 Codex 额度" },
  claude_cli: { name: "Claude（订阅登录）", desc: "通过本机官方 Claude Code 使用 Claude 订阅。首次登录请运行 claude auth login。", cost: "使用 Claude 订阅额度，请在账户中关闭额外用量以避免超额费用。" },
};

export default function AISettings() {
  const t = useT();
  const { lang } = useApp();
  const refresh = useInvalidateAll();
  const q = useQuery({ queryKey: ["ai-providers"], queryFn: () => api.get("/api/ai/providers") });
  const settings = useQuery({ queryKey: ["settings"], queryFn: () => api.get("/api/settings") });
  const tasks = useMutation({
    mutationFn: (body: Record<string, string>) => api.put("/api/ai/tasks", body),
    onSuccess: () => { toast.success(t("Task routing saved", "任务分配已保存")); void refresh(); },
    onError: (e: any) => toast.error(e.message),
  });
  const aiSettings = useMutation({
    mutationFn: (body: Record<string, unknown>) => api.put("/api/ai/settings", body),
    onSuccess: () => { toast.success(t("Saved", "已保存")); void refresh(); },
    onError: (e: any) => toast.error(e.message),
  });
  const cls = useMutation({
    mutationFn: (body: Record<string, unknown>) => api.put("/api/settings/classification", body),
    onSuccess: () => { toast.success(t("Saved", "已保存")); void refresh(); },
    onError: (e: any) => toast.error(e.message),
  });

  const d = q.data;
  const providers: any[] = d?.providers || [];
  const byId = Object.fromEntries(providers.map((p) => [p.id, p]));
  const pname = (p: any) => (lang === "zh" && PROVIDER_ZH[p.id] ? PROVIDER_ZH[p.id].name : p.name);
  const active = (d?.tasks || []).filter((x: any) => x.provider && x.provider !== "none");

  return (
    <div>
      <PageHeader title={t("AI settings", "AI 设置")}
        subtitle={t("One model handles statement imports, monthly insights, questions and reports. Calculations stay on your device.", "选择一次即可用于账单解析、分类、月度洞察、问答和报告。金额与预算在本机计算。")} />
      {q.error ? <Card><ErrorState error={q.error} onRetry={() => q.refetch()} /></Card> : !d ? <LoadingBlock h={360} /> : (
        <div className="space-y-4">
          <SubscriptionPicker providers={providers} />
          <details className="rounded-xl border border-border bg-surface/60 p-4">
          <summary className="cursor-pointer text-sm font-medium text-primary">{t("Advanced settings · task routing, privacy and thresholds", "高级设置 · 任务分配、隐私与审核阈值")}</summary>
          <div className="mt-4 space-y-4">
          <Card className={cn("flex items-start gap-3 px-4 py-3", active.length ? "border-warning/30 bg-warning-soft/40" : "border-success/30 bg-success-soft/40")}>
            {active.length ? <Cloud className="mt-0.5 size-5 shrink-0 text-warning" /> : <ShieldCheck className="mt-0.5 size-5 shrink-0 text-success" />}
            <div className="min-w-0 text-[13px]">
              <p className="font-semibold text-fg">{active.length ? t("Some tasks use external AI", "部分任务使用外部 AI") : t("No AI is in use — nothing leaves this computer", "未使用 AI — 数据不会离开本机")}</p>
              {active.length > 0 && (
                <ul className="mt-1 space-y-0.5 text-fg-2">
                  {active.map((x: any) => (
                    <li key={x.key}>{lang === "zh" ? TASK_TEXT[x.key]?.zh : TASK_TEXT[x.key]?.en || x.label} → <b>{byId[x.provider] ? pname(byId[x.provider]) : x.provider}</b>{byId[x.provider] && !byId[x.provider].enabled && <span className="text-warning"> ({t("provider off — falls back to rules", "提供方已关闭 — 改用规则")})</span>}</li>
                  ))}
                </ul>
              )}
              <p className="mt-1 text-[12px] text-fg-3">{t("Original PDFs, account numbers, balances, and passwords are never sent to any AI provider.", "原始 PDF、账号、余额、和密码绝不会发送给任何 AI 提供方。")}</p>
            </div>
          </Card>

          <Card>
            <CardHeader title={t("Which AI may help with each task", "各项任务可使用的 AI")} icon={<Sparkles />}
              subtitle={t("Only providers you have enabled and consented to appear here. “No AI” keeps the task fully on this computer.", "此处只列出您已启用并同意的提供方。“不使用 AI”则该任务完全在本机完成。")} />
            <div className="divide-y divide-border">
              {(d.tasks as any[]).map((x) => {
                const tt = TASK_TEXT[x.key];
                const opts = [{ value: "none", label: t("No AI (on this computer)", "不使用 AI（本机）") },
                  ...providers.filter((p) => p.capabilities.includes(x.key) && (p.local || p.external_consent)).map((p) => ({ value: p.id, label: pname(p) + (p.enabled ? "" : t(" (off)", "（已关闭）")) }))];
                if (x.provider !== "none" && !opts.some((o) => o.value === x.provider)) opts.push({ value: x.provider, label: byId[x.provider] ? pname(byId[x.provider]) : x.provider });
                return (
                  <div key={x.key} className="grid gap-2 px-4 py-3 md:grid-cols-[minmax(0,1fr)_280px] md:items-center">
                    <div className="min-w-0">
                      <p className="text-[13.5px] font-medium">{tt ? t(tt.en, tt.zh) : x.label}</p>
                      <p className="mt-0.5 text-[12px] text-fg-3">{t("If external: ", "若使用外部 AI：")}{tt ? t(tt.dataEn, tt.dataZh) : ""}</p>
                    </div>
                    <Select size="sm" value={x.provider || "none"} onChange={(v) => tasks.mutate({ [x.key]: v })} options={opts} ariaLabel={tt ? t(tt.en, tt.zh) : x.label} disabled={tasks.isPending} />
                  </div>
                );
              })}
            </div>
          </Card>

          <h2 className="pt-2 text-[13px] font-semibold text-fg-3">{t("Providers", "提供方")}</h2>
          <div className="grid gap-3 xl:grid-cols-2">
            {providers.map((p) => <ProviderCard key={p.id} p={p} />)}
          </div>
          <Card className="flex items-start gap-3 px-4 py-3 text-[12.5px] text-fg-2">
            <Bot className="mt-0.5 size-4 shrink-0 text-fg-3" />
            <p>{t("Sign in with codex login or claude auth login. Disable extra usage and automatic credit purchases in your accounts to stay within your plans. If a request fails, local rules remain available.", "请通过 codex login 或 claude auth login 登录订阅账户。若只使用套餐内额度，请在账户中关闭额外用量和自动充值。请求失败时仍可使用本地规则。")}</p>
          </Card>

          <h2 className="pt-2 text-[13px] font-semibold text-fg-3">{t("Behaviour", "行为")}</h2>
          <div className="grid gap-3 lg:grid-cols-2">
            <Card>
              <CardHeader title={t("AI processing", "AI 处理")} />
              <div className="divide-y divide-border px-4 pb-2 text-[13px]">
                <ToggleRow label={t("Redact before sending externally", "外发前脱敏")} hint={t("Removes names, phone numbers, IDs and account numbers. Strongly recommended.", "移除姓名、电话、证件号和账号。强烈建议开启。")}
                  checked={!!d.settings.external_redaction} onChange={(v) => aiSettings.mutate({ external_redaction: v })} />
                <ToggleRow label={t("Remember AI answers", "缓存 AI 结果")} hint={t("Avoids sending the same merchant twice.", "避免重复发送相同商户。")}
                  checked={!!d.settings.cache_enabled} onChange={(v) => aiSettings.mutate({ cache_enabled: v })} />
                <ToggleRow label={t("Let AI phrase assistant answers", "由 AI 组织助手回答措辞")} hint={t("Figures still come from the app's own calculations.", "数字仍来自应用自身计算。")}
                  checked={!!d.settings.assistant_phrasing} onChange={(v) => aiSettings.mutate({ assistant_phrasing: v })} />
              </div>
            </Card>
            {settings.data?.classification && <ClassificationCard c={settings.data.classification} save={(v) => cls.mutate(v)} busy={cls.isPending} />}
          </div>
        </div>
          </details>
        </div>
      )}
    </div>
  );
}

function ToggleRow({ label, hint, checked, onChange }: { label: string; hint?: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="flex items-center justify-between gap-4 py-2.5">
      <div className="min-w-0"><p className="font-medium">{label}</p>{hint && <p className="text-[12px] text-fg-3">{hint}</p>}</div>
      <Switch checked={checked} onChange={onChange} label={label} />
    </div>
  );
}

function ClassificationCard({ c, save, busy }: { c: any; save: (v: Record<string, unknown>) => void; busy: boolean }) {
  const t = useT();
  const [auto, setAuto] = useState(Math.round((c.auto_accept_threshold ?? 0.85) * 100));
  const [review, setReview] = useState(Math.round((c.review_threshold ?? 0.6) * 100));
  const valid = auto > review && auto <= 100 && review >= 0;
  return (
    <Card>
      <CardHeader title={t("Classification confidence", "分类置信度")} subtitle={t("Applies to rules, history and AI suggestions alike", "适用于规则、历史和 AI 建议")} />
      <div className="space-y-3 px-4 pb-4 text-[13px]">
        <div className="grid grid-cols-2 gap-3">
          <Field label={t("Apply automatically at or above", "自动应用阈值")} hint="%"><Input type="number" min={1} max={100} value={auto} onChange={(e) => setAuto(Number(e.target.value))} /></Field>
          <Field label={t("Ask me below", "低于此值时询问")} hint="%"><Input type="number" min={0} max={99} value={review} onChange={(e) => setReview(Number(e.target.value))} /></Field>
        </div>
        <p className="text-[12px] text-fg-3">{t(`Between ${review}% and ${auto}% the suggestion is applied but marked for a quick check.`, `介于 ${review}% 与 ${auto}% 之间时，会应用建议但标记为需快速核对。`)}</p>
        <label className="flex cursor-pointer items-center justify-between gap-3">
          <span>{t("Ask AI about unknown merchants (if a provider is assigned)", "对未知商户询问 AI（若已分配提供方）")}</span>
          <Switch checked={!!c.ai_enabled_for_unknown} onChange={(v) => save({ ai_enabled_for_unknown: v })} label={t("Ask AI about unknown merchants", "对未知商户询问 AI")} />
        </label>
        <div className="flex items-center justify-end gap-2">
          {!valid && <span className="text-[12px] text-danger">{t("Automatic must be higher than the ask-me level", "自动阈值必须高于询问阈值")}</span>}
          <Button size="sm" variant="primary" loading={busy} disabled={!valid} onClick={() => save({ auto_accept_threshold: auto / 100, review_threshold: review / 100 })}>{t("Save thresholds", "保存阈值")}</Button>
        </div>
      </div>
    </Card>
  );
}

function ProviderCard({ p }: { p: any }) {
  const t = useT();
  const { lang } = useApp();
  const confirm = useConfirm();
  const refresh = useInvalidateAll();
  const [consentOpen, setConsentOpen] = useState(false);
  const [result, setResult] = useState<any>(null);

  const zh = PROVIDER_ZH[p.id];
  const url = `/api/ai/providers/${p.id}`;
  const update = useMutation({
    mutationFn: (body: Record<string, unknown>) => api.put(url, body),
    onSuccess: () => { toast.success(t("Saved", "已保存")); void refresh(); },
    onError: (e: any) => toast.error(e.message),
  });
  const status = useMutation({ mutationFn: () => api.get(url + "/status"), onSuccess: (r) => setResult({ kind: "status", ...r }), onError: (e: any) => toast.error(e.message) });
  const test = useMutation({ mutationFn: () => api.post(url + "/test"), onSuccess: (r) => setResult({ kind: "test", ...r }), onError: (e: any) => toast.error(e.message) });
  const revoke = async () => {
    const ok = await confirm({ title: t(`Stop using ${p.name}?`, `停止使用 ${zh?.name || p.name}？`), body: t("Consent is withdrawn and the provider is switched off. Tasks assigned to it fall back to rules and your reviews.", "将撤回同意并关闭该提供方。分配给它的任务将改用规则和您的审核。"), confirmLabel: t("Withdraw consent", "撤回同意"), danger: true });
    if (ok) update.mutate({ enabled: false, external_consent: false });
  };
  return (
    <Card className="flex min-w-0 flex-col">
      <CardHeader icon={<Cloud />} title={lang === "zh" && zh ? zh.name : p.name}
        subtitle={lang === "zh" && zh ? zh.cost : p.cost_note}
        actions={<Badge tone={p.enabled ? "success" : "neutral"}>{p.enabled ? t("On", "已开启") : t("Off", "已关闭")}</Badge>} />
      <div className="flex-1 space-y-3 px-4 pb-3 text-[13px]">
        <p className="text-fg-2">{lang === "zh" && zh ? zh.desc : p.description}</p>
        {p.limitations && <p className="text-[12px] text-fg-3">{p.limitations}</p>}
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-fg-3">
          <span className="inline-flex items-center gap-1"><Activity className="size-3.5" />{t(`${p.request_count} requests`, `${p.request_count} 次请求`)}{p.avg_latency_ms ? ` · ${(p.avg_latency_ms / 1000).toFixed(1)} s` : ""}</span>
          {p.last_success_at && <span className="inline-flex items-center gap-1"><CheckCircle2 className="size-3.5 text-success" />{fmtDateTime(p.last_success_at, lang)}</span>}
          {p.last_error && <span className="inline-flex min-w-0 items-center gap-1 text-danger"><XCircle className="size-3.5 shrink-0" /><span className="truncate" title={p.last_error}>{p.last_error}</span></span>}
        </div>

        <div className="rounded-md border border-border">
          <div className="flex items-center justify-between gap-3 px-3 py-2.5">
            <div className="min-w-0">
              <p className="font-medium">{t("Consent to send redacted data", "同意发送脱敏数据")}</p>
              <p className="text-[12px] text-fg-3">{p.external_consent ? t("Given — you can withdraw it at any time.", "已同意 — 可随时撤回。") : t("Required before this provider can be used.", "使用该提供方前必须同意。")}</p>
            </div>
            {p.external_consent ? <Button size="sm" variant="outline" onClick={revoke}>{t("Withdraw", "撤回")}</Button> : <Button size="sm" variant="primary" onClick={() => setConsentOpen(true)}><Eye />{t("Review & consent", "查看并同意")}</Button>}
          </div>
          <div className="flex items-center justify-between gap-3 border-t border-border px-3 py-2.5">
            <div className="min-w-0"><p className="font-medium">{t("Enabled", "启用")}</p><p className="text-[12px] text-fg-3">{t("Assign it to tasks above once enabled.", "启用后可在上方分配任务。")}</p></div>
            <Switch checked={!!p.enabled} onChange={(v) => update.mutate({ enabled: v })} disabled={!p.external_consent || update.isPending} label={t("Enable provider", "启用提供方")} />
          </div>
        </div>

      </div>
      <div className="flex flex-wrap items-center gap-2 border-t border-border px-4 py-2.5">
        <Button size="sm" variant="ghost" loading={status.isPending} onClick={() => status.mutate()}><PlugZap />{t("Check connection", "检查连接")}</Button>
        <Button size="sm" variant="ghost" loading={test.isPending} disabled={!p.external_consent} onClick={() => test.mutate()} title={t("Sends one made-up transaction — none of your data", "仅发送一条虚构交易 — 不含您的数据")}><Sparkles />{t("Send synthetic test", "发送虚构测试")}</Button>
        {result && (
          <span className={cn("ml-auto inline-flex min-w-0 items-center gap-1.5 text-[12px]", (result.kind === "test" ? result.ok : result.available) ? "text-success" : "text-danger")} role="status">
            {(result.kind === "test" ? result.ok : result.available) ? <CheckCircle2 className="size-3.5 shrink-0" /> : <XCircle className="size-3.5 shrink-0" />}
            <span className="truncate" title={result.error || result.detail}>
              {result.kind === "test"
                ? result.ok ? t(`Test succeeded in ${(result.latency_ms / 1000).toFixed(1)} s`, `测试成功，用时 ${(result.latency_ms / 1000).toFixed(1)} 秒`) : t(`Test failed: ${result.error || "no valid answer"}`, `测试失败：${(result.error?.includes("subscription limit reached") ? "Claude 订阅额度已用完，请等待额度重置。" : result.error || "无有效回答")}`)
                : result.detail || (result.available ? t("Available", "可用") : t("Not available", "不可用"))}
            </span>
          </span>
        )}
      </div>
      <ConsentDialog p={p} open={consentOpen} onClose={() => setConsentOpen(false)} onAgree={() => { setConsentOpen(false); update.mutate({ external_consent: true }); }} />
    </Card>
  );
}

function ConsentDialog({ p, open, onClose, onAgree }: { p: any; open: boolean; onClose: () => void; onAgree: () => void }) {
  const t = useT();
  const { lang } = useApp();
  const preview = useQuery({ queryKey: ["ai-preview", p.id], queryFn: () => api.get("/api/ai/data-preview", { pid: p.id }), enabled: open });
  const [ack, setAck] = useState(false);
  const zh = PROVIDER_ZH[p.id];
  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) { setAck(false); onClose(); } }} size="lg"
      title={t(`Send redacted data to ${p.name}?`, `向 ${zh?.name || p.name} 发送脱敏数据？`)}
      description={lang === "zh" && zh ? zh.cost : p.cost_note}
      footer={<><Button variant="ghost" onClick={onClose}>{t("Cancel", "取消")}</Button><Button variant="primary" disabled={!ack} onClick={() => { setAck(false); onAgree(); }}><Lock />{t("I agree", "我同意")}</Button></>}>
      {preview.isLoading ? <LoadingBlock h={180} /> : preview.error ? <ErrorState error={preview.error} /> : preview.data && (
        <div className="space-y-3 text-[13px]">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="rounded-md border border-border p-3">
              <p className="mb-1.5 text-[12px] font-semibold text-fg-3">{t("What is sent", "会发送的内容")}</p>
              <ul className="list-disc space-y-0.5 pl-4 text-fg-2">{preview.data.sent.map((s: string) => <li key={s}>{s}</li>)}</ul>
            </div>
            <div className="rounded-md border border-success/30 bg-success-soft/30 p-3">
              <p className="mb-1.5 text-[12px] font-semibold text-success">{t("Never sent", "绝不发送")}</p>
              <ul className="list-disc space-y-0.5 pl-4 text-fg-2">{preview.data.never_sent.map((s: string) => <li key={s}>{s}</li>)}</ul>
            </div>
          </div>
          <div>
            <p className="mb-1 text-[12px] font-semibold text-fg-3">{t("Example — exactly as it would be sent, from your latest transactions", "示例 — 按实际发送格式，取自您最近的交易")}</p>
            {preview.data.sample.length ? (
              <pre className="sensitive max-h-[180px] overflow-auto rounded-md bg-surface-2 p-2.5 font-mono text-[11.5px] leading-relaxed text-fg-2">{preview.data.sample.join("\n")}</pre>
            ) : <p className="text-[12px] text-fg-3">{t("No transactions yet — nothing would be sent until you import statements.", "暂无交易 — 导入账单前不会发送任何内容。")}</p>}
          </div>
          <p className="text-[12px] text-fg-3">{t("Only assigned tasks can use this provider. PDF extraction sends layout labels for every import. You can withdraw consent at any time.", "仅分配给该提供方的任务会调用它。启用 PDF 解析后，每次导入都会发送版式标签。您可随时撤回同意。")}</p>
          <label className="flex cursor-pointer items-start gap-2 rounded-md border border-border p-2.5">
            <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} className="mt-0.5 accent-[var(--primary)]" />
            <span>{t(`I understand this redacted information will be processed by ${p.name} under its terms.`, `我了解这些脱敏信息将由 ${zh?.name || p.name} 按其条款处理。`)}</span>
          </label>
        </div>
      )}
    </Dialog>
  );
}
