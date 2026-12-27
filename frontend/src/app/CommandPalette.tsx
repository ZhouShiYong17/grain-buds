/* Global search (Ctrl+K): jump to pages, search transactions/merchants, quick actions. */
import { useQuery } from "@tanstack/react-query";
import { Command } from "cmdk";
import { Dialog as D } from "radix-ui";
import { ArrowLeftRight, Bot, Moon, Store, Sun, Upload } from "lucide-react";
import { useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { Money } from "@/components/common";
import { api } from "@/lib/api";
import { fmtDate } from "@/lib/format";
import { useApp, useT } from "@/lib/store";
import { ALL_NAV } from "./nav";

export function CommandPalette({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const [q, setQ] = useState("");
  const [debounced, setDebounced] = useState("");
  const nav = useNavigate();
  const { lang, setTheme, resolvedTheme } = useApp();
  const t = useT();
  useEffect(() => {
    const id = setTimeout(() => setDebounced(q.trim()), 200);
    return () => clearTimeout(id);
  }, [q]);
  useEffect(() => { if (!open) setQ(""); }, [open]);
  const txns = useQuery({
    queryKey: ["palette-txns", debounced],
    queryFn: () => api.get("/api/transactions", { q: debounced, page_size: 8 }),
    enabled: open && debounced.length >= 2,
  });
  const merchants = useQuery({
    queryKey: ["palette-merchants", debounced],
    queryFn: () => api.get<any[]>("/api/merchants", { q: debounced, limit: 5 }),
    enabled: open && debounced.length >= 2,
  });
  const go = (path: string) => {
    onOpenChange(false);
    nav(path);
  };
  const item = "flex cursor-default items-center gap-2.5 rounded-md px-2.5 py-2 text-[13px] text-fg data-[selected=true]:bg-surface-3 [&_svg]:size-4 [&_svg]:text-fg-3";
  return (
    <D.Root open={open} onOpenChange={onOpenChange}>
      <D.Portal>
        <D.Overlay className="anim-fade fixed inset-0 z-50 bg-black/25 backdrop-blur-[4px]" />
        <D.Content className="anim-pop fixed left-1/2 top-[12vh] z-50 w-[calc(100vw-24px)] max-w-[620px] -translate-x-1/2 overflow-hidden rounded-[20px] glass-pop">
          <D.Title className="sr-only">{t("Search", "搜索")}</D.Title>
          <D.Description className="sr-only">{t("Search pages and transactions", "搜索页面和交易")}</D.Description>
          <Command shouldFilter={false} label="Global search">
            <Command.Input value={q} onValueChange={setQ} autoFocus placeholder={t("Search transactions, merchants, pages…", "搜索交易、商户、页面…")}
              className="h-12 w-full border-b border-border bg-transparent px-4 text-[14px] text-fg outline-none placeholder:text-fg-3" />
            <Command.List className="max-h-[420px] overflow-y-auto p-1.5">
              <Command.Empty className="px-3 py-6 text-center text-[13px] text-fg-3">{t("No results", "无结果")}</Command.Empty>
              {debounced.length >= 2 && (txns.data?.rows?.length ?? 0) > 0 && (
                <Command.Group heading={t("Transactions", "交易")} className="[&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-[11px] [&_[cmdk-group-heading]]:font-semibold   [&_[cmdk-group-heading]]:text-fg-3">
                  {txns.data.rows.map((r: any) => (
                    <Command.Item key={r.id} value={`txn-${r.id}`} className={item} onSelect={() => go(`/transactions?id=${r.id}`)}>
                      <ArrowLeftRight />
                      <span className="min-w-0 flex-1 truncate">{r.merchant || r.description}</span>
                      <span className="shrink-0 text-xs text-fg-3">{fmtDate(r.date, lang)}</span>
                      <Money minor={r.amount_minor} currency={r.currency} tone="auto" className="w-24 shrink-0 text-right" />
                    </Command.Item>
                  ))}
                  <Command.Item value="txn-all" className={item} onSelect={() => go(`/transactions?q=${encodeURIComponent(debounced)}`)}>
                    <ArrowLeftRight /><span>{t(`All transactions matching “${debounced}”`, `所有匹配“${debounced}”的交易`)}</span>
                  </Command.Item>
                </Command.Group>
              )}
              {debounced.length >= 2 && (merchants.data?.length ?? 0) > 0 && (
                <Command.Group heading={t("Merchants", "商户")} className="[&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-[11px] [&_[cmdk-group-heading]]:font-semibold   [&_[cmdk-group-heading]]:text-fg-3">
                  {merchants.data!.map((m: any) => (
                    <Command.Item key={m.id} value={`m-${m.id}`} className={item} onSelect={() => go(`/transactions?merchant_id=${m.id}`)}>
                      <Store /><span className="flex-1 truncate">{m.name}</span><span className="text-xs text-fg-3 num">{m.transactions}</span>
                    </Command.Item>
                  ))}
                </Command.Group>
              )}
              <Command.Group heading={t("Pages", "页面")} className="[&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-[11px] [&_[cmdk-group-heading]]:font-semibold   [&_[cmdk-group-heading]]:text-fg-3">
                {ALL_NAV.filter((n) => !q || `${n.en} ${n.zh} ${n.keywords || ""}`.toLowerCase().includes(q.toLowerCase())).map((n) => (
                  <Command.Item key={n.path} value={`page-${n.path}`} className={item} onSelect={() => go(n.path)}>
                    <n.icon /><span>{lang === "zh" ? n.zh : n.en}</span>
                    <span className="ml-auto text-xs text-fg-3">{lang === "zh" ? n.group.zh : n.group.en}</span>
                  </Command.Item>
                ))}
              </Command.Group>
              {!q && (
                <Command.Group heading={t("Actions", "操作")} className="[&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-[11px] [&_[cmdk-group-heading]]:font-semibold   [&_[cmdk-group-heading]]:text-fg-3">
                  <Command.Item value="act-import" className={item} onSelect={() => go("/import")}><Upload />{t("Import statements", "导入账单")}</Command.Item>
                  <Command.Item value="act-ask" className={item} onSelect={() => go("/assistant")}><Bot />{t("Ask the assistant", "询问助手")}</Command.Item>
                  <Command.Item value="act-theme" className={item} onSelect={() => { setTheme(resolvedTheme === "dark" ? "light" : "dark"); onOpenChange(false); }}>
                    {resolvedTheme === "dark" ? <Sun /> : <Moon />}{t("Toggle dark mode", "切换深色模式")}
                  </Command.Item>
                </Command.Group>
              )}
            </Command.List>
          </Command>
        </D.Content>
      </D.Portal>
    </D.Root>
  );
}
