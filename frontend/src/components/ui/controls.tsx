/* Form controls: Select, Switch, Checkbox, Segmented, Tabs, SearchInput, MultiSelect. */
import { Checkbox as CB, Select as S, Switch as SW, Tabs as T, ToggleGroup as TG } from "radix-ui";
import { Check, ChevronDown, Search, X } from "lucide-react";
import { useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { useApp } from "@/lib/store";
import { cn } from "@/lib/utils";
import { Popover } from "./overlays";

export interface Option {
  value: string;
  label: ReactNode;
  hint?: ReactNode;
  group?: string;
  color?: string | null;
  disabled?: boolean;
}

const EMPTY = "__none__";

export function Select({ value, onChange, options, placeholder = "Select…", className, size = "md", disabled, allowEmpty, emptyLabel = "—", ariaLabel }: {
  value: string | null | undefined; onChange: (v: string) => void; options: Option[]; placeholder?: string; className?: string;
  size?: "sm" | "md"; disabled?: boolean; allowEmpty?: boolean; emptyLabel?: string; ariaLabel?: string;
}) {
  const { lang } = useApp();
  if (placeholder === "Select…" && lang === "zh") placeholder = "请选择…";
  const groups = useMemo(() => {
    const m = new Map<string, Option[]>();
    for (const o of options) {
      const g = o.group || "";
      if (!m.has(g)) m.set(g, []);
      m.get(g)!.push(o);
    }
    return [...m.entries()];
  }, [options]);
  return (
    <S.Root value={value ? String(value) : allowEmpty ? EMPTY : undefined} onValueChange={(v) => onChange(v === EMPTY ? "" : v)} disabled={disabled}>
      <S.Trigger aria-label={ariaLabel}
        className={cn(
          "field inline-flex w-full min-w-0 items-center justify-between gap-2 rounded-[10px] px-3 text-left text-fg",
          "data-[placeholder]:text-fg-3 disabled:opacity-60",
          size === "sm" ? "h-8 text-[13px]" : "h-9 text-sm", className,
        )}>
        <span className="truncate"><S.Value placeholder={placeholder} /></span>
        <S.Icon><ChevronDown className="size-4 text-fg-3" /></S.Icon>
      </S.Trigger>
      <S.Portal>
        <S.Content position="popper" sideOffset={4} collisionPadding={8}
          className="anim-pop z-[60] max-h-[min(380px,var(--radix-select-content-available-height))] min-w-[var(--radix-select-trigger-width)] overflow-hidden rounded-[14px] glass-pop">
          <S.Viewport className="p-1">
            {allowEmpty && <SelectItem value={EMPTY} label={<span className="text-fg-3">{emptyLabel}</span>} />}
            {groups.map(([g, opts]) => (
              <S.Group key={g || "_"}>
                {g && <S.Label className="px-2 pb-1 pt-2 text-[11.5px] font-semibold text-fg-3">{g}</S.Label>}
                {opts.map((o) => <SelectItem key={o.value} value={o.value} label={o.label} color={o.color} hint={o.hint} disabled={o.disabled} />)}
              </S.Group>
            ))}
          </S.Viewport>
        </S.Content>
      </S.Portal>
    </S.Root>
  );
}

function SelectItem({ value, label, color, hint, disabled }: { value: string; label: ReactNode; color?: string | null; hint?: ReactNode; disabled?: boolean }) {
  return (
    <S.Item value={value} disabled={disabled}
      className="relative flex cursor-default select-none items-center gap-2 rounded-[8px] py-1.5 pl-7 pr-2 text-[13px] text-fg outline-none data-[highlighted]:bg-[rgb(118_118_128/0.14)] data-[disabled]:opacity-40">
      <S.ItemIndicator className="absolute left-2"><Check className="size-3.5 text-primary" /></S.ItemIndicator>
      {color && <span className="size-2 shrink-0 rounded-full" style={{ background: color }} />}
      <S.ItemText>{label}</S.ItemText>
      {hint && <span className="ml-auto pl-3 text-[11px] text-fg-3">{hint}</span>}
    </S.Item>
  );
}

/** Searchable single/multi select for long lists (categories, merchants, accounts). */
export function Combobox({ value, onChange, options, placeholder = "Select…", multiple, className, size = "md", searchPlaceholder = "Search…", emptyText = "No matches", ariaLabel }: {
  value: string | string[] | null | undefined; onChange: (v: any) => void; options: Option[]; placeholder?: string; multiple?: boolean;
  className?: string; size?: "sm" | "md"; searchPlaceholder?: string; emptyText?: string; ariaLabel?: string;
}) {
  const { lang } = useApp();
  if (searchPlaceholder === "Search…" && lang === "zh") searchPlaceholder = "搜索…";
  if (emptyText === "No matches" && lang === "zh") emptyText = "无匹配项";
  if (placeholder === "Select…" && lang === "zh") placeholder = "请选择…";
  const clearText = lang === "zh" ? "清除" : "Clear";
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const vals = multiple ? ((value as string[]) || []) : value ? [String(value)] : [];
  const filtered = options.filter((o) => !q || `${typeof o.label === "string" ? o.label : ""} ${o.group || ""} ${o.hint || ""}`.toLowerCase().includes(q.toLowerCase()));
  const enabled = filtered.filter((o) => !o.disabled);
  const onKey = (e: ReactKeyboardEvent) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const n = enabled.length;
      if (!n) return;
      const next = (active + (e.key === "ArrowDown" ? 1 : -1) + n) % n;
      setActive(next);
      listRef.current?.querySelector(`[data-opt="${CSS.escape(enabled[next].value)}"]`)?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter") {
      e.preventDefault();
      const o = enabled[Math.min(active, enabled.length - 1)];
      if (o) toggle(o.value);
    }
  };
  const selected = options.filter((o) => vals.includes(o.value));
  const label = multiple
    ? selected.length === 0 ? placeholder : selected.length === 1 ? selected[0].label : `${selected.length} selected`
    : selected[0]?.label ?? placeholder;
  const toggle = (v: string) => {
    if (multiple) onChange(vals.includes(v) ? vals.filter((x) => x !== v) : [...vals, v]);
    else {
      onChange(v);
      setOpen(false);
    }
  };
  let lastGroup = "";
  return (
    <Popover open={open} onOpenChange={(o) => { setOpen(o); if (!o) setQ(""); }} className="w-[300px] p-0"
      trigger={
        <button type="button" aria-label={ariaLabel}
          className={cn(
            "field inline-flex w-full min-w-0 items-center justify-between gap-2 rounded-[10px] px-3 text-left text-fg",
            size === "sm" ? "h-8 text-[13px]" : "h-9 text-sm", className,
          )}>
          <span className={cn("flex min-w-0 items-center gap-2 truncate", !selected.length && "text-fg-3")}>
            {!multiple && selected[0]?.color && <span className="size-2 shrink-0 rounded-full" style={{ background: selected[0].color }} />}
            <span className="truncate">{label}</span>
          </span>
          <ChevronDown className="size-4 shrink-0 text-fg-3" />
        </button>
      }>
      <div className="border-b border-border p-2">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-fg-3" />
          <input autoFocus value={q} onChange={(e) => { setQ(e.target.value); setActive(0); }} onKeyDown={onKey} placeholder={searchPlaceholder}
            role="combobox" aria-expanded={open} aria-autocomplete="list"
            className="h-8 w-full rounded-[8px] bg-[rgb(118_118_128/0.12)] pl-7 pr-2 text-[13px] text-fg outline-none placeholder:text-fg-3" />
        </div>
      </div>
      <div ref={listRef} className="max-h-[300px] overflow-y-auto p-1" role="listbox" aria-multiselectable={multiple}>
        {filtered.length === 0 && <p className="px-2 py-3 text-center text-xs text-fg-3">{emptyText}</p>}
        {filtered.map((o) => {
          const head = o.group && o.group !== lastGroup ? o.group : null;
          if (o.group) lastGroup = o.group;
          const on = vals.includes(o.value);
          const isActive = enabled[active]?.value === o.value;
          return (
            <div key={o.value}>
              {head && <div className="px-2 pb-1 pt-2 text-[11.5px] font-semibold text-fg-3">{head}</div>}
              <button type="button" role="option" aria-selected={on} disabled={o.disabled} onClick={() => toggle(o.value)} data-opt={o.value}
                onMouseMove={() => { const i = enabled.indexOf(o); if (i >= 0 && i !== active) setActive(i); }}
                className={cn("flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] text-fg disabled:opacity-40", on && "bg-primary-soft/60", isActive && "bg-surface-3")}>
                <span className={cn("flex size-4 shrink-0 items-center justify-center rounded", multiple && "border border-border-strong", on && multiple && "border-primary bg-primary text-primary-fg")}>
                  {on && <Check className={cn("size-3", !multiple && "text-primary")} />}
                </span>
                {o.color && <span className="size-2 shrink-0 rounded-full" style={{ background: o.color }} />}
                <span className="min-w-0 flex-1 truncate">{o.label}</span>
                {o.hint && <span className="shrink-0 text-[11px] text-fg-3">{o.hint}</span>}
              </button>
            </div>
          );
        })}
      </div>
      {multiple && vals.length > 0 && (
        <div className="flex justify-end border-t border-border p-1.5">
          <button type="button" className="rounded px-2 py-1 text-xs text-fg-3 hover:bg-surface-3" onClick={() => onChange([])}>{clearText}</button>
        </div>
      )}
    </Popover>
  );
}

export function Switch({ checked, onChange, disabled, label, id }: { checked: boolean; onChange: (b: boolean) => void; disabled?: boolean; label?: string; id?: string }) {
  return (
    <SW.Root id={id} checked={checked} onCheckedChange={onChange} disabled={disabled} aria-label={label}
      className="relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full bg-[rgb(118_118_128/0.3)] transition-colors data-[state=checked]:bg-[#34c759] disabled:opacity-50">
      <SW.Thumb className="block size-4 translate-x-0.5 rounded-full bg-white shadow transition-transform data-[state=checked]:translate-x-[18px]" />
    </SW.Root>
  );
}

export function Checkbox({ checked, onChange, label, disabled, className }: {
  checked: boolean | "indeterminate"; onChange: (b: boolean) => void; label?: string; disabled?: boolean; className?: string;
}) {
  return (
    <CB.Root checked={checked} onCheckedChange={(v) => onChange(v === true)} disabled={disabled} aria-label={label}
      className={cn("flex size-4 shrink-0 items-center justify-center rounded-[4px] border border-border-strong bg-surface data-[state=checked]:border-primary data-[state=checked]:bg-primary data-[state=indeterminate]:border-primary data-[state=indeterminate]:bg-primary text-primary-fg", className)}>
      <CB.Indicator>{checked === "indeterminate" ? <span className="block h-0.5 w-2 bg-current" /> : <Check className="size-3" strokeWidth={3} />}</CB.Indicator>
    </CB.Root>
  );
}

export function Segmented<V extends string>({ value, onChange, options, size = "sm", className }: {
  value: V; onChange: (v: V) => void; options: { value: V; label: ReactNode; title?: string }[]; size?: "xs" | "sm"; className?: string;
}) {
  return (
    <TG.Root type="single" value={value} onValueChange={(v) => v && onChange(v as V)}
      className={cn("segmented inline-flex rounded-[10px] p-[3px]", className)}>
      {options.map((o) => (
        <TG.Item key={o.value} value={o.value} title={o.title}
          className={cn(
            "inline-flex items-center gap-1 rounded-[7px] px-2.5 font-medium text-fg-2 transition-colors hover:text-fg data-[state=on]:text-fg [&_svg]:size-3.5",
            size === "xs" ? "h-6 text-[11.5px]" : "h-7 text-[12.5px]",
          )}>
          {o.label}
        </TG.Item>
      ))}
    </TG.Root>
  );
}

export function Tabs({ value, onChange, tabs, children, className, listClassName }: {
  value: string; onChange: (v: string) => void; tabs: { value: string; label: ReactNode; count?: number }[]; children?: ReactNode;
  className?: string; listClassName?: string;
}) {
  return (
    <T.Root value={value} onValueChange={onChange} className={className}>
      <T.List className={cn("flex gap-1 overflow-x-auto overflow-y-hidden shadow-[inset_0_-1px_0_var(--border)] [scrollbar-width:none]", listClassName)}>
        {tabs.map((t) => (
          <T.Trigger key={t.value} value={t.value}
            className="relative inline-flex h-9 shrink-0 items-center gap-1.5 border-b-2 border-transparent px-3 text-[13px] font-medium text-fg-3 hover:text-fg data-[state=active]:border-primary data-[state=active]:text-fg">
            {t.label}
            {t.count !== undefined && t.count > 0 && <span className="rounded bg-surface-3 px-1.5 text-[11px] text-fg-2 num">{t.count}</span>}
          </T.Trigger>
        ))}
      </T.List>
      {children}
    </T.Root>
  );
}
export const TabPanel = T.Content;

export function SearchInput({ value, onChange, placeholder = "Search…", className, autoFocus }: {
  value: string; onChange: (v: string) => void; placeholder?: string; className?: string; autoFocus?: boolean;
}) {
  return (
    <div className={cn("relative", className)}>
      <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-fg-3" />
      <input value={value} autoFocus={autoFocus} onChange={(e) => onChange(e.target.value)} placeholder={placeholder}
        className="field h-9 w-full rounded-[10px] pl-8 pr-7 text-sm text-fg placeholder:text-fg-3" />
      {value && (
        <button type="button" aria-label="Clear search" onClick={() => onChange("")} className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-1 text-fg-3 hover:bg-surface-3">
          <X className="size-3.5" />
        </button>
      )}
    </div>
  );
}
