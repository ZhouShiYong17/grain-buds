/* Radix-based overlays: Dialog, Sheet (side panel), Popover, Tooltip, DropdownMenu, Confirm dialog. */
import { AlertDialog, Dialog as D, DropdownMenu as DM, Popover as P, Tooltip as TT } from "radix-ui";
import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from "react";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "./button";
import { Input } from "./core";

/* ------------------------------------------------------------------ Dialog */
export function Dialog({ open, onOpenChange, title, description, children, footer, size = "md", className }: {
  open: boolean; onOpenChange: (o: boolean) => void; title: ReactNode; description?: ReactNode; children?: ReactNode;
  footer?: ReactNode; size?: "sm" | "md" | "lg" | "xl"; className?: string;
}) {
  const w = { sm: "max-w-[420px]", md: "max-w-[560px]", lg: "max-w-[760px]", xl: "max-w-[1040px]" }[size];
  return (
    <D.Root open={open} onOpenChange={onOpenChange}>
      <D.Portal>
        <D.Overlay className="anim-fade fixed inset-0 z-50 bg-black/30 backdrop-blur-[6px]" />
        <D.Content
          className={cn(
            "anim-pop fixed left-1/2 top-1/2 z-50 flex max-h-[calc(100vh-48px)] w-[calc(100vw-24px)] -translate-x-1/2 -translate-y-1/2 flex-col rounded-[22px] glass-pop",
            w, className,
          )}
        >
          <div className="flex items-start justify-between gap-4 border-b border-border px-5 py-3.5">
            <div className="min-w-0">
              <D.Title className="text-[15px] font-semibold text-fg">{title}</D.Title>
              {description ? <D.Description className="mt-0.5 text-[13px] text-fg-3">{description}</D.Description> : <D.Description className="sr-only">{String(title)}</D.Description>}
            </div>
            <D.Close asChild>
              <Button variant="ghost" size="icon-sm" aria-label="Close"><X /></Button>
            </D.Close>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
          {footer && <div className="flex items-center justify-end gap-2 border-t border-border px-5 py-3">{footer}</div>}
        </D.Content>
      </D.Portal>
    </D.Root>
  );
}

/* ------------------------------------------------------------------ Sheet */
export function Sheet({ open, onOpenChange, title, description, children, footer, width = 520 }: {
  open: boolean; onOpenChange: (o: boolean) => void; title: ReactNode; description?: ReactNode; children?: ReactNode;
  footer?: ReactNode; width?: number;
}) {
  return (
    <D.Root open={open} onOpenChange={onOpenChange}>
      <D.Portal>
        <D.Overlay className="anim-fade fixed inset-0 z-50 bg-black/25 backdrop-blur-[3px]" />
        <D.Content
          className="anim-slide glass-pop fixed inset-y-2 right-2 z-50 flex w-[calc(100%-16px)] flex-col rounded-[22px]"
          style={{ maxWidth: width }}
        >
          <div className="flex items-start justify-between gap-4 border-b border-border px-5 py-3.5">
            <div className="min-w-0">
              <D.Title className="text-[15px] font-semibold text-fg">{title}</D.Title>
              {description ? <D.Description className="mt-0.5 text-[13px] text-fg-3">{description}</D.Description> : <D.Description className="sr-only">details</D.Description>}
            </div>
            <D.Close asChild>
              <Button variant="ghost" size="icon-sm" aria-label="Close"><X /></Button>
            </D.Close>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
          {footer && <div className="flex items-center justify-end gap-2 border-t border-border px-5 py-3">{footer}</div>}
        </D.Content>
      </D.Portal>
    </D.Root>
  );
}

/* ------------------------------------------------------------------ Popover */
export function Popover({ trigger, children, align = "start", className, open, onOpenChange }: {
  trigger: ReactNode; children: ReactNode; align?: "start" | "center" | "end"; className?: string;
  open?: boolean; onOpenChange?: (o: boolean) => void;
}) {
  return (
    <P.Root open={open} onOpenChange={onOpenChange}>
      <P.Trigger asChild>{trigger}</P.Trigger>
      <P.Portal>
        <P.Content align={align} sideOffset={6} collisionPadding={12}
          className={cn("anim-pop glass-pop z-50 rounded-[14px] p-3 outline-none", className)}>
          {children}
        </P.Content>
      </P.Portal>
    </P.Root>
  );
}

/* ------------------------------------------------------------------ Tooltip */
export function TooltipProvider({ children }: { children: ReactNode }) {
  return <TT.Provider delayDuration={300} skipDelayDuration={100}>{children}</TT.Provider>;
}

export function Tip({ content, children, side = "top" }: { content: ReactNode; children: ReactNode; side?: "top" | "bottom" | "left" | "right" }) {
  if (!content) return <>{children}</>;
  return (
    <TT.Root>
      <TT.Trigger asChild>{children}</TT.Trigger>
      <TT.Portal>
        <TT.Content side={side} sideOffset={5} collisionPadding={8}
          className="anim-fade z-[60] max-w-[300px] rounded-[8px] bg-[rgb(30_30_34/0.92)] px-2.5 py-1.5 text-xs leading-snug text-white shadow-pop backdrop-blur-md dark:bg-[rgb(240_240_245/0.94)] dark:text-[#1d1d1f]">
          {content}
        </TT.Content>
      </TT.Portal>
    </TT.Root>
  );
}

/* ------------------------------------------------------------------ DropdownMenu */
export interface MenuItem {
  label: ReactNode;
  icon?: ReactNode;
  onSelect?: () => void;
  danger?: boolean;
  disabled?: boolean;
  separator?: boolean;
  shortcut?: string;
}

export function Menu({ trigger, items, align = "end", label }: { trigger: ReactNode; items: MenuItem[]; align?: "start" | "end"; label?: ReactNode }) {
  return (
    <DM.Root>
      <DM.Trigger asChild>{trigger}</DM.Trigger>
      <DM.Portal>
        <DM.Content align={align} sideOffset={5} collisionPadding={8}
          className="anim-pop glass-pop z-50 min-w-[200px] rounded-[14px] p-1.5">
          {label && <DM.Label className="px-2 py-1.5 text-xs font-medium text-fg-3">{label}</DM.Label>}
          {items.map((it, i) =>
            it.separator ? <DM.Separator key={i} className="my-1 h-px bg-border" /> : (
              <DM.Item key={i} disabled={it.disabled} onSelect={it.onSelect}
                className={cn(
                  "flex cursor-default select-none items-center gap-2 rounded-[8px] px-2 py-1.5 text-[13px] outline-none data-[highlighted]:bg-primary data-[highlighted]:text-primary-fg data-[highlighted]:[&_svg]:text-primary-fg data-[disabled]:opacity-50 [&_svg]:size-4 [&_svg]:text-fg-3",
                  it.danger ? "text-danger [&_svg]:text-danger" : "text-fg",
                )}>
                {it.icon}
                <span className="flex-1">{it.label}</span>
                {it.shortcut && <span className="text-[11px] text-fg-3">{it.shortcut}</span>}
              </DM.Item>
            ),
          )}
        </DM.Content>
      </DM.Portal>
    </DM.Root>
  );
}

/* ------------------------------------------------------------------ Confirm */
interface ConfirmOpts {
  title: ReactNode;
  body?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  typeToConfirm?: string;
}
type ConfirmFn = (o: ConfirmOpts) => Promise<boolean>;
const ConfirmCtx = createContext<ConfirmFn | null>(null);

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [opts, setOpts] = useState<ConfirmOpts | null>(null);
  const [typed, setTyped] = useState("");
  const resolver = useRef<((b: boolean) => void) | null>(null);
  const confirm = useCallback<ConfirmFn>((o) => {
    setOpts(o);
    setTyped("");
    return new Promise<boolean>((res) => {
      resolver.current = res;
    });
  }, []);
  const close = (v: boolean) => {
    resolver.current?.(v);
    resolver.current = null;
    setOpts(null);
  };
  const blocked = !!opts?.typeToConfirm && typed.trim() !== opts.typeToConfirm;
  return (
    <ConfirmCtx.Provider value={confirm}>
      {children}
      <AlertDialog.Root open={!!opts} onOpenChange={(o) => !o && close(false)}>
        <AlertDialog.Portal>
          <AlertDialog.Overlay className="anim-fade fixed inset-0 z-[70] bg-black/40" />
          <AlertDialog.Content className="anim-pop fixed left-1/2 top-1/2 z-[70] w-[calc(100vw-24px)] max-w-[440px] -translate-x-1/2 -translate-y-1/2 rounded-[22px] glass-pop p-6">
            <AlertDialog.Title className="text-[15px] font-semibold text-fg">{opts?.title}</AlertDialog.Title>
            <AlertDialog.Description asChild>
              <div className="mt-2 text-[13.5px] leading-relaxed text-fg-2">{opts?.body}</div>
            </AlertDialog.Description>
            {opts?.typeToConfirm && (
              <div className="mt-3">
                <p className="mb-1.5 text-xs text-fg-3">Type <b className="font-semibold text-fg">{opts.typeToConfirm}</b> to confirm</p>
                <Input autoFocus value={typed} onChange={(e) => setTyped(e.target.value)} />
              </div>
            )}
            <div className="mt-5 flex justify-end gap-2">
              <AlertDialog.Cancel asChild>
                <Button variant="outline">{opts?.cancelLabel || "Cancel"}</Button>
              </AlertDialog.Cancel>
              <Button variant={opts?.danger ? "danger" : "primary"} disabled={blocked} onClick={() => close(true)}>
                {opts?.confirmLabel || "Confirm"}
              </Button>
            </div>
          </AlertDialog.Content>
        </AlertDialog.Portal>
      </AlertDialog.Root>
    </ConfirmCtx.Provider>
  );
}

export function useConfirm() {
  const c = useContext(ConfirmCtx);
  if (!c) throw new Error("useConfirm outside provider");
  return c;
}
