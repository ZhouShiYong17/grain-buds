import { AlertCircle, CheckCircle2, CircleDashed } from "lucide-react";
import { Badge, Dot } from "@/components/ui/core";
import { useApp, useT } from "@/lib/store";

export function CategoryBadge({ name, nameZh, color, parent }: { name?: string | null; nameZh?: string | null; color?: string | null; parent?: string | null }) {
  const { lang } = useApp();
  const t = useT();
  if (!name) return <span className="inline-flex items-center gap-1.5 text-[12.5px] text-fg-3"><CircleDashed className="size-3.5" />{t("Uncategorised", "未分类")}</span>;
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5 text-[12.5px] text-fg-2" title={parent ? `${parent} › ${name}` : name}>
      <Dot color={color} />
      <span className="truncate">{lang === "zh" && nameZh ? nameZh : name}</span>
    </span>
  );
}

export function ReviewBadge({ status }: { status: string }) {
  const t = useT();
  if (status === "needs_review") return <Badge tone="warning"><AlertCircle className="size-3" />{t("Needs review", "待审核")}</Badge>;
  if (status === "reviewed") return <Badge tone="success"><CheckCircle2 className="size-3" />{t("Reviewed", "已审核")}</Badge>;
  return null;
}
