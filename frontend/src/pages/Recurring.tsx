import { LabeledCheck } from "./AnalysisKit";
import { useState } from "react";
import { useT } from "@/lib/store";
import { fmtPct, fmtDate } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/core";
import { Select } from "@/components/ui/controls";
import { Dialog } from "@/components/ui/overlays";
import { Money } from "@/components/common";
import { useCategoryOptions } from "@/lib/queries";
import { Screen, Stats, Panel, Grid, Result, useRead, useWrite, Schedule } from "./AnalysisKit";

export default function Recurring() {
  const t = useT(),
    q = useRead("recurring"),
    [open, set] = useState(false),
    cats = useCategoryOptions();
  const save = useWrite(() => set(false));
  const [cat, pick] = useState(""),
    [freq, choose] = useState("monthly"),
    [sub, toggle] = useState(false);
  return (
    <Screen
      title={t("Recurring expenses", "定期支出")}
      period={false}
      subtitle="Estimates include inferred payments from all accounts."
      actions={
        <>
          <Button loading={save.isPending} onClick={() => save.mutate({ url: "recurring/detect" })}>
            Detect
          </Button>
          <Button variant="primary" onClick={() => set(true)}>
            Add payment
          </Button>
        </>
      }
    >
      <Result query={q}>
        {(d) => (
          <>
            <Stats
              items={[
                [t("Monthly cost", "每月"), d.monthly_total_minor],
                [t("Annual cost", "每年"), d.annual_total_minor],
                ["Subscriptions per month", d.subscriptions_monthly_minor],
              ]}
            />
            {d.duplicates.map((r: any) => (
              <p className="text-warning" key={r.merchant_id}>
                Check for duplicate subscriptions to {r.name}
              </p>
            ))}
            <Panel title="Upcoming · next 60 days">
              <Schedule items={d.upcoming} />
            </Panel>
            <Panel title="Payment patterns">
              <Grid
                labels={["Payment", "Status", "Typical", "Monthly", "Annual", "Last", "Next", "Confidence", "Action"]}
                rows={d.items.map((r: any) => [
                  <>
                    <strong>{r.name}</strong>
                    <div className="text-xs text-fg-2">
                      {r.category} · {r.frequency}
                    </div>
                  </>,
                  r.is_active ? r.status : "Inactive",
                  <Money minor={r.typical_amount_minor} />,
                  <Money minor={r.monthly_minor} />,
                  <Money minor={r.annual_minor} />,
                  <>
                    {fmtDate(r.last_date)} <Money minor={r.last_amount_minor} />
                  </>,
                  fmtDate(r.next_expected_date),
                  fmtPct(100 * r.confidence),
                  <div className="flex gap-1">
                    {r.status !== "confirmed" && (
                      <Button
                        size="xs"
                        onClick={() =>
                          save.mutate({ url: "recurring/" + r.id, method: "patch", body: { status: "confirmed" } })
                        }
                      >
                        Confirm
                      </Button>
                    )}
                    <Button
                      size="xs"
                      onClick={() =>
                        save.mutate({
                          url: "recurring/" + r.id,
                          method: "patch",
                          body: { is_subscription: !r.is_subscription },
                        })
                      }
                    >
                      {r.is_subscription ? "Unmark subscription" : "Mark subscription"}
                    </Button>
                    <Button
                      size="xs"
                      onClick={() =>
                        confirm("Remove this pattern from projections?") &&
                        save.mutate({ url: "recurring/" + r.id, method: "patch", body: { status: "dismissed" } })
                      }
                    >
                      Dismiss
                    </Button>
                  </div>,
                ])}
              />
            </Panel>
          </>
        )}
      </Result>
      <Dialog open={open} onOpenChange={set} title="Add recurring payment">
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate({
              url: "recurring",
              body: {
                ...Object.fromEntries(new FormData(e.currentTarget)),
                frequency: freq,
                is_subscription: sub,
                category_id: +cat || null,
              },
            });
          }}
        >
          <Field label="Merchant">
            <Input aria-label="Merchant" name="name" required />
          </Field>
          <Field label="Amount (SGD)">
            <Input aria-label="Amount (SGD)" type="number" min=".01" step=".01" required name="amount" />
          </Field>
          <Field label="Frequency">
            <Select
              value={freq}
              onChange={choose}
              options={["weekly", "fortnightly", "monthly", "quarterly", "half_yearly", "annual", "custom"].map(
                (value) => ({ value, label: value.replace("_", " ") }),
              )}
            />
          </Field>
          {freq === "custom" && (
            <Field label="Days between payments">
              <Input
                aria-label="Days between payments"
                type="number"
                required
                min="1"
                max="3650"
                name="interval_days"
              />
            </Field>
          )}
          <Field label="Next charge">
            <Input aria-label="Next charge" type="date" name="next_date" required />
          </Field>
          <Select allowEmpty options={cats} value={cat} placeholder="Category" onChange={pick} />
          <LabeledCheck label="Subscription" checked={sub} onChange={toggle} />
          <Button variant="primary" loading={save.isPending}>
            Save payment
          </Button>
        </form>
      </Dialog>
    </Screen>
  );
}
