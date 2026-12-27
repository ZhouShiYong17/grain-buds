/* Categories & Rules: category tree, classification rules (with a live test), merchant defaults and tags. */
import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import {
  ArrowLeftRight, Archive, ArchiveRestore, Baby, Banknote, BookOpen, Briefcase, Bus, Car, ChevronRight, CircleEllipsis, Clapperboard,
  Coffee, Copy, CornerDownRight, CreditCard, Droplets, Dumbbell, Ellipsis, ExternalLink, FlaskConical, FolderTree, Fuel, Gamepad2, Gift,
  GitMerge, GraduationCap, HandCoins, HeartPulse, House, Landmark, Lock, Pencil, PawPrint, PiggyBank, Plane, Plus, PlugZap, Receipt,
  Repeat, Scissors, Shirt, ShieldCheck, ShoppingBag, ShoppingBasket, Smartphone, Sparkles, Stethoscope, Store, Tag, Tags, TrainFront,
  Trash2, TrendingUp, Utensils, Wallet, Wifi, Workflow, Wrench, X, Zap, type LucideIcon,
} from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { toast } from "sonner";
import { EmptyState, ErrorState, LoadingBlock, Money, PageHeader } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Checkbox, Combobox, SearchInput, Segmented, Select, Switch, TabPanel, Tabs, type Option } from "@/components/ui/controls";
import { Badge, Card, Dot, Field, Input } from "@/components/ui/core";
import { Dialog, Menu, Tip, useConfirm, type MenuItem } from "@/components/ui/overlays";
import { api, qs } from "@/lib/api";
import { fmtDate, isoDate } from "@/lib/format";
import {
  PURPOSE_ZH, useAccounts, useCatName, useCategories, useCategoryOptions, useInvalidateAll, usePurposeOptions, useReference, useTags,
  useTxnTypeOptions, useTypeLabel, type Category,
} from "@/lib/queries";
import { useApp, useT } from "@/lib/store";
import { CHART_COLORS, cn, errMsg } from "@/lib/utils";

/* ------------------------------------------------------------------ shared */
type TFn = (en: string, zh: string) => string;
type Cat = Category & { sort_order?: number; is_system?: boolean };
type Cond = { field: string; op: string; value: any };
interface Rule {
  id: number; name: string; priority: number; enabled: boolean; match_all: boolean; conditions: Cond[];
  actions: Record<string, any>; match_count: number | null; last_matched_at: string | null;
}
interface RulesResp { rules: Rule[]; fields: string[]; operators: string[] }
interface TestResult { matches: number; locked_excluded: number; sample: { id: number; date: string; description: string; amount_minor: number; locked: boolean }[] }
interface Merchant {
  id: number; name: string; category_id: number | null; category: string | null; is_confirmed: boolean; source: string | null;
  transactions: number; total_minor: number; aliases: string[];
}

const KINDS = [
  { value: "expense", en: "Expense", zh: "支出" },
  { value: "income", en: "Income", zh: "收入" },
  { value: "transfer", en: "Transfer", zh: "转账" },
  { value: "investment", en: "Investment", zh: "投资" },
];
const humanize = (s: string) => s.replace(/_/g, " ").replace(/^./, (x) => x.toUpperCase());
const kindLabel = (k: string, t: TFn) => {
  const x = KINDS.find((o) => o.value === k);
  return x ? t(x.en, x.zh) : humanize(k);
};

const ICONS: Record<string, LucideIcon> = {
  utensils: Utensils, coffee: Coffee, "shopping-basket": ShoppingBasket, "shopping-bag": ShoppingBag, shirt: Shirt, "train-front": TrainFront,
  bus: Bus, car: Car, fuel: Fuel, plane: Plane, house: House, "plug-zap": PlugZap, zap: Zap, droplets: Droplets, wifi: Wifi,
  smartphone: Smartphone, "heart-pulse": HeartPulse, stethoscope: Stethoscope, dumbbell: Dumbbell, scissors: Scissors, sparkles: Sparkles,
  clapperboard: Clapperboard, "gamepad-2": Gamepad2, "book-open": BookOpen, "graduation-cap": GraduationCap, baby: Baby, "paw-print": PawPrint,
  gift: Gift, "shield-check": ShieldCheck, receipt: Receipt, wrench: Wrench, briefcase: Briefcase, banknote: Banknote, wallet: Wallet,
  "piggy-bank": PiggyBank, "hand-coins": HandCoins, landmark: Landmark, "credit-card": CreditCard, "trending-up": TrendingUp,
  "arrow-left-right": ArrowLeftRight, repeat: Repeat, store: Store, tag: Tag, "circle-ellipsis": CircleEllipsis,
};
const SWATCHES = ["#E07A3F", "#C98A1B", "#4F9D69", "#2E7D32", "#00897B", "#0D5C53", "#3A7CA5", "#5C6BC0", "#9B5DE5", "#D04F6B", "#8D6E63", "#7A8699"];
const HEX = /^#[0-9a-f]{6}$/i;

function CatIcon({ icon, color, className }: { icon?: string | null; color?: string | null; className?: string }) {
  const I = ICONS[icon || ""] || Tag;
  const c = color && HEX.test(color) ? color : "#7A8699";
  return (
    <span className={cn("flex size-7 shrink-0 items-center justify-center rounded-md", className)} style={{ background: `color-mix(in oklab, ${c} 16%, transparent)`, color: c }} aria-hidden>
      <I className="size-4" />
    </span>
  );
}

function useDebounced<V>(v: V, ms = 250) {
  const [d, setD] = useState(v);
  useEffect(() => {
    const h = setTimeout(() => setD(v), ms);
    return () => clearTimeout(h);
  }, [v, ms]);
  return d;
}

/** Runs a mutation with a busy key, a success toast with the server's result and a full refresh. */
function useAction() {
  const refresh = useInvalidateAll();
  const [busy, setBusy] = useState<string | null>(null);
  const run = async <R,>(key: string, fn: () => Promise<R>, ok?: string | ((r: R) => string)) => {
    setBusy(key);
    try {
      const r = await fn();
      if (ok) toast.success(typeof ok === "function" ? ok(r) : ok);
      await refresh();
      return r;
    } catch (e) {
      toast.error(errMsg(e));
      return undefined;
    } finally {
      setBusy(null);
    }
  };
  return { busy, run, refresh };
}

/** Ledger link over all time (counts on this page are all-time). */
const ledger = (p: Record<string, string | number>) => "/transactions" + qs({ ...p, start: "2000-01-01", end: isoDate(new Date()) });

function SectionLabel({ children, actions }: { children: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mb-2 flex items-center justify-between gap-2">
      <h2 className="text-[13px] font-semibold text-fg-3">{children}</h2>
      {actions}
    </div>
  );
}

function RowMenu({ label, items }: { label: string; items: MenuItem[] }) {
  return <Menu items={items} trigger={<Button variant="ghost" size="icon-sm" aria-label={label}><Ellipsis /></Button>} />;
}

/* ------------------------------------------------------------------ page */
const TAB_IDS = ["categories", "rules", "merchants", "tags"];

export default function Categories() {
  const t = useT();
  const [sp, setSp] = useSearchParams();
  const tab = TAB_IDS.includes(sp.get("tab") || "") ? sp.get("tab")! : "categories";
  const cats = useCategories(true);
  const rules = useQuery({ queryKey: ["rules"], queryFn: () => api.get<RulesResp>("/api/rules") });
  const tags = useTags();
  const setTab = (v: string) => {
    const n = new URLSearchParams(sp);
    if (v === "categories") n.delete("tab");
    else n.set("tab", v);
    setSp(n, { replace: true });
  };
  return (
    <div>
      <PageHeader title={t("Categories & Rules", "分类与规则")}
        subtitle={t("Organise how transactions are grouped, and teach the classifier your preferences.", "整理交易的分组方式，并让自动分类学习您的偏好。")} />
      <Tabs value={tab} onChange={setTab} tabs={[
        { value: "categories", label: <><FolderTree className="size-4" />{t("Categories", "分类")}</>, count: cats.data?.filter((c) => !c.is_archived).length },
        { value: "rules", label: <><Workflow className="size-4" />{t("Rules", "规则")}</>, count: rules.data?.rules.length },
        { value: "merchants", label: <><Store className="size-4" />{t("Merchants", "商户")}</> },
        { value: "tags", label: <><Tags className="size-4" />{t("Tags", "标签")}</>, count: tags.data?.length },
      ]}>
        <TabPanel value="categories" className="pt-4 outline-none"><CategoriesPanel q={cats} /></TabPanel>
        <TabPanel value="rules" className="pt-4 outline-none"><RulesPanel q={rules} cats={(cats.data || []) as Cat[]} /></TabPanel>
        <TabPanel value="merchants" className="pt-4 outline-none"><MerchantsPanel cats={(cats.data || []) as Cat[]} /></TabPanel>
        <TabPanel value="tags" className="pt-4 outline-none"><TagsPanel /></TabPanel>
      </Tabs>
    </div>
  );
}

/* ================================================================== categories */
interface ParentNode { cat: Cat; children: Cat[]; allChildren: Cat[]; total: number }

function CategoriesPanel({ q }: { q: ReturnType<typeof useCategories> }) {
  const t = useT();
  const name = useCatName();
  const confirm = useConfirm();
  const navigate = useNavigate();
  const { busy, run } = useAction();
  const [search, setSearch] = useState("");
  const [kind, setKind] = useState("all");
  const [showArchived, setShowArchived] = useState(false);
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set());
  const [editing, setEditing] = useState<{ cat?: Cat; parentId?: number; key: number } | null>(null);
  const [merging, setMerging] = useState<Cat | null>(null);
  const all = useMemo(() => (q.data || []) as Cat[], [q.data]);

  const { groups, kindCounts, stats } = useMemo(() => {
    const order = (a: Cat, b: Cat) => (a.sort_order ?? 0) - (b.sort_order ?? 0) || a.name.localeCompare(b.name);
    const s = search.trim().toLowerCase();
    const hit = (c: Cat) => !s || [c.name, c.name_zh, c.key].some((v) => v?.toLowerCase().includes(s));
    const live = (c: Cat) => showArchived || !c.is_archived;
    const kids = new Map<number, Cat[]>();
    for (const c of all) if (c.parent_id) kids.set(c.parent_id, [...(kids.get(c.parent_id) || []), c]);
    const kindCounts: Record<string, number> = {};
    for (const c of all) if (live(c)) kindCounts[c.kind] = (kindCounts[c.kind] || 0) + 1;
    const kinds = [...KINDS.map((k) => k.value), ...[...new Set(all.map((c) => c.kind))].filter((k) => !KINDS.some((x) => x.value === k))];
    const groups = kinds
      .filter((k) => kind === "all" || kind === k)
      .map((k) => {
        const parents: ParentNode[] = [];
        for (const p of all.filter((c) => c.kind === k && !c.parent_id && live(c)).sort(order)) {
          const allChildren = (kids.get(p.id) || []).filter(live).sort(order);
          const children = hit(p) ? allChildren : allChildren.filter(hit);
          if (!hit(p) && !children.length) continue;
          const total = p.transaction_count + (kids.get(p.id) || []).reduce((n, c) => n + c.transaction_count, 0);
          parents.push({ cat: p, children, allChildren, total });
        }
        return { kind: k, parents, count: parents.reduce((n, p) => n + 1 + p.allChildren.length, 0) };
      })
      .filter((g) => g.parents.length);
    const active = all.filter((c) => !c.is_archived);
    const stats = {
      active: active.length, groups: active.filter((c) => !c.parent_id).length, archived: all.length - active.length,
      txns: all.reduce((n, c) => n + c.transaction_count, 0),
    };
    return { groups, kindCounts, stats };
  }, [all, search, kind, showArchived]);

  const searching = !!search.trim();
  const expandable = groups.flatMap((g) => g.parents.filter((p) => p.children.length).map((p) => p.cat.id));
  const allOpen = expandable.length > 0 && expandable.every((id) => expanded.has(id));
  const toggle = (id: number) => setExpanded((s) => {
    const n = new Set(s);
    if (n.has(id)) n.delete(id);
    else n.add(id);
    return n;
  });

  const archive = async (c: Cat) => {
    if (!c.is_archived) {
      const ok = await confirm({
        title: t(`Archive “${name(c)}”?`, `归档“${name(c)}”？`),
        body: t("It will be hidden from category pickers. Existing transactions keep this category, and you can restore it at any time from “Show archived”.",
          "它将不再出现在分类选择中。已有交易仍保留该分类，您可以随时在“显示已归档”中恢复。"),
        confirmLabel: t("Archive", "归档"),
      });
      if (!ok) return;
    }
    await run("arch" + c.id, () => api.patch(`/api/categories/${c.id}`, { is_archived: !c.is_archived }),
      c.is_archived ? t("Category restored", "分类已恢复") : t("Category archived", "分类已归档"));
  };

  const menu = (c: Cat, isParent: boolean): MenuItem[] => [
    { label: t("Edit", "编辑"), icon: <Pencil />, onSelect: () => setEditing({ cat: c, key: Date.now() }) },
    ...(isParent && !c.is_archived ? [{ label: t("Add subcategory", "添加子分类"), icon: <Plus />, onSelect: () => setEditing({ parentId: c.id, key: Date.now() }) }] : []),
    { label: t("View transactions", "查看交易"), icon: <ExternalLink />, onSelect: () => navigate(ledger({ category_ids: c.id })) },
    { separator: true, label: "" },
    { label: t("Merge into another category…", "合并到其他分类…"), icon: <GitMerge />, disabled: c.is_archived, onSelect: () => setMerging(c) },
    c.is_archived
      ? { label: t("Restore", "恢复"), icon: <ArchiveRestore />, onSelect: () => void archive(c) }
      : { label: t("Archive", "归档"), icon: <Archive />, onSelect: () => void archive(c) },
  ];

  const row = (c: Cat, opts: { child?: boolean; node?: ParentNode; open?: boolean }) => {
    const { child, node, open } = opts;
    const alt = name(c) === c.name ? c.name_zh : c.name;
    const hasKids = !!node?.children.length;
    const total = node ? node.total : c.transaction_count;
    return (
      <div key={c.id} className={cn("flex items-center gap-2.5 py-2 pr-2", child ? "bg-surface-2/50 pl-9 sm:pl-11" : "pl-2 sm:pl-3", c.is_archived && "opacity-70")}>
        {child ? <CornerDownRight className="size-3.5 shrink-0 text-fg-3/60" aria-hidden />
          : hasKids && !searching ? (
            <button type="button" onClick={() => toggle(c.id)} aria-expanded={open} aria-label={open ? t(`Collapse ${name(c)}`, `收起${name(c)}`) : t(`Expand ${name(c)}`, `展开${name(c)}`)}
              className="flex size-6 shrink-0 items-center justify-center rounded text-fg-3 hover:bg-surface-3 hover:text-fg">
              <ChevronRight className={cn("size-4 transition-transform", open && "rotate-90")} />
            </button>
          ) : <span className="size-6 shrink-0" />}
        {child ? <Dot color={c.color} className="size-2.5" /> : <CatIcon icon={c.icon} color={c.color} />}
        <button type="button" className="min-w-0 flex-1 text-left" onClick={() => (hasKids && !searching ? toggle(c.id) : setEditing({ cat: c, key: Date.now() }))}>
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className={cn("truncate", child ? "text-[13px] text-fg" : "text-[13.5px] font-medium text-fg")}>{name(c)}</span>
            {alt && <span className="truncate text-[12px] text-fg-3">{alt}</span>}
            {c.essential && <Badge tone="info">{t("Essential", "必需")}</Badge>}
            {c.fixed && <Badge tone="neutral">{t("Fixed", "固定")}</Badge>}
            {c.is_archived && <Badge tone="warning">{t("Archived", "已归档")}</Badge>}
          </span>
          {node && (
            <span className="mt-0.5 block truncate text-[11.5px] text-fg-3">
              {node.allChildren.length
                ? `${t(`${node.allChildren.length} subcategories`, `${node.allChildren.length} 个子分类`)} · ${node.allChildren.slice(0, 6).map((x) => name(x)).join(" · ")}${node.allChildren.length > 6 ? " …" : ""}`
                : t("No subcategories", "无子分类")}
            </span>
          )}
        </button>
        <Tip content={t("All-time transactions (including subcategories)", "全部时间的交易笔数（含子分类）")}>
          <Link to={ledger({ category_ids: c.id })} className="num w-14 shrink-0 text-right text-[12.5px] text-fg-2 hover:text-primary hover:underline">
            {total.toLocaleString()}
          </Link>
        </Tip>
        <RowMenu label={t(`Actions for ${name(c)}`, `${name(c)} 的操作`)} items={menu(c, !child)} />
      </div>
    );
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-2 lg:flex-row lg:items-center">
        <SearchInput className="w-full lg:w-[240px]" value={search} onChange={setSearch} placeholder={t("Search categories", "搜索分类")} />
        <div className="max-w-full overflow-x-auto">
          <Segmented value={kind} onChange={setKind} options={[
            { value: "all", label: t("All", "全部") },
            ...KINDS.filter((k) => kindCounts[k.value]).map((k) => ({ value: k.value, label: <>{t(k.en, k.zh)}<span className="num text-fg-3">{kindCounts[k.value]}</span></> })),
          ]} />
        </div>
        <label className="flex shrink-0 cursor-pointer items-center gap-2 text-[13px] text-fg-2">
          <Switch checked={showArchived} onChange={setShowArchived} label={t("Show archived", "显示已归档")} />{t("Show archived", "显示已归档")}
        </label>
        <div className="flex gap-2 lg:ml-auto">
          {!searching && expandable.length > 0 && (
            <Button size="sm" variant="ghost" onClick={() => setExpanded(allOpen ? new Set() : new Set(expandable))}>{allOpen ? t("Collapse all", "全部收起") : t("Expand all", "全部展开")}</Button>
          )}
          <Button size="sm" variant="primary" onClick={() => setEditing({ key: Date.now() })}><Plus />{t("Add category", "添加分类")}</Button>
        </div>
      </div>

      {q.error ? <Card><ErrorState error={q.error} onRetry={() => q.refetch()} /></Card>
        : q.isLoading ? <LoadingBlock h={360} />
        : !all.length ? (
          <Card><EmptyState icon={<FolderTree />} title={t("No categories yet", "暂无分类")} body={t("Create a category to start organising transactions.", "创建一个分类，开始整理交易。")}
            action={<Button variant="primary" size="sm" onClick={() => setEditing({ key: Date.now() })}><Plus />{t("Add category", "添加分类")}</Button>} /></Card>
        ) : !groups.length ? (
          <Card><EmptyState compact title={t("No categories match", "没有匹配的分类")} body={t("Try a different search, kind or show archived categories.", "请尝试其他搜索词、类别，或显示已归档分类。")}
            action={<Button size="sm" variant="outline" onClick={() => { setSearch(""); setKind("all"); }}>{t("Clear filters", "清除筛选")}</Button>} /></Card>
        ) : (
          <>
            <p className="text-[12.5px] text-fg-3">
              {t(`${stats.active} categories in ${stats.groups} groups`, `${stats.groups} 个分组，共 ${stats.active} 个分类`)}
              {stats.archived > 0 && ` · ${t(`${stats.archived} archived`, `${stats.archived} 个已归档`)}`}
              {` · ${t(`${stats.txns.toLocaleString()} categorised transactions`, `${stats.txns.toLocaleString()} 笔已分类交易`)}`}
              {busy && <span className="ml-2 text-fg-2">{t("Saving…", "保存中…")}</span>}
            </p>
            {groups.map((g) => (
              <section key={g.kind}>
                <SectionLabel>{kindLabel(g.kind, t)} <span className="num font-normal">· {g.count}</span></SectionLabel>
                <Card className="divide-y divide-border overflow-hidden">
                  {g.parents.map((node) => {
                    const open = searching || expanded.has(node.cat.id);
                    return (
                      <div key={node.cat.id}>
                        {row(node.cat, { node, open })}
                        {open && node.children.length > 0 && <div className="divide-y divide-border border-t border-border">{node.children.map((c) => row(c, { child: true }))}</div>}
                      </div>
                    );
                  })}
                </Card>
              </section>
            ))}
          </>
        )}

      {editing && <CategoryDialog key={editing.key} cat={editing.cat} parentId={editing.parentId} all={all} onClose={() => setEditing(null)} />}
      {merging && <MergeDialog key={merging.id} src={merging} all={all} onClose={() => setMerging(null)} />}
    </div>
  );
}

type Tri = "inherit" | "yes" | "no";
const toTri = (v: boolean | null | undefined): Tri => (v === true ? "yes" : v === false ? "no" : "inherit");
const fromTri = (v: Tri) => (v === "yes" ? true : v === "no" ? false : null);

function CategoryDialog({ cat, parentId, all, onClose }: { cat?: Cat; parentId?: number; all: Cat[]; onClose: () => void }) {
  const t = useT();
  const name = useCatName();
  const { run, busy } = useAction();
  const byId = (id: number | null | undefined) => (id ? all.find((c) => c.id === id) : undefined);
  const initialParent = cat ? cat.parent_id : parentId ?? null;
  const seed = byId(initialParent);
  const [f, setF] = useState(() => ({
    name: cat?.name ?? "", name_zh: cat?.name_zh ?? "", parent_id: initialParent ? String(initialParent) : "",
    kind: cat?.kind ?? seed?.kind ?? "expense", color: cat?.color && HEX.test(cat.color) ? cat.color : seed?.color && HEX.test(seed.color) ? seed.color : "#0D5C53",
    icon: cat?.icon ?? seed?.icon ?? "tag", sort_order: String(cat?.sort_order ?? 0), essential: toTri(cat?.essential), fixed: toTri(cat?.fixed),
  }));
  const [touched, setTouched] = useState({ color: !!cat, icon: !!cat });
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((x) => ({ ...x, [k]: v }));
  const hasKids = !!cat && all.some((c) => c.parent_id === cat.id);
  const parent = byId(f.parent_id ? Number(f.parent_id) : null);
  const parentOpts: Option[] = all
    .filter((c) => !c.parent_id && c.id !== cat?.id && (!c.is_archived || c.id === initialParent) && (!cat || c.kind === cat.kind))
    .map((c) => ({ value: String(c.id), label: name(c), color: c.color, group: kindLabel(c.kind, t) }));
  const effectiveKind = parent?.kind ?? f.kind;
  const childLevel = !!f.parent_id;
  const valid = f.name.trim().length > 0;

  const chooseParent = (v: string) => {
    const p = byId(v ? Number(v) : null);
    setF((x) => ({
      ...x, parent_id: v, kind: p?.kind ?? x.kind,
      color: !touched.color && p?.color && HEX.test(p.color) ? p.color : x.color,
      icon: !touched.icon && p?.icon ? p.icon : x.icon,
    }));
  };

  const submit = async () => {
    if (!valid) return;
    const expense = effectiveKind === "expense";
    const common: Record<string, unknown> = {
      name: f.name.trim(), name_zh: f.name_zh.trim() || null, color: f.color, icon: f.icon, sort_order: Number(f.sort_order) || 0,
      ...(expense ? { essential: fromTri(f.essential), fixed: fromTri(f.fixed) } : {}),
    };
    if (!cat) {
      const body = { ...common, parent_id: f.parent_id ? Number(f.parent_id) : null, ...(childLevel ? {} : { kind: f.kind }) };
      const r = await run("save", () => api.post("/api/categories", body), t("Category created", "分类已创建"));
      if (r) onClose();
      return;
    }
    const body: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(common)) {
      const old = (cat as unknown as Record<string, unknown>)[k];
      if (!((old ?? null) === (v ?? null))) body[k] = v;
    }
    const pid = f.parent_id ? Number(f.parent_id) : null;
    if (pid !== (cat.parent_id ?? null)) body.parent_id = pid;
    if (!Object.keys(body).length) return onClose();
    const r = await run("save", () => api.patch(`/api/categories/${cat.id}`, body), t("Category saved", "分类已保存"));
    if (r) onClose();
  };

  const triOpts = (top: boolean) => [
    { value: "inherit" as Tri, label: top ? t("Not set", "未设置") : t("Inherit", "继承") },
    { value: "yes" as Tri, label: t("Yes", "是") },
    { value: "no" as Tri, label: t("No", "否") },
  ];
  const inherited = (k: "essential" | "fixed") => (childLevel && parent && f[k] === "inherit" ? (parent[k] === true ? t(" (parent: yes)", "（上级：是）") : parent[k] === false ? t(" (parent: no)", "（上级：否）") : "") : "");

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} size="lg"
      title={cat ? t("Edit category", "编辑分类") : childLevel ? t("Add subcategory", "添加子分类") : t("Add category", "添加分类")}
      description={cat ? t("Changes apply to every transaction in this category.", "更改会作用于该分类下的所有交易。") : t("Categories can have one level of subcategories.", "分类最多可以有一级子分类。")}
      footer={<>
        <Button variant="ghost" onClick={onClose}>{t("Cancel", "取消")}</Button>
        <Button variant="primary" loading={busy === "save"} disabled={!valid} onClick={submit}>{cat ? t("Save category", "保存分类") : t("Create category", "创建分类")}</Button>
      </>}>
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <div className="flex items-center gap-3 rounded-lg border border-border bg-surface-2 px-3 py-2.5">
          <CatIcon icon={f.icon} color={f.color} className="size-9" />
          <div className="min-w-0">
            <p className="truncate text-[14px] font-semibold text-fg">{f.name.trim() || t("Category name", "分类名称")}</p>
            <p className="truncate text-[12px] text-fg-3">{[f.name_zh.trim(), kindLabel(effectiveKind, t), parent ? t(`under ${name(parent)}`, `属于 ${name(parent)}`) : t("Top-level group", "顶级分组")].filter(Boolean).join(" · ")}</p>
          </div>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={t("Category name", "分类名称")} htmlFor="cat-name">
            <Input id="cat-name" autoFocus maxLength={80} value={f.name} onChange={(e) => set("name", e.target.value)} placeholder={t("e.g. Coffee", "例如：Coffee")} />
          </Field>
          <Field label={t("Chinese name", "中文名称")} htmlFor="cat-zh">
            <Input id="cat-zh" maxLength={80} value={f.name_zh} onChange={(e) => set("name_zh", e.target.value)} placeholder={t("e.g. 咖啡", "例如：咖啡")} />
          </Field>
          <Field label={t("Parent", "上级分类")} hint={hasKids ? t("This category has subcategories, so it stays top-level.", "该分类包含子分类，因此必须保持为顶级。") : cat ? t("Only groups of the same kind are listed.", "仅列出相同类别的分组。") : undefined}>
            <Select value={f.parent_id} onChange={chooseParent} options={parentOpts} allowEmpty emptyLabel={t("None — top-level group", "无 — 顶级分组")} disabled={hasKids}
              ariaLabel={t("Parent", "上级分类")} placeholder={t("None — top-level group", "无 — 顶级分组")} />
          </Field>
          <Field label={t("Kind", "类别")} hint={childLevel ? t("Inherited from the parent.", "继承自上级分类。") : cat ? t("The kind can't be changed after creation.", "类别创建后不可更改。") : undefined}>
            {childLevel || cat ? <Input value={kindLabel(effectiveKind, t)} disabled aria-label={t("Kind", "类别")} />
              : <Select value={f.kind} onChange={(v) => set("kind", v)} ariaLabel={t("Kind", "类别")} options={KINDS.map((k) => ({ value: k.value, label: t(k.en, k.zh) }))} />}
          </Field>
          <Field label={t("Colour", "颜色")}>
            <div className="flex flex-wrap items-center gap-1.5">
              <input type="color" value={f.color} onChange={(e) => { set("color", e.target.value); setTouched((x) => ({ ...x, color: true })); }}
                aria-label={t("Custom colour", "自定义颜色")} className="h-8 w-10 cursor-pointer rounded-md border border-border-strong bg-surface p-0.5" />
              {SWATCHES.map((c) => (
                <button key={c} type="button" aria-label={c} aria-pressed={f.color.toLowerCase() === c.toLowerCase()} onClick={() => { set("color", c); setTouched((x) => ({ ...x, color: true })); }}
                  className={cn("size-6 rounded-full border-2 border-surface ring-1 ring-border transition-shadow", f.color.toLowerCase() === c.toLowerCase() && "ring-2 ring-fg")} style={{ background: c }} />
              ))}
            </div>
          </Field>
          <Field label={t("Display order", "显示顺序")} hint={t("Lower numbers appear first.", "数字越小越靠前。")} htmlFor="cat-order">
            <Input id="cat-order" type="number" step={1} value={f.sort_order} onChange={(e) => set("sort_order", e.target.value)} className="num" />
          </Field>
        </div>
        <Field label={t("Icon", "图标")}>
          <div className="grid grid-cols-8 gap-1 sm:grid-cols-12" role="group" aria-label={t("Icon", "图标")}>
            {[...Object.keys(ICONS), ...(f.icon && !ICONS[f.icon] ? [f.icon] : [])].map((k) => {
              const I = ICONS[k] || Tag;
              const on = f.icon === k;
              return (
                <Tip key={k} content={humanize(k.replace(/-/g, " "))}>
                  <button type="button" aria-label={humanize(k.replace(/-/g, " "))} aria-pressed={on} onClick={() => { set("icon", k); setTouched((x) => ({ ...x, icon: true })); }}
                    className={cn("flex h-8 items-center justify-center rounded-md border text-fg-2 hover:bg-surface-3", on ? "border-primary bg-primary-soft text-primary-soft-fg" : "border-transparent")}>
                    <I className="size-4" />
                  </button>
                </Tip>
              );
            })}
          </div>
        </Field>
        {effectiveKind === "expense" && (
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={<>{t("Essential spending", "必需支出")}<span className="font-normal text-fg-3">{inherited("essential")}</span></>} hint={t("Used to split needs from wants.", "用于区分必需与非必需支出。")}>
              <Segmented value={f.essential} onChange={(v) => set("essential", v)} options={triOpts(!childLevel)} />
            </Field>
            <Field label={<>{t("Fixed cost", "固定支出")}<span className="font-normal text-fg-3">{inherited("fixed")}</span></>} hint={t("Bills that rarely change month to month.", "每月金额基本不变的账单。")}>
              <Segmented value={f.fixed} onChange={(v) => set("fixed", v)} options={triOpts(!childLevel)} />
            </Field>
          </div>
        )}
        {cat?.default_txn_type && <DefaultType k={cat.default_txn_type} />}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

function DefaultType({ k }: { k: string }) {
  const t = useT();
  const label = useTypeLabel();
  return <p className="text-[12px] text-fg-3">{t("Default transaction type", "默认交易类型")}: <span className="text-fg-2">{label(k)}</span></p>;
}

function MergeDialog({ src, all, onClose }: { src: Cat; all: Cat[]; onClose: () => void }) {
  const t = useT();
  const name = useCatName();
  const confirm = useConfirm();
  const { run, busy } = useAction();
  const [into, setInto] = useState("");
  const parents = all.filter((c) => !c.parent_id);
  const options: Option[] = [];
  for (const p of parents.filter((c) => c.kind === src.kind)) {
    const g = name(p);
    if (p.id !== src.id && !p.is_archived) options.push({ value: String(p.id), label: g, group: g, color: p.color, hint: String(p.transaction_count) });
    for (const c of all.filter((x) => x.parent_id === p.id && x.id !== src.id && !x.is_archived && p.id !== src.id)) {
      options.push({ value: String(c.id), label: name(c), group: g, color: c.color || p.color, hint: String(c.transaction_count) });
    }
  }
  const target = all.find((c) => String(c.id) === into);
  const kids = all.filter((c) => c.parent_id === src.id);
  const newParent = target ? (target.parent_id ? all.find((c) => c.id === target.parent_id) : target) : undefined;
  const n = src.transaction_count;

  const submit = async () => {
    if (!target) return;
    const ok = await confirm({
      danger: true, confirmLabel: t("Merge", "合并"),
      title: t(`Merge “${name(src)}” into “${name(target)}”?`, `将“${name(src)}”合并到“${name(target)}”？`),
      body: t(`${n} transaction${n === 1 ? "" : "s"} will move to “${name(target)}” and “${name(src)}” will be archived. This can't be undone automatically.`,
        `${n} 笔交易将移至“${name(target)}”，“${name(src)}”将被归档。此操作无法自动撤销。`),
    });
    if (!ok) return;
    const r = await run("merge", () => api.post<{ moved_transactions: number }>(`/api/categories/${src.id}/merge`, { into_category_id: target.id }),
      (r) => t(`Merged · ${r.moved_transactions} transactions moved`, `已合并 · 移动了 ${r.moved_transactions} 笔交易`));
    if (r) onClose();
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title={t("Merge category", "合并分类")}
      description={t("Combine two categories of the same kind.", "合并两个相同类别的分类。")}
      footer={<>
        <Button variant="ghost" onClick={onClose}>{t("Cancel", "取消")}</Button>
        <Button variant="danger" loading={busy === "merge"} disabled={!target} onClick={submit}><GitMerge />{t("Merge…", "合并…")}</Button>
      </>}>
      <div className="space-y-4">
        <div className="flex items-center gap-3 rounded-lg border border-border bg-surface-2 px-3 py-2.5">
          <CatIcon icon={src.icon} color={src.color} />
          <div className="min-w-0 flex-1">
            <p className="truncate text-[13.5px] font-semibold">{name(src)}</p>
            <p className="text-[12px] text-fg-3">{kindLabel(src.kind, t)} · {t(`${n} transactions`, `${n} 笔交易`)}</p>
          </div>
        </div>
        <Field label={t("Merge into", "合并到")}>
          <Combobox value={into} onChange={(v: string) => setInto(v === into ? "" : v)} options={options} placeholder={t("Choose the category to keep…", "选择要保留的分类…")} ariaLabel={t("Merge into", "合并到")} />
        </Field>
        <div className="rounded-lg border border-warning/30 bg-warning-soft/60 px-3 py-2.5 text-[12.5px] text-fg-2">
          <p className="mb-1 font-semibold text-warning">{t("What happens", "合并后会发生什么")}</p>
          <ul className="list-disc space-y-0.5 pl-4">
            <li>{t(`All ${n} transactions and any split allocations move to ${target ? `“${name(target)}”` : "the chosen category"}.`, `全部 ${n} 笔交易及拆分分配将移至${target ? `“${name(target)}”` : "所选分类"}。`)}</li>
            <li>{t("Merchants that default to this category will default to the new one.", "默认使用此分类的商户将改为默认使用新分类。")}</li>
            {kids.length > 0 && <li>{t(`Its ${kids.length} subcategories move under ${newParent ? `“${name(newParent)}”` : "the chosen group"}.`, `其 ${kids.length} 个子分类将移至${newParent ? `“${name(newParent)}”` : "所选分组"}下。`)}</li>}
            <li>{t(`“${name(src)}” is then archived. Reports and budgets are recalculated.`, `之后“${name(src)}”将被归档，报表和预算会重新计算。`)}</li>
          </ul>
        </div>
      </div>
    </Dialog>
  );
}

/* ================================================================== rules */
const FIELD_KIND: Record<string, "text" | "choice" | "number" | "date"> = {
  description: "text", merchant: "text", account_id: "choice", direction: "choice", currency: "choice", txn_type: "choice", amount: "number", date: "date",
};
const KIND_OPS: Record<string, string[]> = {
  text: ["contains", "not_contains", "starts_with", "equals", "regex", "in"],
  choice: ["equals", "in"],
  number: ["equals", "gt", "gte", "lt", "lte", "between"],
  date: ["between"],
};
const FIELD_LABEL: Record<string, [string, string]> = {
  description: ["Description", "描述"], merchant: ["Merchant", "商户"], account_id: ["Account", "账户"], direction: ["Direction", "方向"],
  currency: ["Currency", "币种"], amount: ["Amount", "金额"], txn_type: ["Transaction type", "交易类型"], date: ["Date", "日期"],
};
const OP_LABEL: Record<string, [string, string]> = {
  contains: ["contains", "包含"], not_contains: ["does not contain", "不包含"], starts_with: ["starts with", "开头为"], equals: ["is", "等于"],
  regex: ["matches pattern", "匹配正则"], in: ["is one of", "属于"], between: ["is between", "介于"], gt: ["is more than", "大于"],
  gte: ["is at least", "不小于"], lt: ["is less than", "小于"], lte: ["is at most", "不大于"],
};
const fieldLabel = (f: string, t: TFn) => (FIELD_LABEL[f] ? t(...FIELD_LABEL[f]) : humanize(f));
const opLabel = (o: string, t: TFn) => (OP_LABEL[o] ? t(...OP_LABEL[o]) : humanize(o));
const fieldKind = (f: string) => FIELD_KIND[f] || "text";
const opsFor = (field: string, current: string | undefined, server: string[]) => {
  const base = KIND_OPS[fieldKind(field)].filter((o) => !server.length || server.includes(o));
  return current && !base.includes(current) ? [...base, current] : base;
};
const emptyValue = (field: string, op: string) => (op === "between" ? ["", ""] : op === "in" && fieldKind(field) === "choice" ? [] : "");
const normalizeCond = (c: Cond): Cond => {
  const kind = fieldKind(c.field);
  if (c.op === "between") return { ...c, value: Array.isArray(c.value) ? [String(c.value[0] ?? ""), String(c.value[1] ?? "")] : ["", ""] };
  if (c.op === "in") {
    const list = (Array.isArray(c.value) ? c.value : String(c.value ?? "").split(",")).map((v: unknown) => String(v).trim()).filter(Boolean);
    return { ...c, value: kind === "choice" ? list : list.join(", ") };
  }
  return { ...c, value: c.value === null || c.value === undefined ? "" : String(c.value) };
};
const ACTION_KEYS = ["category_id", "txn_type", "purpose", "merchant_name", "tag_ids", "mark_exceptional", "mark_reimbursable", "exclude"];

/** Turns a stored condition into readable parts. */
function useDescribe() {
  const t = useT();
  const { lang } = useApp();
  const accounts = useAccounts(true).data || [];
  const typeLabel = useTypeLabel();
  const ref = useReference().data;
  const name = useCatName();
  const cats = useCategories(true).data || [];
  const tags = useTags().data || [];
  const val = (c: Cond, v: unknown): string => {
    if (c.field === "direction") return v === "in" ? t("money in", "流入") : v === "out" ? t("money out", "流出") : String(v);
    if (c.field === "account_id") return accounts.find((a) => String(a.id) === String(v))?.name || t(`account #${v}`, `账户 #${v}`);
    if (c.field === "txn_type") return typeLabel(String(v));
    if (c.field === "date") return fmtDate(String(v), lang);
    return String(v);
  };
  const cond = (c: Cond) => {
    const v = c.value;
    let value: string;
    if (c.op === "between" && Array.isArray(v)) value = `${val(c, v[0])} – ${val(c, v[1])}`;
    else if (Array.isArray(v)) value = v.map((x) => val(c, x)).join(", ");
    else value = fieldKind(c.field) === "text" ? `“${v}”` : val(c, v);
    return { field: fieldLabel(c.field, t), op: opLabel(c.op, t), value };
  };
  const purposeLabel = (k: string) => (lang === "zh" ? PURPOSE_ZH[k] : undefined) || ref?.purposes.find((p) => p.key === k)?.label || humanize(k);
  const actions = (a: Record<string, any>) => {
    const out: { key: string; node: ReactNode }[] = [];
    if (a.category_id) {
      const c = cats.find((x) => x.id === Number(a.category_id));
      out.push({ key: "cat", node: <><Dot color={c?.color} />{c ? name(c) : t(`Category #${a.category_id}`, `分类 #${a.category_id}`)}{c?.is_archived ? ` (${t("archived", "已归档")})` : ""}</> });
    }
    if (a.txn_type) out.push({ key: "type", node: <>{t("Type", "类型")}: {typeLabel(a.txn_type)}</> });
    if (a.purpose) out.push({ key: "purpose", node: <>{t("Purpose", "用途")}: {purposeLabel(a.purpose)}</> });
    if (a.merchant_name) out.push({ key: "m", node: <>{t("Merchant", "商户")} → <span className="sensitive">{a.merchant_name}</span></> });
    for (const id of a.tag_ids || []) {
      const tg = tags.find((x) => x.id === Number(id));
      out.push({ key: "tag" + id, node: <><Tag className="size-3" />{tg?.name || `#${id}`}</> });
    }
    if (a.mark_exceptional) out.push({ key: "exc", node: t("Mark exceptional", "标记为非经常性") });
    if (a.mark_reimbursable) out.push({ key: "reimb", node: t("Mark reimbursable", "标记为可报销") });
    if (a.exclude) out.push({ key: "excl", node: t("Exclude from analytics", "从分析中排除") });
    return out;
  };
  return { cond, actions };
}

function RulesPanel({ q, cats }: { q: UseQueryResult<RulesResp>; cats: Cat[] }) {
  const t = useT();
  const confirm = useConfirm();
  const describe = useDescribe();
  const { busy, run, refresh } = useAction();
  const [search, setSearch] = useState("");
  const [editing, setEditing] = useState<{ rule?: Rule; copy?: boolean; key: number } | null>(null);
  const [applying, setApplying] = useState<number | null>(null);
  const rules = useMemo(() => [...(q.data?.rules || [])].sort((a, b) => a.priority - b.priority || a.id - b.id), [q.data]);
  const s = search.trim().toLowerCase();
  const shown = rules.filter((r) => !s || JSON.stringify([r.name, r.conditions.map((c) => c.value), r.actions.merchant_name]).toLowerCase().includes(s));

  const applyExisting = async (r: Rule) => {
    setApplying(r.id);
    try {
      const res = await api.post<TestResult>("/api/rules/test", { name: r.name, priority: r.priority, enabled: r.enabled, match_all: r.match_all, conditions: r.conditions, actions: r.actions });
      const ok = await confirm({
        title: t("Apply rules to existing transactions?", "将规则应用到已有交易？"),
        confirmLabel: t("Apply now", "立即应用"),
        body: (
          <div className="space-y-2">
            <p>{t(`“${r.name}” matches ${res.matches} of your latest 5,000 transactions${res.locked_excluded ? `, including ${res.locked_excluded} you confirmed (those never change)` : ""}.`,
              `“${r.name}”匹配最近 5,000 笔交易中的 ${res.matches} 笔${res.locked_excluded ? `，其中 ${res.locked_excluded} 笔已由您确认（不会被更改）` : ""}。`)}</p>
            <p>{t("All enabled rules are re-run, in priority order, on every transaction you haven't confirmed.", "系统将按优先级对所有未确认的交易重新运行全部已启用规则。")}</p>
            {!r.enabled && <p className="text-warning">{t("This rule is disabled, so it won't be applied until you enable it.", "此规则已停用，启用前不会被应用。")}</p>}
          </div>
        ),
      });
      if (!ok) return;
      const out = await api.patch<{ applied: number }>(`/api/rules/${r.id}`, { apply_existing: true });
      toast.success(t(`Rules applied · ${out.applied} unconfirmed transactions re-checked`, `规则已应用 · 重新检查了 ${out.applied} 笔未确认交易`));
      await refresh();
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setApplying(null);
    }
  };

  const remove = async (r: Rule) => {
    const ok = await confirm({
      danger: true, confirmLabel: t("Delete rule", "删除规则"), title: t(`Delete “${r.name}”?`, `删除“${r.name}”？`),
      body: t("Transactions it already classified keep their current category. Future imports won't use this rule.", "已由该规则分类的交易会保留当前分类，之后的导入将不再使用此规则。"),
    });
    if (ok) await run("del" + r.id, () => api.del(`/api/rules/${r.id}`), t("Rule deleted", "规则已删除"));
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <SearchInput className="w-full sm:w-[280px]" value={search} onChange={setSearch} placeholder={t("Search rules", "搜索规则")} />
        <p className="text-[12.5px] text-fg-3 sm:flex-1">{t("Rules run in priority order (lowest number first); the first match wins. Confirmed transactions are never changed.", "规则按优先级执行（数字越小越先），首个匹配的规则生效。已确认的交易不会被更改。")}</p>
        <Button size="sm" variant="primary" onClick={() => setEditing({ key: Date.now() })} disabled={!q.data}><Plus />{t("New rule", "新建规则")}</Button>
      </div>
      {q.error ? <Card><ErrorState error={q.error} onRetry={() => q.refetch()} /></Card>
        : q.isLoading ? <LoadingBlock h={260} />
        : !rules.length ? (
          <Card><EmptyState icon={<Workflow />} title={t("No rules yet", "暂无规则")}
            body={t("Rules classify matching transactions automatically, e.g. “description contains GRAB → Transport”. Test a rule against your history before saving.", "规则会自动分类匹配的交易，例如“描述包含 GRAB → 交通”。保存前可先用历史交易测试。")}
            action={<Button size="sm" variant="primary" onClick={() => setEditing({ key: Date.now() })}><Plus />{t("New rule", "新建规则")}</Button>} /></Card>
        ) : !shown.length ? (
          <Card><EmptyState compact title={t("No rules match your search", "没有匹配的规则")} action={<Button size="sm" variant="outline" onClick={() => setSearch("")}>{t("Clear search", "清除搜索")}</Button>} /></Card>
        ) : (
          <Card className="divide-y divide-border overflow-hidden">
            {shown.map((r) => {
              const acts = describe.actions(r.actions || {});
              return (
                <div key={r.id} className={cn("flex flex-col gap-2 px-4 py-3 md:flex-row md:items-center md:gap-4", !r.enabled && "bg-surface-2/60")}>
                  <div className="flex min-w-0 flex-1 gap-3">
                    <Tip content={t("Priority — lower runs first", "优先级 — 数字越小越先执行")}>
                      <span className="num mt-0.5 h-6 min-w-9 shrink-0 rounded-md bg-surface-3 px-1.5 text-center text-[12px] font-medium leading-6 text-fg-2">{r.priority}</span>
                    </Tip>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <button type="button" className="min-w-0 truncate text-left text-[13.5px] font-semibold text-fg hover:text-primary" onClick={() => setEditing({ rule: r, key: Date.now() })}>{r.name}</button>
                        {!r.enabled && <Badge tone="neutral">{t("Off", "已停用")}</Badge>}
                      </div>
                      <div className="mt-1.5 flex flex-wrap items-center gap-1 text-[12px]">
                        <span className="w-9 shrink-0 text-fg-3">{t("If", "如果")}</span>
                        {r.conditions.map((c, i) => {
                          const d = describe.cond(c);
                          return (
                            <span key={i} className="inline-flex min-w-0 max-w-full items-center gap-1">
                              {i > 0 && <span className="px-0.5 text-[11px] font-medium uppercase text-fg-3">{r.match_all ? t("and", "且") : t("or", "或")}</span>}
                              <span className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-md bg-surface-3 px-1.5 py-0.5">
                                <span className="shrink-0 text-fg-2">{d.field}</span>
                                <span className="shrink-0 text-fg-3">{d.op}</span>
                                <span className="truncate font-medium text-fg sensitive">{d.value}</span>
                              </span>
                            </span>
                          );
                        })}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-1 text-[12px]">
                        <span className="w-9 shrink-0 text-fg-3">{t("Then", "则")}</span>
                        {acts.length ? acts.map((a) => (
                          <span key={a.key} className="inline-flex max-w-full items-center gap-1 truncate rounded-md border border-border px-1.5 py-0.5 text-fg-2">{a.node}</span>
                        )) : <span className="text-fg-3">—</span>}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center justify-between gap-3 pl-12 md:justify-end md:pl-0">
                    <div className="text-right text-[11.5px] leading-tight text-fg-3">
                      <span className="num block text-[12.5px] text-fg-2">{t(`${r.match_count ?? 0} matches`, `匹配 ${r.match_count ?? 0} 次`)}</span>
                      {r.last_matched_at ? t(`last ${fmtDate(r.last_matched_at, "en")}`, `最近 ${fmtDate(r.last_matched_at, "zh")}`) : t("not matched yet", "尚未匹配")}
                    </div>
                    <div className="flex items-center gap-1">
                      <Switch checked={r.enabled} disabled={busy === "en" + r.id} label={r.enabled ? t(`Disable ${r.name}`, `停用 ${r.name}`) : t(`Enable ${r.name}`, `启用 ${r.name}`)}
                        onChange={(v) => void run("en" + r.id, () => api.patch(`/api/rules/${r.id}`, { enabled: v }), v ? t("Rule enabled", "规则已启用") : t("Rule disabled", "规则已停用"))} />
                      <RowMenu label={t(`Actions for ${r.name}`, `${r.name} 的操作`)} items={[
                        { label: t("Edit and test", "编辑与测试"), icon: <Pencil />, onSelect: () => setEditing({ rule: r, key: Date.now() }) },
                        { label: applying === r.id ? t("Applying…", "应用中…") : t("Apply to existing transactions", "应用到已有交易"), icon: <Repeat />, disabled: applying !== null, onSelect: () => void applyExisting(r) },
                        { label: t("Duplicate", "复制"), icon: <Copy />, onSelect: () => setEditing({ rule: r, copy: true, key: Date.now() }) },
                        { separator: true, label: "" },
                        { label: t("Delete rule", "删除规则"), icon: <Trash2 />, danger: true, onSelect: () => void remove(r) },
                      ]} />
                    </div>
                  </div>
                </div>
              );
            })}
          </Card>
        )}
      {editing && q.data && (
        <RuleDialog key={editing.key} rule={editing.rule} copy={editing.copy} meta={q.data} cats={cats} onClose={() => setEditing(null)}
          nextPriority={rules.length ? Math.max(...rules.map((r) => r.priority)) + 10 : 100} />
      )}
    </div>
  );
}

function RuleDialog({ rule, copy, meta, cats, onClose, nextPriority }: {
  rule?: Rule; copy?: boolean; meta: RulesResp; cats: Cat[]; onClose: () => void; nextPriority: number;
}) {
  const t = useT();
  const { lang } = useApp();
  const name = useCatName();
  const confirm = useConfirm();
  const refresh = useInvalidateAll();
  const ref = useReference().data;
  const accounts = useAccounts().data || [];
  const typeOpts = useTxnTypeOptions();
  const purposeOpts = usePurposeOptions();
  const catOptsBase = useCategoryOptions();
  const tags = useTags().data || [];
  const editingId = copy ? undefined : rule?.id;
  const a0 = rule?.actions || {};
  const [ruleName, setRuleName] = useState(rule ? (copy ? `${rule.name} ${t("(copy)", "（副本）")}` : rule.name) : "");
  const [priority, setPriority] = useState(String(rule?.priority ?? nextPriority));
  const [enabled, setEnabled] = useState(rule?.enabled ?? true);
  const [matchAll, setMatchAll] = useState(rule?.match_all ?? true);
  const [conds, setConds] = useState<Cond[]>(() => (rule?.conditions?.length ? rule.conditions.map(normalizeCond) : [{ field: "description", op: "contains", value: "" }]));
  const [acts, setActs] = useState({
    category_id: a0.category_id ? String(a0.category_id) : "", txn_type: a0.txn_type || "", purpose: a0.purpose || "", merchant_name: a0.merchant_name || "",
    tag_ids: ((a0.tag_ids || []) as unknown[]).map(String), mark_exceptional: !!a0.mark_exceptional, mark_reimbursable: !!a0.mark_reimbursable, exclude: !!a0.exclude,
  });
  const [applyExisting, setApplyExisting] = useState(false);
  const [test, setTest] = useState<{ result: TestResult; sig: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const fields = meta.fields.length ? meta.fields : Object.keys(FIELD_KIND);

  const catOpts = useMemo(() => {
    if (!acts.category_id || catOptsBase.some((o) => o.value === acts.category_id)) return catOptsBase;
    const c = cats.find((x) => String(x.id) === acts.category_id);
    return [...catOptsBase, { value: acts.category_id, label: c ? `${name(c)} (${t("archived", "已归档")})` : `#${acts.category_id}`, group: t("Archived", "已归档"), color: c?.color }];
  }, [catOptsBase, acts.category_id, cats, name, t]);

  const choiceOpts = (field: string): Option[] => {
    if (field === "direction") return [{ value: "out", label: t("Money out", "流出") }, { value: "in", label: t("Money in", "流入") }];
    if (field === "account_id") return accounts.map((a) => ({ value: String(a.id), label: a.name, hint: a.institution || undefined }));
    if (field === "txn_type") return typeOpts;
    if (field === "currency") return (ref?.currencies || ["SGD"]).map((c) => ({ value: c, label: c }));
    return [];
  };

  const updateCond = (i: number, patch: Partial<Cond>) => setConds((cs) => cs.map((c, j) => (j === i ? { ...c, ...patch } : c)));
  const setField = (i: number, field: string) => {
    const op = opsFor(field, undefined, meta.operators)[0] || "equals";
    updateCond(i, { field, op, value: emptyValue(field, op) });
  };
  const setOp = (i: number, op: string) => {
    const c = conds[i];
    const wasList = Array.isArray(c.value);
    const nextEmpty = emptyValue(c.field, op);
    const keep = Array.isArray(nextEmpty) === wasList && (op === "between") === (c.op === "between");
    updateCond(i, { op, value: keep ? c.value : nextEmpty });
  };

  const build = (forTest = false) => {
    if (!forTest && !ruleName.trim()) throw new Error(t("Give the rule a name", "请填写规则名称"));
    const pr = Number(priority);
    if (!Number.isInteger(pr)) throw new Error(t("Priority must be a whole number", "优先级必须是整数"));
    const conditions = conds.map((c) => {
      const label = fieldLabel(c.field, t);
      const bad = (): never => { throw new Error(t(`Complete the “${label}” condition`, `请完成“${label}”条件`)); };
      const kind = fieldKind(c.field);
      if (c.op === "between") {
        const [lo, hi] = (Array.isArray(c.value) ? c.value : ["", ""]).map((x: string) => String(x).trim());
        if (!lo || !hi) bad();
        if (kind === "number") {
          if (!Number.isFinite(Number(lo)) || !Number.isFinite(Number(hi))) bad();
          if (Number(lo) > Number(hi)) throw new Error(t("The lower amount must not exceed the upper amount", "下限金额不能大于上限金额"));
        }
        if (kind === "date" && lo > hi) throw new Error(t("The start date must be on or before the end date", "开始日期不能晚于结束日期"));
        return { field: c.field, op: c.op, value: [lo, hi] };
      }
      if (c.op === "in") {
        const list = Array.isArray(c.value) ? c.value.filter(Boolean) : String(c.value).split(",").map((x) => x.trim()).filter(Boolean);
        if (!list.length) bad();
        return { field: c.field, op: c.op, value: c.field === "account_id" ? list.map(Number) : list };
      }
      const raw = String(c.value ?? "");
      if (!raw.trim()) bad();
      if (kind === "number" && !Number.isFinite(Number(raw.trim()))) bad();
      return { field: c.field, op: c.op, value: c.field === "account_id" ? Number(raw) : kind === "number" ? raw.trim() : raw };
    });
    const actions: Record<string, any> = { ...(rule?.actions || {}) };
    const put = (k: string, v: unknown) => {
      if (v === null || v === undefined || v === "" || v === false || (Array.isArray(v) && !v.length)) delete actions[k];
      else actions[k] = v;
    };
    put("category_id", acts.category_id ? Number(acts.category_id) : null);
    put("txn_type", acts.txn_type || null);
    put("purpose", acts.purpose || null);
    put("merchant_name", acts.merchant_name.trim() || null);
    put("tag_ids", acts.tag_ids.map(Number));
    put("mark_exceptional", acts.mark_exceptional);
    put("mark_reimbursable", acts.mark_reimbursable);
    put("exclude", acts.exclude);
    if (!ACTION_KEYS.some((k) => actions[k] !== undefined)) throw new Error(t("Choose at least one action under “Then”", "请在“则执行”中至少选择一个操作"));
    return { name: ruleName.trim() || "Rule", priority: pr, enabled, match_all: matchAll, conditions, actions };
  };
  let sig = "";
  let testProblem = "";
  let problem = "";
  try {
    const b = build(true);
    sig = JSON.stringify([b.match_all, b.conditions, b.actions]);
  } catch (e) {
    testProblem = errMsg(e);
  }
  try {
    build();
  } catch (e) {
    problem = errMsg(e);
  }
  const stale = !!test && test.sig !== sig;

  const runTest = async () => {
    let body;
    try {
      body = build(true);
    } catch (e) {
      return toast.error(errMsg(e));
    }
    setTesting(true);
    try {
      const result = await api.post<TestResult>("/api/rules/test", body);
      setTest({ result, sig });
      return result;
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setTesting(false);
    }
  };

  const save = async () => {
    let body;
    try {
      body = build();
    } catch (e) {
      return toast.error(errMsg(e));
    }
    setSaving(true);
    try {
      if (applyExisting) {
        const result = await api.post<TestResult>("/api/rules/test", body);
        setTest({ result, sig });
        const ok = await confirm({
          title: t("Save and apply to existing transactions?", "保存并应用到已有交易？"),
          confirmLabel: t("Save and apply", "保存并应用"),
          body: (
            <div className="space-y-2">
              <p>{t(`This rule matches ${result.matches} of your latest 5,000 transactions${result.locked_excluded ? ` (${result.locked_excluded} confirmed by you won't change)` : ""}.`,
                `此规则匹配最近 5,000 笔交易中的 ${result.matches} 笔${result.locked_excluded ? `（其中 ${result.locked_excluded} 笔已确认，不会更改）` : ""}。`)}</p>
              <p>{t("All enabled rules will be re-run on every unconfirmed transaction.", "所有已启用规则将对每笔未确认交易重新运行。")}</p>
            </div>
          ),
        });
        if (!ok) return;
      }
      const payload = { ...body, apply_existing: applyExisting };
      const r = editingId ? await api.patch<{ applied: number }>(`/api/rules/${editingId}`, payload) : await api.post<{ applied: number }>("/api/rules", payload);
      toast.success(applyExisting
        ? t(`Rule saved · ${r.applied} unconfirmed transactions re-checked`, `规则已保存 · 重新检查了 ${r.applied} 笔未确认交易`)
        : editingId ? t("Rule saved", "规则已保存") : t("Rule created", "规则已创建"));
      await refresh();
      onClose();
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setSaving(false);
    }
  };

  const valueEditor = (c: Cond, i: number) => {
    const kind = fieldKind(c.field);
    const aria = t("Matching value", "匹配值");
    if (c.op === "between") {
      const [lo, hi] = Array.isArray(c.value) ? c.value : ["", ""];
      const type = kind === "date" ? "date" : "number";
      return (
        <div className="flex min-w-0 items-center gap-1.5">
          <Input type={type} step={type === "number" ? "0.01" : undefined} min={type === "number" ? 0 : undefined} className="num min-w-0" value={lo}
            aria-label={aria} placeholder={type === "number" ? t("From", "从") : undefined} onChange={(e) => updateCond(i, { value: [e.target.value, hi] })} />
          <span className="shrink-0 text-[12px] text-fg-3">{t("and", "至")}</span>
          <Input type={type} step={type === "number" ? "0.01" : undefined} min={type === "number" ? 0 : undefined} className="num min-w-0" value={hi}
            aria-label={t("Upper value", "上限值")} placeholder={type === "number" ? t("To", "到") : undefined} onChange={(e) => updateCond(i, { value: [lo, e.target.value] })} />
        </div>
      );
    }
    if (kind === "choice" && (c.op === "equals" || c.op === "in")) {
      const opts = choiceOpts(c.field);
      if (c.op === "in") return <Combobox multiple value={Array.isArray(c.value) ? c.value : []} onChange={(v: string[]) => updateCond(i, { value: v })} options={opts} ariaLabel={aria} placeholder={t("Choose values…", "选择值…")} />;
      return <Combobox value={String(c.value || "")} onChange={(v: string) => updateCond(i, { value: v })} options={opts} ariaLabel={aria} placeholder={t("Choose…", "请选择…")} />;
    }
    if (kind === "number") {
      return <Input type="number" min={0} step="0.01" inputMode="decimal" className="num" value={String(c.value ?? "")} aria-label={aria} placeholder="0.00" onChange={(e) => updateCond(i, { value: e.target.value })} />;
    }
    return (
      <Input value={String(c.value ?? "")} aria-label={aria} className={cn(c.op === "regex" && "font-mono text-[12.5px]")}
        placeholder={c.op === "in" ? t("Values, separated by commas", "多个值用逗号分隔") : c.op === "regex" ? t("Regular expression, e.g. ^GRAB", "正则表达式，例如 ^GRAB") : t("Matching value", "匹配值")}
        onChange={(e) => updateCond(i, { value: e.target.value })} />
    );
  };

  const res = test?.result;
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} size="lg"
      title={editingId ? t("Edit rule", "编辑规则") : t("New rule", "新建规则")}
      description={t("Rules run before merchant defaults and learned history. Transactions you confirmed are never changed.", "规则优先于商户默认分类和历史学习执行。您确认过的交易不会被更改。")}
      footer={<>
        {problem && <span className="mr-auto hidden min-w-0 truncate text-[12px] text-fg-3 sm:block" title={problem}>{problem}</span>}
        <Button variant="ghost" onClick={onClose}>{t("Cancel", "取消")}</Button>
        <Button variant="primary" loading={saving} disabled={!!problem} onClick={save}>{editingId ? t("Save rule", "保存规则") : t("Create rule", "创建规则")}</Button>
      </>}>
      <div className="space-y-5">
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_120px_auto]">
          <Field label={t("Rule name", "规则名称")} htmlFor="rule-name">
            <Input id="rule-name" autoFocus maxLength={120} value={ruleName} onChange={(e) => setRuleName(e.target.value)} placeholder={t("e.g. Grab rides → Transport", "例如：Grab 乘车 → 交通")} />
          </Field>
          <Field label={t("Priority", "优先级")} hint={t("Lower runs first", "越小越先执行")} htmlFor="rule-priority">
            <Input id="rule-priority" type="number" step={1} className="num" value={priority} onChange={(e) => setPriority(e.target.value)} />
          </Field>
          <Field label={t("Enabled", "启用")}>
            <div className="flex h-9 items-center"><Switch checked={enabled} onChange={setEnabled} label={t("Enabled", "启用")} /></div>
          </Field>
        </div>

        <section>
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-[12px] font-semibold text-fg-3">{t("If a transaction matches", "如果交易符合")}</h3>
            <Segmented size="xs" value={matchAll ? "all" : "any"} onChange={(v) => setMatchAll(v === "all")}
              options={[{ value: "all", label: t("All conditions", "全部条件") }, { value: "any", label: t("Any condition", "任一条件") }]} />
          </div>
          <div className="mb-1 hidden grid-cols-[150px_150px_minmax(0,1fr)_28px] gap-2 px-0.5 text-[11.5px] font-medium text-fg-3 sm:grid">
            <span>{t("Field", "字段")}</span><span>{t("Comparison", "比较")}</span><span>{t("Value", "值")}</span><span />
          </div>
          <div className="space-y-2">
            {conds.map((c, i) => (
              <div key={i} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_28px] gap-2 rounded-md border border-border p-2 sm:grid-cols-[150px_150px_minmax(0,1fr)_28px] sm:border-0 sm:p-0">
                <Select size="md" value={c.field} onChange={(v) => setField(i, v)} ariaLabel={t("Field", "字段")}
                  options={[...fields, ...(fields.includes(c.field) ? [] : [c.field])].map((f) => ({ value: f, label: fieldLabel(f, t) }))} />
                <Select size="md" value={c.op} onChange={(v) => setOp(i, v)} ariaLabel={t("Comparison", "比较")}
                  options={opsFor(c.field, c.op, meta.operators).map((o) => ({ value: o, label: opLabel(o, t) }))} />
                <div className="col-span-2 min-w-0 sm:col-span-1 sm:row-auto">{valueEditor(c, i)}</div>
                <Button variant="ghost" size="icon-sm" className="col-start-3 row-start-1 mt-1 sm:col-start-auto sm:row-start-auto" disabled={conds.length === 1}
                  aria-label={t("Remove condition", "移除条件")} onClick={() => setConds((cs) => cs.filter((_, j) => j !== i))}><X /></Button>
              </div>
            ))}
          </div>
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
            <Button size="sm" variant="ghost" onClick={() => setConds((cs) => [...cs, { field: "description", op: "contains", value: "" }])}><Plus />{t("Add condition", "添加条件")}</Button>
            <p className="text-[11.5px] text-fg-3">{t("Text matching ignores letter case. Amounts are absolute values in the transaction's currency.", "文本匹配不区分大小写。金额为交易币种的绝对值。")}</p>
          </div>
        </section>

        <section>
          <h3 className="mb-2 text-[12px] font-semibold text-fg-3">{t("Then", "则执行")}</h3>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t("Assign category", "指定分类")}>
              <div className="flex gap-1.5">
                <Combobox value={acts.category_id} onChange={(v: string) => setActs((a) => ({ ...a, category_id: v === a.category_id ? "" : v }))} options={catOpts}
                  placeholder={t("Don't change", "不更改")} ariaLabel={t("Assign category", "指定分类")} />
                {acts.category_id && <Button variant="ghost" size="icon" aria-label={t("Clear category", "清除分类")} onClick={() => setActs((a) => ({ ...a, category_id: "" }))}><X /></Button>}
              </div>
            </Field>
            <Field label={t("Transaction type", "交易类型")} hint={!acts.txn_type && acts.category_id ? t("Defaults to the category's usual type.", "默认使用该分类的常用类型。") : undefined}>
              <div className="flex gap-1.5">
                <Combobox value={acts.txn_type} onChange={(v: string) => setActs((a) => ({ ...a, txn_type: v === a.txn_type ? "" : v }))} options={typeOpts}
                  placeholder={t("Automatic", "自动")} ariaLabel={t("Transaction type", "交易类型")} />
                {acts.txn_type && <Button variant="ghost" size="icon" aria-label={t("Clear type", "清除类型")} onClick={() => setActs((a) => ({ ...a, txn_type: "" }))}><X /></Button>}
              </div>
            </Field>
            <Field label={t("Purpose", "用途")}>
              <Select value={acts.purpose} onChange={(v) => setActs((a) => ({ ...a, purpose: v }))} options={purposeOpts} allowEmpty emptyLabel={t("Don't set", "不设置")}
                placeholder={t("Don't set", "不设置")} ariaLabel={t("Purpose", "用途")} />
            </Field>
            <Field label={t("Rename merchant to", "商户重命名为")} htmlFor="rule-merchant">
              <Input id="rule-merchant" maxLength={160} value={acts.merchant_name} onChange={(e) => setActs((a) => ({ ...a, merchant_name: e.target.value }))} placeholder={t("Keep detected merchant", "保留识别的商户")} />
            </Field>
            <Field label={t("Add tags", "添加标签")} className="sm:col-span-2">
              <Combobox multiple value={acts.tag_ids} onChange={(v: string[]) => setActs((a) => ({ ...a, tag_ids: v }))} ariaLabel={t("Add tags", "添加标签")}
                options={tags.map((tg) => ({ value: String(tg.id), label: tg.name, color: tg.color }))} placeholder={tags.length ? t("No tags", "不添加") : t("No tags yet — create them in the Tags tab", "暂无标签 — 请在“标签”页创建")} />
            </Field>
          </div>
          <div className="mt-3 flex flex-wrap gap-x-5 gap-y-2 text-[13px] text-fg-2">
            {([
              ["mark_exceptional", t("Mark as exceptional (one-off)", "标记为非经常性（一次性）")],
              ["mark_reimbursable", t("Mark as reimbursable", "标记为可报销")],
              ["exclude", t("Exclude from analytics", "从分析中排除")],
            ] as const).map(([k, label]) => (
              <label key={k} className="flex cursor-pointer items-center gap-2">
                <Checkbox checked={acts[k]} onChange={(v) => setActs((a) => ({ ...a, [k]: v }))} label={label} />{label}
              </label>
            ))}
          </div>
        </section>

        <section className="rounded-lg border border-border bg-surface-2/60 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="text-[13px] font-medium text-fg">{t("Test before saving", "保存前测试")}</p>
              <p className="text-[12px] text-fg-3">{t("Checks your latest 5,000 transactions. Nothing is changed.", "检查最近 5,000 笔交易，不会修改任何数据。")}</p>
            </div>
            <Button size="sm" variant="outline" loading={testing} disabled={!!testProblem} onClick={() => void runTest()}><FlaskConical />{t("Test rule", "测试规则")}</Button>
          </div>
          {res && (
            <div className="mt-3">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px]">
                <span><b className="num">{res.matches.toLocaleString()}</b> {t("matching transactions", "笔匹配交易")}</span>
                {res.locked_excluded > 0 && <span className="text-fg-3">· {t(`${res.locked_excluded} confirmed — won't change`, `${res.locked_excluded} 笔已确认 — 不会更改`)}</span>}
                {stale && <Badge tone="warning">{t("Out of date — test again", "条件已更改，请重新测试")}</Badge>}
              </div>
              {res.sample.length ? (
                <div className="mt-2 max-h-[240px] overflow-auto rounded-md border border-border bg-surface">
                  <table className="data-table w-full text-[12.5px]">
                    <thead className="sticky top-0 bg-surface"><tr><th className="text-left">{t("Date", "日期")}</th><th className="text-left">{t("Description", "描述")}</th><th className="text-right">{t("Amount", "金额")}</th></tr></thead>
                    <tbody>
                      {res.sample.map((x) => (
                        <tr key={x.id}>
                          <td className="whitespace-nowrap text-fg-2">{fmtDate(x.date, lang)}</td>
                          <td className="max-w-[320px]">
                            <span className="flex min-w-0 items-center gap-1.5">
                              {x.locked && <Tip content={t("Confirmed by you — this rule won't change it", "已由您确认 — 此规则不会更改")}><Lock className="size-3 shrink-0 text-fg-3" aria-label={t("Confirmed", "已确认")} /></Tip>}
                              <span className="truncate sensitive" title={x.description}>{x.description}</span>
                            </span>
                          </td>
                          <td className="text-right"><Money minor={x.amount_minor} /></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : <p className="mt-2 text-[12.5px] text-fg-3">{t("No recent transactions match these conditions. Check the values, or the rule will only affect future imports.", "最近没有交易符合这些条件。请检查条件值，否则该规则只会作用于今后的导入。")}</p>}
              {res.matches > res.sample.length && <p className="mt-1 text-[11.5px] text-fg-3">{t(`Showing the first ${res.sample.length}.`, `仅显示前 ${res.sample.length} 笔。`)}</p>}
            </div>
          )}
        </section>

        <label className="flex cursor-pointer items-start gap-2 text-[13px] text-fg">
          <Checkbox className="mt-0.5" checked={applyExisting} onChange={setApplyExisting} label={t("Also apply to existing transactions", "同时应用到已有交易")} />
          <span>
            {t("Also apply to existing transactions", "同时应用到已有交易")}
            <span className="block text-[12px] text-fg-3">{t("Re-runs all enabled rules on transactions you haven't confirmed. You'll see the match count first.", "对所有未确认的交易重新运行全部已启用规则。执行前会先显示匹配数量。")}</span>
          </span>
        </label>
        {problem && <p className="text-[12px] text-fg-3 sm:hidden">{problem}</p>}
      </div>
    </Dialog>
  );
}

/* ================================================================== merchants */
const SOURCE: Record<string, [string, string, string]> = {
  user: ["Set by you", "您设置", "success"], builtin: ["Built-in", "内置", "neutral"], learned: ["Learned", "自动学习", "info"], ai: ["AI suggested", "AI 建议", "info"],
};

function MerchantsPanel({ cats }: { cats: Cat[] }) {
  const t = useT();
  const name = useCatName();
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<"all" | "none" | "confirmed">("all");
  const [editing, setEditing] = useState<Merchant | null>(null);
  const q2 = useDebounced(search.trim(), 250);
  const q = useQuery({
    queryKey: ["merchants", q2],
    queryFn: () => api.get<Merchant[]>("/api/merchants", { q: q2 || undefined, limit: 200 }),
    placeholderData: (prev) => prev,
  });
  const rows = (q.data || []).filter((m) => filter === "all" || (filter === "none" ? !m.category_id : m.is_confirmed));
  const catOf = (id: number | null) => (id ? cats.find((c) => c.id === id) : undefined);

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <SearchInput className="w-full sm:w-[280px]" value={search} onChange={setSearch} placeholder={t("Search merchants", "搜索商户")} />
        <div className="max-w-full overflow-x-auto">
          <Segmented value={filter} onChange={setFilter} options={[
            { value: "all", label: t("All", "全部") }, { value: "none", label: t("No default category", "无默认分类") }, { value: "confirmed", label: t("Confirmed", "已确认") },
          ]} />
        </div>
        <p className="text-[12.5px] text-fg-3 sm:ml-auto">{t("A merchant's default category is used when no rule matches.", "没有规则匹配时，使用商户的默认分类。")}</p>
      </div>
      {q.error ? <Card><ErrorState error={q.error} onRetry={() => q.refetch()} /></Card>
        : q.isLoading ? <LoadingBlock h={320} />
        : !rows.length ? (
          <Card><EmptyState compact icon={<Store />} title={q2 || filter !== "all" ? t("No merchants match", "没有匹配的商户") : t("No merchants yet", "暂无商户")}
            body={q2 || filter !== "all" ? t("Try a different search or filter.", "请尝试其他搜索词或筛选条件。") : t("Merchants are detected automatically when you import statements.", "导入账单时会自动识别商户。")}
            action={q2 || filter !== "all" ? <Button size="sm" variant="outline" onClick={() => { setSearch(""); setFilter("all"); }}>{t("Clear filters", "清除筛选")}</Button> : <Button size="sm" variant="primary" asChild><Link to="/import">{t("Import statements", "导入账单")}</Link></Button>} /></Card>
        ) : (
          <Card className="overflow-hidden">
            <div className="overflow-x-auto">
              <table className="data-table w-full min-w-[760px] text-[13px]">
                <thead>
                  <tr>
                    <th className="text-left">{t("Merchant", "商户")}</th>
                    <th className="text-left">{t("Default category", "默认分类")}</th>
                    <th className="text-left">{t("Mapping", "来源")}</th>
                    <th className="text-right">{t("Transactions", "交易笔数")}</th>
                    <th className="text-right">{t("Net total", "净额")}</th>
                    <th className="w-[76px]"><span className="sr-only">{t("Actions", "操作")}</span></th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((m) => {
                    const c = catOf(m.category_id);
                    const src = SOURCE[m.source || ""];
                    return (
                      <tr key={m.id}>
                        <td className="max-w-[300px]">
                          <span className="block truncate font-medium text-fg sensitive">{m.name}</span>
                          {m.aliases.length > 0 && <span className="block truncate text-[11.5px] text-fg-3 sensitive" title={m.aliases.join(" · ")}>{m.aliases.join(" · ")}</span>}
                        </td>
                        <td className="max-w-[220px]">
                          {m.category_id ? (
                            <span className="inline-flex min-w-0 items-center gap-1.5 text-[12.5px] text-fg-2"><Dot color={c?.color} /><span className="truncate">{c ? name(c) : m.category}</span></span>
                          ) : <span className="text-[12.5px] text-fg-3">{t("None", "无")}</span>}
                        </td>
                        <td className="whitespace-nowrap">
                          {src ? <Badge tone={m.is_confirmed ? "success" : src[2]}>{t(src[0], src[1])}</Badge> : <span className="text-fg-3">—</span>}
                        </td>
                        <td className="num text-right text-fg-2">
                          <Link to={ledger({ merchant_id: m.id })} className="hover:text-primary hover:underline">{m.transactions.toLocaleString()}</Link>
                        </td>
                        <td className="text-right"><Money minor={m.total_minor} /></td>
                        <td className="text-right">
                          <Button size="xs" variant="ghost" onClick={() => setEditing(m)} aria-label={t(`Edit ${m.name}`, `编辑 ${m.name}`)}><Pencil />{t("Edit", "编辑")}</Button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <p className="border-t border-border px-4 py-2 text-[11.5px] text-fg-3">
              {t(`Showing ${rows.length} merchant${rows.length === 1 ? "" : "s"}, most used first (up to 200). Search to find others.`, `显示 ${rows.length} 个商户，按使用次数排序（最多 200 个）。可搜索查找其他商户。`)}
              {q.isFetching && <span className="ml-2">{t("Updating…", "更新中…")}</span>}
            </p>
          </Card>
        )}
      {editing && <MerchantDialog key={editing.id} m={editing} onClose={() => setEditing(null)} />}
    </div>
  );
}

function MerchantDialog({ m, onClose }: { m: Merchant; onClose: () => void }) {
  const t = useT();
  const confirm = useConfirm();
  const refresh = useInvalidateAll();
  const catOpts = useCategoryOptions();
  const [nm, setNm] = useState(m.name);
  const [cat, setCat] = useState(m.category_id ? String(m.category_id) : "");
  const [apply, setApply] = useState(false);
  const [saving, setSaving] = useState(false);
  const valid = nm.trim().length > 0;

  const save = async () => {
    setSaving(true);
    try {
      const body: Record<string, unknown> = { category_id: cat ? Number(cat) : null };
      const newName = nm.trim();
      if (newName && newName !== m.name) {
        body.name = newName;
        const found = await api.get<Merchant[]>("/api/merchants", { q: newName, limit: 50 });
        const other = found.find((x) => x.name === newName && x.id !== m.id);
        if (other) {
          const ok = await confirm({
            danger: true, confirmLabel: t("Merge merchants", "合并商户"), title: t(`Merge into “${other.name}”?`, `合并到“${other.name}”？`),
            body: t(`A merchant named “${other.name}” already exists (${other.transactions} transactions). Renaming merges them: this merchant's ${m.transactions} transactions and its aliases move to “${other.name}”, and this merchant is removed.`,
              `已存在名为“${other.name}”的商户（${other.transactions} 笔交易）。重命名将合并两者：此商户的 ${m.transactions} 笔交易及别名会移至“${other.name}”，此商户将被删除。`),
          });
          if (!ok) return;
        }
      }
      if (apply) {
        body.apply_existing = true;
        const ok = await confirm({
          title: t("Update existing transactions?", "更新已有交易？"), confirmLabel: t("Save and update", "保存并更新"),
          body: t(`Re-classifies up to ${m.transactions} transactions from this merchant. Transactions you confirmed are never changed.`, `将重新分类此商户的最多 ${m.transactions} 笔交易。您确认过的交易不会被更改。`),
        });
        if (!ok) return;
      }
      await api.patch(`/api/merchants/${m.id}`, body);
      toast.success(t("Merchant saved", "商户已保存"));
      await refresh();
      onClose();
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()} title={t("Edit merchant", "编辑商户")}
      description={t("Rename the merchant and choose the category its transactions should default to.", "重命名商户，并选择其交易的默认分类。")}
      footer={<>
        <Button variant="ghost" onClick={onClose}>{t("Cancel", "取消")}</Button>
        <Button variant="primary" loading={saving} disabled={!valid} onClick={save}>{t("Save merchant", "保存商户")}</Button>
      </>}>
      <div className="space-y-4">
        <Field label={t("Merchant name", "商户名称")} htmlFor="m-name" hint={t("Using the name of another merchant merges the two.", "如使用其他商户的名称，两者将被合并。")}>
          <Input id="m-name" autoFocus maxLength={160} value={nm} onChange={(e) => setNm(e.target.value)} className="sensitive" />
        </Field>
        <Field label={t("Default category", "默认分类")}>
          <div className="flex gap-1.5">
            <Combobox value={cat} onChange={(v: string) => setCat(v === cat ? "" : v)} options={catOpts} placeholder={t("No default category", "无默认分类")} ariaLabel={t("Default category", "默认分类")} />
            {cat && <Button variant="ghost" size="icon" aria-label={t("Clear category", "清除分类")} onClick={() => setCat("")}><X /></Button>}
          </div>
        </Field>
        <label className="flex cursor-pointer items-start gap-2 text-[13px] text-fg">
          <Checkbox className="mt-0.5" checked={apply} onChange={setApply} label={t("Also update this merchant's existing transactions", "同时更新此商户的已有交易")} />
          <span>{t("Also update this merchant's existing transactions", "同时更新此商户的已有交易")}
            <span className="block text-[12px] text-fg-3">{t(`Re-classifies its ${m.transactions} transactions, except ones you confirmed.`, `重新分类其 ${m.transactions} 笔交易（您确认过的除外）。`)}</span>
          </span>
        </label>
        <div className="rounded-lg border border-border bg-surface-2 px-3 py-2.5 text-[12.5px]">
          <p className="mb-1 font-medium text-fg-2">{t("Matches these statement descriptions", "匹配以下账单描述")}</p>
          {m.aliases.length ? <div className="flex flex-wrap gap-1">{m.aliases.map((a) => <Badge key={a} tone="outline" className="sensitive">{a}</Badge>)}</div>
            : <p className="text-fg-3">{t("No aliases recorded.", "暂无别名记录。")}</p>}
          <p className="mt-2 text-fg-3">{t(`${m.transactions} transactions · net`, `${m.transactions} 笔交易 · 净额`)} <Money minor={m.total_minor} /></p>
        </div>
      </div>
    </Dialog>
  );
}

/* ================================================================== tags */
function TagsPanel() {
  const t = useT();
  const confirm = useConfirm();
  const q = useTags();
  const { busy, run } = useAction();
  const tags = q.data || [];
  const [nm, setNm] = useState("");
  const [color, setColor] = useState(CHART_COLORS[0]);
  useEffect(() => { setColor(CHART_COLORS[tags.length % CHART_COLORS.length]); }, [tags.length]);

  const create = async () => {
    const name = nm.trim();
    if (!name) return;
    if (tags.some((x) => x.name === name)) return toast.info(t(`“${name}” already exists`, `“${name}”已存在`));
    const r = await run("create", () => api.post("/api/tags", { name, color }), t("Tag created", "标签已创建"));
    if (r) setNm("");
  };
  const remove = async (tg: { id: number; name: string; transactions: number }) => {
    const ok = await confirm({
      danger: true, confirmLabel: t("Delete tag", "删除标签"), title: t(`Delete “${tg.name}”?`, `删除“${tg.name}”？`),
      body: t(`The tag is removed from ${tg.transactions} transaction${tg.transactions === 1 ? "" : "s"}. The transactions themselves are not changed or deleted.`,
        `该标签将从 ${tg.transactions} 笔交易中移除，交易本身不会被更改或删除。`),
    });
    if (ok) await run("del" + tg.id, () => api.del(`/api/tags/${tg.id}`), t("Tag deleted", "标签已删除"));
  };

  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_320px]">
      <div className="min-w-0">
        <SectionLabel>{t("Tags", "标签")} <span className="num font-normal">· {tags.length}</span></SectionLabel>
        {q.error ? <Card><ErrorState error={q.error} onRetry={() => q.refetch()} /></Card>
          : q.isLoading ? <LoadingBlock h={200} />
          : !tags.length ? (
            <Card><EmptyState compact icon={<Tags />} title={t("No tags yet", "暂无标签")} body={t("Tags group transactions across categories — e.g. a trip, a renovation or a wedding. Create one on the right.", "标签可跨分类归组交易，例如一次旅行、装修或婚礼。可在右侧创建。")} /></Card>
          ) : (
            <Card className="divide-y divide-border overflow-hidden">
              {tags.map((tg) => (
                <div key={tg.id} className="flex items-center gap-3 px-4 py-2.5">
                  <Dot color={tg.color} className="size-2.5" />
                  <span className="min-w-0 flex-1 truncate text-[13.5px] font-medium text-fg">{tg.name}</span>
                  <Link to={ledger({ tag_id: tg.id })} className="num shrink-0 text-[12.5px] text-fg-2 hover:text-primary hover:underline">
                    {t(`${tg.transactions} transactions`, `${tg.transactions} 笔交易`)}
                  </Link>
                  <Button variant="ghost" size="icon-sm" aria-label={t(`Delete ${tg.name}`, `删除 ${tg.name}`)} loading={busy === "del" + tg.id} onClick={() => void remove(tg)}><Trash2 /></Button>
                </div>
              ))}
            </Card>
          )}
      </div>
      <div>
        <SectionLabel>{t("New tag", "新建标签")}</SectionLabel>
        <Card className="p-4">
          <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); void create(); }}>
            <Field label={t("Tag name", "标签名称")} htmlFor="tag-name">
              <Input id="tag-name" maxLength={60} value={nm} onChange={(e) => setNm(e.target.value)} placeholder={t("e.g. Japan trip", "例如：日本旅行")} />
            </Field>
            <Field label={t("Colour", "颜色")}>
              <div className="flex flex-wrap items-center gap-1.5">
                {CHART_COLORS.map((c) => (
                  <button key={c} type="button" aria-label={c} aria-pressed={color === c} onClick={() => setColor(c)}
                    className={cn("size-6 rounded-full border-2 border-surface ring-1 ring-border", color === c && "ring-2 ring-fg")} style={{ background: c }} />
                ))}
              </div>
            </Field>
            <Button type="submit" variant="primary" className="w-full" loading={busy === "create"} disabled={!nm.trim()}><Plus />{t("Add tag", "添加标签")}</Button>
            <p className="text-[11.5px] text-fg-3">{t("Add tags to transactions from the Transactions page, or automatically with a rule.", "可在交易页面为交易添加标签，或通过规则自动添加。")}</p>
          </form>
        </Card>
      </div>
    </div>
  );
}
