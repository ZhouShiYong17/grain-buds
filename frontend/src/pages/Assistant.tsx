/* Financial assistant: questions answered by read-only, deterministic calculations; optional AI wording is verified. */
import { useMutation, useQuery } from "@tanstack/react-query";
import { ArrowRight, Bot, Calculator, Copy, Download, MessageSquarePlus, SendHorizontal, Sparkles, Trash2 } from "lucide-react";
import { Fragment, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { toast } from "sonner";
import { CoverageNote, ErrorState, LoadingBlock, Money, PageHeader } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/controls";
import { Badge, Card, Dot, Skeleton, Textarea } from "@/components/ui/core";
import { useConfirm } from "@/components/ui/overlays";
import { api, qs } from "@/lib/api";
import { fmtDate, fmtDateTime } from "@/lib/format";
import { useApp, useT } from "@/lib/store";
import { cn } from "@/lib/utils";

const COL: Record<string, [string, string]> = {
  name: ["Name", "名称"], frequency: ["Frequency", "频率"], typical_amount_minor: ["Typical amount", "典型金额"],
  next_expected_date: ["Next expected", "下次预计"], spent_minor: ["Spent", "已支出"], available_minor: ["Available", "可用"], status: ["Status", "状态"],
};
const VAL: Record<string, [string, string]> = {
  on_track: ["On track", "正常"], approaching_limit: ["Approaching limit", "接近上限"], likely_to_exceed: ["Likely to exceed", "可能超支"], exceeded: ["Exceeded", "已超支"],
  weekly: ["Weekly", "每周"], fortnightly: ["Fortnightly", "每两周"], monthly: ["Monthly", "每月"], quarterly: ["Quarterly", "每季度"], semiannual: ["Half-yearly", "每半年"], annual: ["Yearly", "每年"],
};

const plain = (s: string) => s.replace(/\*\*(.+?)\*\*/g, "$1");

function Rich({ text }: { text: string }) {
  const parts = text.split(/(\*\*[^*]+\*\*)/g);
  return <>{parts.map((p, i) => (p.startsWith("**") && p.endsWith("**") ? <strong key={i} className="font-semibold text-fg">{p.slice(2, -2)}</strong> : <Fragment key={i}>{p}</Fragment>))}</>;
}

export default function Assistant() {
  const t = useT();
  const { lang } = useApp();
  const confirm = useConfirm();
  const [id, setId] = useState("");
  const [question, setQuestion] = useState("");
  const [pendingQ, setPendingQ] = useState("");
  const [useAi, setUseAi] = useState(true);
  const list = useQuery({ queryKey: ["assistant-conversations"], queryFn: () => api.get<any[]>("/api/assistant/conversations") });
  const messages = useQuery({ queryKey: ["assistant-messages", id], queryFn: () => api.get<any[]>(`/api/assistant/conversations/${id}`), enabled: !!id });
  const suggestions = useQuery({ queryKey: ["assistant-suggestions", lang], queryFn: () => api.get<string[]>("/api/assistant/suggestions", { lang }), staleTime: 300_000 });
  const providers = useQuery({ queryKey: ["ai-providers"], queryFn: () => api.get("/api/ai/providers"), staleTime: 60_000 });
  const aiTask = (providers.data?.tasks || []).find((x: any) => x.key === "assistant" && x.provider !== "none");
  const aiName = aiTask ? (providers.data?.providers || []).find((p: any) => p.id === aiTask.provider)?.name || aiTask.provider : null;

  const ask = useMutation({
    mutationFn: (q: string) => api.post<any>("/api/assistant/ask", { question: q, conversation_id: id ? Number(id) : null, use_ai: useAi && !!aiTask }),
    onMutate: (q) => { setPendingQ(q); setQuestion(""); },
    onSuccess: async (r) => {
      const next = String(r.conversation_id);
      // A new conversation loads via the new query key. Refetching here would request the previous ID.
      if (next !== id) setId(next);
      await Promise.all([next === id ? messages.refetch() : undefined, list.refetch()]);
    },
    onError: (e: any, q) => { toast.error(e.message); setQuestion(q); },
    onSettled: () => setPendingQ(""),
  });
  const del = useMutation({
    mutationFn: (cid: string | null) => (cid ? api.del(`/api/assistant/conversations/${cid}`) : api.del("/api/assistant/conversations")),
    onSuccess: (_r, cid) => { if (!cid || cid === id) setId(""); void list.refetch(); toast.success(cid ? t("Conversation deleted", "对话已删除") : t("History cleared", "历史已清除")); },
    onError: (e: any) => toast.error(e.message),
  });

  const rows = id ? messages.data || [] : [];
  const latest = [...rows].reverse().find((m) => m.role === "assistant")?.data;
  const chips: string[] = (latest?.suggestions?.length ? latest.suggestions : suggestions.data) || [];
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => { end.current?.scrollIntoView({ block: "end", behavior: "smooth" }); }, [rows.length, pendingQ]);
  const submit = (q: string) => { const v = q.trim(); if (v && !ask.isPending) ask.mutate(v); };
  const removeOne = async (cid: string) => { if (await confirm({ title: t("Delete this conversation?", "删除此对话？"), body: t("The questions and answers in it are removed from this computer.", "其中的问答将从本机删除。"), danger: true, confirmLabel: t("Delete", "删除"), cancelLabel: t("Cancel", "取消") })) del.mutate(cid); };
  const clearAll = async () => { if (await confirm({ title: t("Clear all conversations?", "清除全部对话？"), body: t(`All ${list.data?.length ?? 0} conversations are permanently removed. This cannot be undone.`, `全部 ${list.data?.length ?? 0} 个对话将被永久删除，且无法撤销。`), danger: true, confirmLabel: t("Clear all", "全部清除"), cancelLabel: t("Cancel", "取消") })) del.mutate(null); };

  return (
    <div>
      <PageHeader title={t("Financial assistant", "财务助手")}
        subtitle={t("Ask in plain English or Chinese. Every figure is calculated on this computer from your ledger; the assistant can only read, never change, your data.", "可用中文或英文提问。所有数字均由本机根据账本计算；助手只能读取，不能修改您的数据。")}
        actions={<Button variant="outline" disabled={ask.isPending} onClick={() => { setId(""); setQuestion(""); }}><MessageSquarePlus />{t("New conversation", "新对话")}</Button>} />

      <div className="grid gap-4 lg:grid-cols-[250px_minmax(0,1fr)]">
        <aside className="hidden lg:block">
          <Card className="sticky top-4">
            <div className="flex items-center justify-between px-3 pb-1 pt-3">
              <span className="text-[12px] font-semibold text-fg-3">{t("History", "历史")}</span>
              {!!list.data?.length && <Button size="xs" variant="ghost" onClick={clearAll} disabled={del.isPending}>{t("Clear all", "全部清除")}</Button>}
            </div>
            {list.isLoading ? <div className="space-y-2 p-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-8" />)}</div> : !list.data?.length ? (
              <p className="px-3 pb-4 pt-1 text-[12.5px] text-fg-3">{t("Your conversations appear here.", "您的对话会显示在这里。")}</p>
            ) : (
              <ul className="max-h-[calc(100vh-220px)] overflow-y-auto px-1.5 pb-2">
                {list.data.map((c) => (
                  <li key={c.id} className="group relative">
                    <button onClick={() => setId(String(c.id))} className={cn("w-full rounded-md px-2 py-1.5 pr-8 text-left", String(c.id) === id ? "bg-primary-soft text-primary-soft-fg" : "hover:bg-surface-2")}>
                      <span className="sensitive block truncate text-[13px]">{c.title}</span>
                      <span className="block text-[11px] text-fg-3">{fmtDateTime(c.updated_at, lang)}</span>
                    </button>
                    <button aria-label={t("Delete conversation", "删除对话")} onClick={() => removeOne(String(c.id))}
                      className="absolute right-1.5 top-2 rounded p-1 text-fg-3 opacity-0 hover:bg-surface-3 hover:text-danger focus:opacity-100 group-hover:opacity-100">
                      <Trash2 className="size-3.5" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </aside>

        <section className="min-w-0">
          {!!list.data?.length && (
            <div className="mb-3 flex gap-2 lg:hidden">
              <Select className="min-w-0 flex-1" value={id} onChange={setId} allowEmpty emptyLabel={t("New conversation", "新对话")}
                options={list.data.map((c) => ({ value: String(c.id), label: c.title }))} ariaLabel={t("Conversation history", "对话历史")} />
              {id && <Button variant="outline" size="icon" aria-label={t("Delete conversation", "删除对话")} onClick={() => removeOne(id)}><Trash2 /></Button>}
            </div>
          )}

          <div className="max-w-[920px] space-y-4">
            {!id && !pendingQ ? (
              <Card className="px-5 py-6">
                <div className="flex items-start gap-3">
                  <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary-soft text-primary"><Bot className="size-5" /></span>
                  <div className="min-w-0">
                    <p className="text-[15px] font-semibold">{t("What would you like to know?", "您想了解什么？")}</p>
                    <p className="mt-1 text-[13px] leading-relaxed text-fg-2">{t("Include a period for precise answers, e.g. “in November”, “last three months”, “this year”. Comparisons work too: “food in November compared with October”.", "注明期间可获得更准确的答案，如“11月”、“过去三个月”、“今年”。也支持比较：“11月和10月相比餐饮花了多少”。")}</p>
                  </div>
                </div>
                <div className="mt-4 grid gap-2 sm:grid-cols-2">
                  {(suggestions.data || []).slice(0, 8).map((s) => (
                    <button key={s} onClick={() => submit(s)} className="rounded-md border border-border px-3 py-2 text-left text-[13px] text-fg-2 hover:border-primary hover:bg-primary-soft hover:text-primary-soft-fg">{s}</button>
                  ))}
                </div>
              </Card>
            ) : messages.error ? <Card><ErrorState error={messages.error} onRetry={() => messages.refetch()} /></Card> : messages.isLoading && id ? <LoadingBlock h={240} /> : (
              rows.map((m) => (m.role === "user" ? <UserBubble key={m.id} text={m.content} /> : <Answer key={m.id} m={m} />))
            )}
            {pendingQ && (
              <>
                <UserBubble text={pendingQ} />
                <Card className="space-y-2 px-4 py-3">
                  <p className="flex items-center gap-2 text-[12.5px] text-fg-3"><Calculator className="size-4 animate-pulse" />{t("Calculating from your ledger…", "正在根据账本计算…")}</p>
                  <Skeleton className="h-4 w-3/4" /><Skeleton className="h-4 w-1/2" />
                </Card>
              </>
            )}
            <div ref={end} />

            <Card className="sticky bottom-3 z-10 p-3 shadow-[0_6px_24px_-12px_rgba(0,0,0,0.25)]">
              {(id || pendingQ) && chips.length > 0 && (
                <div className="mb-2 flex flex-wrap gap-1.5">
                  {chips.slice(0, 4).map((s) => <button key={s} disabled={ask.isPending} onClick={() => submit(s)} className="rounded-full border border-border px-2.5 py-0.5 text-[12px] text-fg-2 hover:border-primary hover:text-primary disabled:opacity-50">{s}</button>)}
                </div>
              )}
              <form className="flex items-end gap-2" onSubmit={(e) => { e.preventDefault(); submit(question); }}>
                <Textarea aria-label={t("Question", "问题")} rows={1} value={question} maxLength={1000} disabled={ask.isPending}
                  placeholder={t("e.g. How much did I spend on food last month?", "例如：我上个月在餐饮上花了多少？")}
                  className="sensitive max-h-32 min-h-[38px] flex-1 resize-none py-2"
                  onChange={(e) => setQuestion(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); submit(question); } }} />
                <Button variant="primary" loading={ask.isPending} disabled={!question.trim()} aria-label={t("Ask", "提问")}><SendHorizontal />{t("Ask", "提问")}</Button>
              </form>
              <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-fg-3">
                {aiTask ? (
                  <label className="flex cursor-pointer items-center gap-2">
                    <input type="checkbox" checked={useAi} onChange={(e) => setUseAi(e.target.checked)} className="accent-[var(--primary)]" />
                    {t(`Let ${aiName} reword the answer (only the calculated answer is sent; numbers are checked)`, `由 ${aiName} 润色回答（仅发送计算结果；数字会被核对）`)}
                  </label>
                ) : (
                  <span className="flex items-center gap-1.5"><Calculator className="size-3.5" />{t("Answers are calculated on this computer.", "回答均在本机计算。")} <Link to="/settings/ai" className="text-primary hover:underline">{t("AI wording is off", "AI 润色未启用")}</Link></span>
                )}
                <span className="ml-auto hidden sm:inline">{t("Enter to send · Shift+Enter for a new line", "Enter 发送 · Shift+Enter 换行")}</span>
              </div>
            </Card>
          </div>
        </section>
      </div>
    </div>
  );
}

function UserBubble({ text }: { text: string }) {
  return <div className="flex justify-end"><p className="sensitive max-w-[85%] whitespace-pre-wrap break-words rounded-lg rounded-br-sm bg-primary px-3.5 py-2 text-[13.5px] text-primary-fg">{text}</p></div>;
}

function Answer({ m }: { m: any }) {
  const t = useT();
  const { lang } = useApp();
  const d = m.data || {};
  const c = d.context;
  const f = d.filters;
  const ai = d.ai;
  const text: string = m.content || "";
  const ledger = c?.start && d.intent ? "/transactions" + qs({
    start: c.start, end: c.end, category_ids: c.category_ids?.length ? c.category_ids.join(",") : undefined,
    merchant_id: c.merchant_ids?.[0], tag_id: c.tag_ids?.[0],
  }) : null;
  const copy = () => navigator.clipboard.writeText(plain(text)).then(() => toast.success(t("Copied", "已复制")), () => toast.error(t("Clipboard unavailable", "无法访问剪贴板")));
  const exportTxt = () => {
    const lines = [plain(text), "", f?.period ? `${t("Period", "期间")}: ${f.period} (${f.start} – ${f.end})` : "", t("Calculated by Finance Manager from your local ledger.", "由财务管理器根据本地账本计算。")];
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([lines.filter(Boolean).join("\n")], { type: "text/plain;charset=utf-8" }));
    a.download = `answer-${m.id}.txt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  };
  return (
    <Card className="min-w-0 px-4 py-3">
      <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
        {ai?.used ? <Badge tone="info"><Sparkles className="size-3" />{t(`Worded by ${ai.provider} · figures verified`, `由 ${ai.provider} 润色 · 数字已核对`)}</Badge>
          : <Badge tone="neutral"><Calculator className="size-3" />{t("Calculated on this computer", "本机计算")}</Badge>}
        {f?.period && d.intent && <span className="text-[11.5px] text-fg-3">{f.period}{f.categories?.length ? ` · ${f.categories.join(", ")}` : ""}{f.merchants?.length ? ` · ${f.merchants.join(", ")}` : ""}</span>}
      </div>
      <p className="sensitive whitespace-pre-wrap break-words text-[14px] leading-relaxed text-fg-2"><Rich text={text} /></p>
      {ai && !ai.used && (ai.error || ai.rejected) && (
        <p className="mt-1.5 text-[12px] text-warning">{ai.rejected ? t("The AI wording was discarded because it changed the figures; this is the calculated answer.", "AI 润色因改变了数字而被舍弃；以下为计算结果。") : t(`AI wording failed (${ai.error}); this is the calculated answer.`, `AI 润色失败（${ai.error}）；以下为计算结果。`)}</p>
      )}
      <CoverageNote cov={d.coverage} className="mt-2" />
      <Visual v={d.visual} />
      <div className="mt-3 flex flex-wrap items-center gap-1 border-t border-border pt-2">
        {ledger && <Link to={ledger} className="mr-auto inline-flex items-center gap-1 text-[12.5px] font-medium text-primary hover:underline">{t("View transactions", "查看交易")}<ArrowRight className="size-3.5" /></Link>}
        <Button size="xs" variant="ghost" onClick={copy}><Copy />{t("Copy", "复制")}</Button>
        <Button size="xs" variant="ghost" onClick={exportTxt}><Download />{t("Export", "导出")}</Button>
        <span className="ml-1 text-[11px] text-fg-3">{fmtDateTime(m.created_at, lang)}</span>
      </div>
    </Card>
  );
}

function Visual({ v }: { v: any }) {
  const t = useT();
  const { lang } = useApp();
  const [all, setAll] = useState(false);
  if (!v) return null;
  if (v.type === "transactions") {
    const rows: any[] = v.rows || [];
    if (!rows.length) return null;
    const shown = all ? rows : rows.slice(0, 6);
    return (
      <div className="mt-3 overflow-x-auto rounded-md border border-border">
        <table className="data-table w-full text-[12.5px]">
          <thead><tr><th className="text-left">{t("Date", "日期")}</th><th className="text-left">{t("Merchant", "商户")}</th><th className="hidden text-left sm:table-cell">{t("Category", "分类")}</th><th className="hidden text-left md:table-cell">{t("Account", "账户")}</th><th className="text-right">{t("Amount", "金额")}</th></tr></thead>
          <tbody>{shown.map((x) => (
            <tr key={x.id}>
              <td className="whitespace-nowrap text-fg-3">{fmtDate(x.date, lang, false)}</td>
              <td className="max-w-[240px]"><Link to={"/transactions" + qs({ ids: x.id, start: x.date, end: x.date })} className="sensitive block truncate hover:text-primary hover:underline">{x.merchant || x.description}</Link></td>
              <td className="hidden sm:table-cell"><span className="inline-flex items-center gap-1.5 text-fg-2">{x.category_color && <Dot color={x.category_color} />}{x.category || "—"}</span></td>
              <td className="hidden max-w-[180px] truncate text-fg-3 md:table-cell">{x.account}</td>
              <td className="text-right"><Money minor={x.amount_minor} currency={x.currency} className="font-medium" /></td>
            </tr>
          ))}</tbody>
        </table>
        {rows.length > 6 && <button onClick={() => setAll(!all)} className="w-full border-t border-border py-1.5 text-[12px] font-medium text-primary hover:bg-surface-2">{all ? t("Show fewer", "收起") : t(`Show all ${rows.length}`, `显示全部 ${rows.length} 笔`)}</button>}
      </div>
    );
  }
  if (v.type === "bar") {
    const rows: any[] = v.rows || [];
    const max = Math.max(1, ...rows.map((r) => Math.abs(r.value_minor)));
    return (
      <ul className="mt-3 space-y-1.5">
        {rows.map((r, i) => (
          <li key={i} className="grid grid-cols-[minmax(0,140px)_1fr_auto] items-center gap-3 text-[12.5px]">
            <span className="truncate text-fg-2">{r.label}</span>
            <span className="h-2 rounded-full bg-surface-3"><span className={cn("block h-2 rounded-full", r.value_minor < 0 ? "bg-positive" : "bg-primary")} style={{ width: `${Math.max(2, (Math.abs(r.value_minor) / max) * 100)}%` }} /></span>
            <Money minor={r.value_minor} className="w-[96px] text-right font-medium" />
          </li>
        ))}
      </ul>
    );
  }
  if (v.type === "waterfall") {
    const steps: any[] = v.steps || [];
    const max = Math.max(1, ...steps.map((s) => Math.abs(s.value_minor)));
    return (
      <div className="mt-3 rounded-md border border-border px-3 py-2 text-[12.5px]">
        <div className="flex justify-between py-1 text-fg-3"><span>{t("Previous period", "上一期间")}</span><Money minor={v.start_minor} /></div>
        {steps.map((s, i) => (
          <div key={i} className="grid grid-cols-[minmax(0,150px)_1fr_auto] items-center gap-3 py-1">
            <span className="truncate">{s.label === "Other categories" ? t("Other categories", "其他类别") : s.label}</span>
            <span className="h-2 rounded-full bg-surface-3"><span className={cn("block h-2 rounded-full", s.value_minor > 0 ? "bg-negative" : "bg-positive")} style={{ width: `${Math.max(2, (Math.abs(s.value_minor) / max) * 100)}%` }} /></span>
            <Money minor={s.value_minor} sign="always" className={cn("w-[96px] text-right font-medium", s.value_minor > 0 ? "text-negative" : "text-positive")} />
          </div>
        ))}
        <div className="mt-1 flex justify-between border-t border-border pt-1.5 font-semibold"><span>{t("This period", "本期间")}</span><Money minor={v.end_minor} /></div>
      </div>
    );
  }
  if (v.type === "table") {
    const cols: string[] = v.columns || [];
    return (
      <div className="mt-3 overflow-x-auto rounded-md border border-border">
        <table className="data-table w-full text-[12.5px]">
          <thead><tr>{cols.map((c) => <th key={c} className={c.endsWith("_minor") ? "text-right" : "text-left"}>{COL[c] ? t(COL[c][0], COL[c][1]) : c.replace("_minor", "").replaceAll("_", " ")}</th>)}</tr></thead>
          <tbody>{(v.rows || []).map((r: any, i: number) => (
            <tr key={i}>{cols.map((c) => (
              <td key={c} className={c.endsWith("_minor") ? "text-right" : ""}>
                {c.endsWith("_minor") ? <Money minor={r[c]} /> : c.endsWith("_date") && r[c] ? fmtDate(r[c], lang) : VAL[r[c]] ? t(VAL[r[c]][0], VAL[r[c]][1]) : r[c] ?? "—"}
              </td>
            ))}</tr>
          ))}</tbody>
        </table>
      </div>
    );
  }
  if (v.type === "list") {
    return (
      <ul className="mt-3 space-y-2">
        {(v.rows || []).map((r: any, i: number) => (
          <li key={i} className="rounded-md border border-border px-3 py-2 text-[12.5px]"><p className="font-medium">{r.title}</p><p className="mt-0.5 text-fg-2">{r.body}</p></li>
        ))}
      </ul>
    );
  }
  return null;
}

