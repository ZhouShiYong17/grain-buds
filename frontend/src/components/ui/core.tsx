/* Small presentational primitives: Card, Badge, Input, Textarea, Label, Field, Skeleton, Separator, Kbd, Progress. */
import { cloneElement, isValidElement, useId, forwardRef, type HTMLAttributes, type InputHTMLAttributes, type ReactNode, type TextareaHTMLAttributes } from "react";
import { cn } from "@/lib/utils";

export function Card({ className, ...p }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("glass-card rounded-lg", className)} {...p} />;
}

export function CardHeader({ title, subtitle, actions, className, icon }: {
  title: ReactNode; subtitle?: ReactNode; actions?: ReactNode; className?: string; icon?: ReactNode;
}) {
  return (
    <div className={cn("flex items-start justify-between gap-3 px-5 pt-4 pb-2", className)}>
      <div className="min-w-0">
        <h3 className="flex items-center gap-2 text-[15px] font-semibold tracking-[-0.015em] text-fg">
          {icon}
          <span className="truncate">{title}</span>
        </h3>
        {subtitle && <p className="mt-0.5 text-[12.5px] text-fg-3">{subtitle}</p>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-1">{actions}</div>}
    </div>
  );
}

export function CardBody({ className, ...p }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("px-5 pb-5", className)} {...p} />;
}

const BADGE: Record<string, string> = {
  neutral: "bg-surface-3 text-fg-2",
  primary: "bg-primary-soft text-primary-soft-fg",
  success: "bg-success-soft text-positive",
  warning: "bg-warning-soft text-warning",
  danger: "bg-danger-soft text-danger",
  info: "bg-info-soft text-info",
  outline: "border border-border-strong text-fg-2",
};

export function Badge({ tone = "neutral", className, children, title }: {
  tone?: keyof typeof BADGE | string; className?: string; children: ReactNode; title?: string;
}) {
  return (
    <span title={title} className={cn("inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-[1px] text-[11.5px] font-medium leading-5", BADGE[tone] ?? BADGE.neutral, className)}>
      {children}
    </span>
  );
}

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(({ className, ...p }, ref) => (
  <input
    ref={ref}
    className={cn(
      "field h-9 w-full min-w-0 rounded-[10px] px-3 text-sm text-fg placeholder:text-fg-3 disabled:opacity-60",
      className,
    )}
    {...p}
  />
));
Input.displayName = "Input";

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(({ className, ...p }, ref) => (
  <textarea
    ref={ref}
    className={cn(
      "field w-full rounded-[10px] px-3 py-2 text-sm text-fg placeholder:text-fg-3",
      className,
    )}
    {...p}
  />
));
Textarea.displayName = "Textarea";

export function Label({ className, ...p }: HTMLAttributes<HTMLLabelElement> & { htmlFor?: string }) {
  return <label className={cn("text-[12.5px] font-medium text-fg-2", className)} {...p} />;
}

export function Field({ label, hint, error, children, className, htmlFor }: {
  label?: ReactNode; hint?: ReactNode; error?: ReactNode; children: ReactNode; className?: string; htmlFor?: string;
}) {
  const autoId = useId();
  const control = isValidElement<{id?: string}>(children) &&
    (children.type === Input || children.type === Textarea || children.type === "input" || children.type === "select") ? children : null;
  const id = htmlFor || control?.props.id || (control ? autoId : undefined);
  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      {label && <Label htmlFor={id}>{label}</Label>}
      {control ? cloneElement(control, {id}) : children}
      {error ? <p className="text-xs text-danger">{error}</p> : hint ? <p className="text-xs text-fg-3">{hint}</p> : null}
    </div>
  );
}

export function Skeleton({ className, style }: { className?: string; style?: React.CSSProperties }) {
  return <div className={cn("skeleton", className)} style={style} aria-hidden />;
}

export function Separator({ className, vertical }: { className?: string; vertical?: boolean }) {
  return <div role="separator" className={cn(vertical ? "w-px self-stretch bg-border" : "h-px w-full bg-border", className)} />;
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="rounded-md border border-border bg-surface/70 px-1.5 py-px font-sans text-[10.5px] font-medium text-fg-3">{children}</kbd>;
}

export function ProgressBar({ value, tone = "primary", className, max = 100 }: {
  value: number; tone?: "primary" | "warning" | "danger" | "success" | "neutral"; className?: string; max?: number;
}) {
  const pct = Math.max(0, Math.min(100, (value / (max || 1)) * 100));
  const color = { primary: "bg-primary", warning: "bg-warning", danger: "bg-danger", success: "bg-positive", neutral: "bg-fg-3" }[tone];
  return (
    <div className={cn("h-1.5 w-full overflow-hidden rounded-full bg-[rgb(118_118_128/0.16)]", className)} role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
      <div className={cn("h-full rounded-full transition-[width]", color)} style={{ width: `${pct}%` }} />
    </div>
  );
}

export function Dot({ color, className }: { color?: string | null; className?: string }) {
  return <span className={cn("inline-block size-2 shrink-0 rounded-full", className)} style={{ background: color || "var(--text-3)" }} />;
}
