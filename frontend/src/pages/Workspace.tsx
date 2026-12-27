import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/common";
import { useInvalidateAll } from "@/lib/queries";
import { api } from "@/lib/api";
import { fmtMoney } from "@/lib/format";

export type Row = Record<string, any>;
export function useLoad(route: string, interval?: number) {
  return useQuery({
    queryKey: ["workspace", route],
    queryFn: () => api.get("/api/" + route),
    refetchInterval: interval,
  });
}
export function Page({
  title,
  note,
  query,
  children,
}: {
  title: string;
  note: string;
  query?: any;
  children: ReactNode;
}) {
  return (
    <div className="space-y-5 text-sm [overflow-wrap:anywhere]">
      <PageHeader title={title} subtitle={note} />
      {query?.isPending ? (
        <div className="rounded-xl h-40 bg-surface animate-pulse" aria-label="Loading" />
      ) : query?.error ? (
        <p role="alert" className="text-danger">
          {query.error.message}
        </p>
      ) : (
        children
      )}
    </div>
  );
}
export function Card({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <section className="bg-surface border border-border shadow-card rounded-xl p-4 md:p-5 space-y-4 min-w-0">
      <h2 className="font-semibold text-base">{title}</h2>
      {children}
    </section>
  );
}
export function Fold({ label, children }: { label: ReactNode; children: ReactNode }) {
  const [open, set] = useState(false);
  return (
    <details className="py-3 border-t border-border" onToggle={(e) => set(e.currentTarget.open)}>
      <summary className="cursor-pointer font-medium hover:text-primary">{label}</summary>
      {open && <div className="space-y-4 pt-4">{children}</div>}
    </details>
  );
}
export const pretty = (s: string) =>
  s
    .replace(/_minor$/, "")
    .replaceAll("_", " ")
    .replace(/^./, (x) => x.toUpperCase());
export function Metrics({
  data,
  keys = Object.keys(data),
  currency = "SGD",
}: {
  data: Row;
  keys?: string[];
  currency?: string;
}) {
  return (
    <dl className="grid gap-3 grid-cols-[repeat(auto-fit,minmax(min(100%,145px),1fr))]">
      {keys
        .filter((k) => data[k] !== undefined && (!data[k] || typeof data[k] !== "object"))
        .map((k) => (
          <div className="rounded-lg bg-surface-2 px-3 py-2" key={k}>
            <dt className="text-xs text-fg-2 mb-1">{pretty(k)}</dt>
            <dd className="sensitive tabular-nums font-semibold">
              {k.endsWith("_minor")
                ? fmtMoney(data[k], { currency })
                : typeof data[k] === "boolean"
                  ? data[k]
                    ? "Yes"
                    : "No"
                  : String(data[k] ?? "—")}
            </dd>
          </div>
        ))}
    </dl>
  );
}
export function Action({
  label,
  run,
  danger = false,
}: {
  label: string;
  run: () => Promise<unknown>;
  danger?: boolean;
}) {
  const [busy, set] = useState(false),
    refresh = useInvalidateAll();
  return (
    <Button
      loading={busy}
      type="button"
      variant={danger ? "danger-outline" : "outline"}
      onClick={async () => {
        if (danger && !confirm(label + "? This action cannot be undone.")) return;
        set(true);
        try {
          await run();
          await refresh();
          toast.success("Done");
        } catch (e: any) {
          toast.error(e.message);
        } finally {
          set(false);
        }
      }}
    >
      {label}
    </Button>
  );
}
export type Field = [string, string?, (string | any[])?, any?, boolean?];
export function fieldsOf(list: any[] = [], key = "id", label = "name") {
  return list.map((o) => [o[key], o[label]]);
}
export function Form({
  fields,
  label = "Save",
  initial = {},
  save,
  reset = false,
  preview,
}: {
  fields: Field[];
  label?: string;
  initial?: Row;
  save: (d: Row) => Promise<any>;
  reset?: boolean;
  preview?: (d: Row) => Promise<any>;
}) {
  const [busy, set] = useState(false),
    refresh = useInvalidateAll();
  return (
    <form
      className="flex flex-wrap items-end gap-3"
      autoComplete="off"
      onSubmit={async (e) => {
        e.preventDefault();
        const f = e.currentTarget,
          data = new FormData(f),
          d: Row = {};
        for (const [key, , type] of fields) {
          const v = data.get(key);
          if (type === "checkbox") d[key] = data.has(key);
          else if (v !== "" && v !== null)
            d[key] = type === "integer" || key.endsWith("_id") || type === "ratio" ? Number(v) : v;
          else if (key.endsWith("_id") || initial[key] != null) d[key] = null;
        }
        const test = (e.nativeEvent as SubmitEvent).submitter?.getAttribute("value") === "preview";
        set(true);
        try {
          if (test && preview) await preview(d);
          else {
            await save(d);
            if (reset) f.reset();
            await refresh();
            toast.success("Saved");
          }
        } catch (err: any) {
          toast.error(err.message);
        } finally {
          set(false);
        }
      }}
    >
      {fields.map(([k, l, t = "text", def, req]) => {
        const v = initial[k] ?? def,
          cls = "block mt-1 h-9 w-full rounded-md border border-border-strong bg-surface px-2 text-sm text-fg";
        return (
          <label key={k} className="text-xs text-fg-2 flex-1 min-w-[min(100%,155px)] max-w-full">
            {t === "checkbox" ? (
              <input name={k} type="checkbox" className="mr-2 accent-primary" defaultChecked={!!v} />
            ) : null}
            {l || pretty(k)}
            {req ? " *" : ""}
            {Array.isArray(t) ? (
              <select name={k} defaultValue={v ?? ""} required={req} className={cls}>
                {!req && <option value="">—</option>}
                {t.map((o) => (
                  <option key={Array.isArray(o) ? o[0] : o} value={Array.isArray(o) ? o[0] : o}>
                    {Array.isArray(o) ? o[1] : pretty(o)}
                  </option>
                ))}
              </select>
            ) : t !== "checkbox" ? (
              <input
                name={k}
                type={["integer", "ratio"].includes(t) ? "number" : t}
                step={t === "integer" ? 1 : "any"}
                min={t === "ratio" ? 0 : undefined}
                max={t === "ratio" ? 1 : undefined}
                required={req}
                defaultValue={v ?? ""}
                className={cls}
              />
            ) : null}
          </label>
        );
      })}
      {preview && (
        <Button value="preview" disabled={busy}>
          Test rule
        </Button>
      )}
      <Button loading={busy} variant="primary">
        {label}
      </Button>
    </form>
  );
}
export { api, fmtMoney };
