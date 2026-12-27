/* Shared app-level building blocks: Money, Delta, PageHeader, states, coverage notes, KPI card. */
import { AlertTriangle, ArrowDownRight, ArrowUpRight, Info, Minus, RefreshCw, SearchX } from "lucide-react";
import type { ReactNode } from "react";
import { fmtMoney, fmtPct, type MoneyOpts } from "@/lib/format";
import { useT } from "@/lib/store";
import { cn } from "@/lib/utils";
import { Button } from "./ui/button";
import { Card, Skeleton } from "./ui/core";
import { Tip } from "./ui/overlays";

export function Money({ minor, className, tone, ...opts }: MoneyOpts & {
  minor: number | null | undefined; className?: string; tone?: "auto" | "income" | "expense" | "muted" | "none";
}) {
  const t = tone ?? "none";
  const color =
    t === "auto" ? ((minor ?? 0) > 0 ? "text-positive" : "text-fg")
      : t === "income" ? "text-income" : t === "expense" ? "text-expense" : t === "muted" ? "text-fg-3" : "";
  return <span className={cn("num sensitive whitespace-nowrap", color, className)}>{fmtMoney(minor, opts)}</span>;
}

/** Change indicator. `goodWhen` decides colour: spending down is good, income up is good. */
export function Delta({ cur, prev, goodWhen = "down", className, showAbs = false, currency, label }: {
  cur: number | null | undefined; prev: number | null | undefined; goodWhen?: "up" | "down" | "neutral"; className?: string;
  showAbs?: boolean; currency?: string; label?: ReactNode;
}) {
  const t = useT();
  if (cur === null || cur === undefined || prev === null || prev === undefined) {
    return <span className={cn("text-xs text-fg-3", className)}>{t("No comparison", "无可比数据")}</span>;
  }
  const diff = cur - prev;
  const pct = prev > 0 ? (diff / prev) * 100 : null;
  const dir = diff === 0 ? 0 : diff > 0 ? 1 : -1;
  const good = goodWhen === "neutral" ? null : (dir > 0) === (goodWhen === "up");
  const color = dir === 0 || good === null ? "text-fg-3" : good ? "text-positive" : "text-negative";
  const Icon = dir === 0 ? Minus : dir > 0 ? ArrowUpRight : ArrowDownRight;
  return (
    <span className={cn("inline-flex items-center gap-0.5 whitespace-nowrap text-xs font-medium", color, className)}>
      <Icon className="size-3.5" />
      <span className="num sensitive">
        {pct !== null && Math.abs(pct) < 1000 ? fmtPct(Math.abs(pct), Math.abs(pct) < 10 ? 1 : 0) : fmtMoney(Math.abs(diff), { currency, compact: true })}
        {showAbs && pct !== null && <span className="ml-1 text-fg-3">({fmtMoney(diff, { sign: "always", compact: true, currency })})</span>}
      </span>
      {label && <span className="ml-1 font-normal text-fg-3">{label}</span>}
    </span>
  );
}

export function PageHeader({ title, subtitle, actions, children }: { title: ReactNode; subtitle?: ReactNode; actions?: ReactNode; children?: ReactNode }) {
  return (
    <div className="mb-5 flex flex-col gap-3 md:flex-row md:items-end md:justify-between">
      <div className="min-w-0">
        <h1 className="text-[28px] font-semibold leading-tight tracking-[-0.04em] text-fg md:text-[32px]">{title}</h1>
        {subtitle && <p className="mt-1 text-[13.5px] text-fg-3">{subtitle}</p>}
        {children}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export function EmptyState({ icon, title, body, action, className, compact }: {
  icon?: ReactNode; title: ReactNode; body?: ReactNode; action?: ReactNode; className?: string; compact?: boolean;
}) {
  return (
    <div className={cn("flex flex-col items-center justify-center text-center", compact ? "px-4 py-6" : "px-6 py-12", className)}>
      <div className="mb-3 flex size-11 items-center justify-center rounded-[14px] bg-[rgb(118_118_128/0.12)] text-fg-3 [&_svg]:size-5">{icon ?? <SearchX />}</div>
      <p className="text-sm font-semibold text-fg">{title}</p>
      {body && <p className="mt-1 max-w-[420px] text-[13px] leading-relaxed text-fg-3">{body}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function ErrorState({ error, onRetry, className }: { error: unknown; onRetry?: () => void; className?: string }) {
  const t = useT();
  const msg = error instanceof Error ? error.message : String(error);
  return (
    <div className={cn("flex flex-col items-center justify-center px-6 py-10 text-center", className)} role="alert">
      <div className="mb-3 flex size-11 items-center justify-center rounded-[14px] bg-danger-soft text-danger"><AlertTriangle className="size-5" /></div>
      <p className="text-sm font-semibold text-fg">{t("Something went wrong", "出现错误")}</p>
      <p className="mt-1 max-w-[460px] text-[13px] text-fg-3">{msg}</p>
      {onRetry && <Button className="mt-4" size="sm" onClick={onRetry}><RefreshCw />{t("Try again", "重试")}</Button>}
    </div>
  );
}

export function LoadingCards({ n = 4, h = 96 }: { n?: number; h?: number }) {
  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      {Array.from({ length: n }).map((_, i) => <Skeleton key={i} style={{ height: h }} className="rounded-lg" />)}
    </div>
  );
}

export function LoadingBlock({ h = 240, className }: { h?: number; className?: string }) {
  return <Skeleton className={cn("w-full rounded-lg", className)} style={{ height: h }} />;
}

/** Shown wherever totals may be understated because statements are missing for the period. */
export function CoverageNote({ cov, className }: { cov?: { status: string; message?: string; missing_days?: number; partial_days?: number } | null; className?: string }) {
  const t = useT();
  if (!cov || cov.status === "complete") return null;
  const unknown = cov.status === "unknown";
  if (!unknown && cov.missing_days !== undefined) {
    const m = cov.missing_days || 0;
    const p = cov.partial_days || 0;
    const en = [m ? `${m} day${m === 1 ? "" : "s"} with no statement from any account` : "", p ? `${p} day${p === 1 ? "" : "s"} where some accounts have no statement` : ""].filter(Boolean).join(" and ");
    const zh = [m ? `${m} 天没有任何账户的账单` : "", p ? `${p} 天部分账户缺少账单` : ""].filter(Boolean).join("，");
    cov = { ...cov, message: t(`${en.charAt(0).toUpperCase()}${en.slice(1)}. Totals may be understated until those statements are imported.`, `${zh}。在导入这些账单前，合计可能偏低。`) };
  }
  return (
    <div className={cn("flex items-start gap-2 rounded-[12px] border px-3.5 py-2.5 text-[12.5px]",
      unknown ? "well text-fg-2" : "border-warning/25 bg-warning-soft/80 text-warning", className)} role="status">
      {unknown ? <Info className="mt-px size-4 shrink-0" /> : <AlertTriangle className="mt-px size-4 shrink-0" />}
      <span>
        <b className="font-semibold">{unknown ? t("Coverage unknown", "覆盖情况未知") : t("Incomplete period", "期间数据不完整")}</b>
        {" · "}{cov!.message || t("Some statements for this period have not been imported; totals may be understated.", "此期间部分账单尚未导入，合计可能偏低。")}
      </span>
    </div>
  );
}

export function KpiCard({ label, value, sub, delta, hint, icon, tone, loading, onClick, footnote }: {
  label: ReactNode; value: ReactNode; sub?: ReactNode; delta?: ReactNode; hint?: ReactNode; icon?: ReactNode;
  tone?: "default" | "primary"; loading?: boolean; onClick?: () => void; footnote?: ReactNode;
}) {
  const Comp = onClick ? "button" : "div";
  return (
    <Card className={cn("relative min-w-0 overflow-hidden", onClick && "transition-colors hover:border-border-strong")}>
      <Comp onClick={onClick} className="block w-full px-5 py-4 text-left">
        <div className="flex items-center justify-between gap-2">
          <span className="flex min-w-0 items-center gap-1.5 truncate text-[12.5px] font-medium text-fg-3">
            {icon && <span className="text-fg-3 [&_svg]:size-3.5">{icon}</span>}
            <span className="truncate">{label}</span>
            {hint && <Tip content={hint}><Info className="size-3.5 shrink-0 cursor-help opacity-70" /></Tip>}
          </span>
        </div>
        {loading ? <Skeleton className="mt-2 h-7 w-32" /> : (
          <div className={cn("mt-1.5 truncate text-[24px] font-semibold leading-8 tracking-[-0.035em]", tone === "primary" ? "text-primary" : "text-fg")}>{value}</div>
        )}
        <div className="mt-1 flex min-h-[18px] flex-wrap items-center gap-x-2 gap-y-0.5">
          {delta}
          {sub && <span className="truncate text-xs text-fg-3">{sub}</span>}
        </div>
        {footnote && <div className="mt-1.5 text-[11px] text-fg-3">{footnote}</div>}
      </Comp>
    </Card>
  );
}

export function StatRow({ label, value, className }: { label: ReactNode; value: ReactNode; className?: string }) {
  return (
    <div className={cn("flex items-center justify-between gap-3 py-1.5 text-[13px]", className)}>
      <span className="min-w-0 truncate text-fg-2">{label}</span>
      <span className="shrink-0 font-medium text-fg">{value}</span>
    </div>
  );
}

export function SectionTitle({ children, className, actions }: { children: ReactNode; className?: string; actions?: ReactNode }) {
  return (
    <div className={cn("mb-2.5 mt-7 flex items-center justify-between", className)}>
      <h2 className="text-[17px] font-semibold tracking-[-0.02em] text-fg">{children}</h2>
      {actions}
    </div>
  );
}
