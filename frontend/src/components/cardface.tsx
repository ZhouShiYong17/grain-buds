/* The wallet: credit cards drawn as cards, bank accounts and investments as tiles. Tapping one filters the
   page to it, so choosing "which card" looks like the cards you carry. No bank logos or card artwork are
   copied: each bank gets a colour material, the product name and the last four digits. */
import { BriefcaseBusiness, Check, Plus } from "lucide-react";
import type { CSSProperties, ReactNode } from "react";
import { Link } from "react-router";
import { Money } from "@/components/common";
import { Tip } from "@/components/ui/overlays";
import { AccountGlyph, instColor, type AccountRow, type WealthGroup, type WealthOverview } from "@/components/wealth";
import { fmtDate } from "@/lib/format";
import { useT } from "@/lib/store";
import { cn } from "@/lib/utils";

/* ------------------------------------------------------------------ materials */
const MATERIAL: Record<string, string> = {
  dbs: "linear-gradient(140deg,#14040a 0%,#4f0912 34%,#a3142a 78%,#c8253a 100%)",
  posb: "linear-gradient(140deg,#060f2a 0%,#112a63 48%,#23489f 100%)",
  ocbc: "linear-gradient(140deg,#1a0605 0%,#771410 40%,#c9361b 82%,#e5582a 100%)",
  uob: "linear-gradient(140deg,#040a1f 0%,#0c235c 50%,#2346a3 100%)",
  citi: "linear-gradient(140deg,#03122a 0%,#0a3570 52%,#1b66bf 100%)",
  hsbc: "linear-gradient(140deg,#111113 0%,#36363b 56%,#8f1020 100%)",
  sc: "linear-gradient(140deg,#03201a 0%,#0a5039 52%,#168a5f 100%)",
  maybank: "linear-gradient(140deg,#231b00 0%,#6b5400 52%,#c49b10 100%)",
  trust: "linear-gradient(140deg,#0b0b12 0%,#2a2350 55%,#5b45c4 100%)",
};
const DEFAULT_MATERIAL = "linear-gradient(140deg,#0e0f12 0%,#272a31 55%,#474b55 100%)";

export const cardMaterial = (code?: string | null) => (code && MATERIAL[code]) || DEFAULT_MATERIAL;

function network(name: string): string | null {
  if (/visa/i.test(name)) return "VISA";
  if (/master\s*card/i.test(name)) return "mastercard";
  if (/amex|american express/i.test(name)) return "AMEX";
  if (/union\s*pay/i.test(name)) return "UnionPay";
  return null;
}

/** "DBS yuu Visa" -> "yuu Visa"; "DBS Bank Credit Card ••1234" -> "Credit Card". */
export function productName(a: Pick<AccountRow, "name" | "institution" | "institution_code">) {
  let n = a.name.replace(/\s*[•·*]{2,}\s*\d{4}\s*$/, "").trim();
  for (const stem of [a.institution, a.institution?.replace(/ Bank$/, ""), a.institution_code?.toUpperCase()]) {
    if (stem && n.toLowerCase().startsWith(stem.toLowerCase() + " ")) { n = n.slice(stem.length + 1); break; }
  }
  return n || a.name;
}

export const bankShort = (a: Pick<AccountRow, "institution" | "institution_code">) =>
  a.institution_code && a.institution_code.length <= 5 ? a.institution_code.toUpperCase() : (a.institution?.replace(/ Bank$/, "") || "");

const SIZE: Record<string, string> = { sm: "w-[168px] text-[9.5px]", md: "w-[236px] text-[12.5px]", lg: "w-[min(340px,86vw)] text-[16px]" };

/* ------------------------------------------------------------------ the faces */
function Contactless({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden>
      <path d="M8.5 7.5a7 7 0 0 1 0 9" /><path d="M12 5a10.5 10.5 0 0 1 0 14" /><path d="M15.5 2.8a14 14 0 0 1 0 18.4" />
    </svg>
  );
}

export function CardFace({ a, size = "md", className, style }: {
  a: Pick<AccountRow, "name" | "institution" | "institution_code" | "last4">; size?: "sm" | "md" | "lg"; className?: string; style?: CSSProperties;
}) {
  const net = network(a.name);
  return (
    <div className={cn("cardface relative aspect-[1.586] shrink-0 overflow-hidden rounded-[0.95em] p-[1.25em] text-white", SIZE[size], className)}
      style={{ background: cardMaterial(a.institution_code), ...style }} aria-hidden>
      <span className="cardface-arcs" />
      <span className="cardface-sheen" />
      <div className="relative flex h-full flex-col">
        <div className="flex items-start justify-between">
          <span className="text-[1em] font-semibold tracking-[0.01em]">{bankShort(a)}</span>
          <Contactless className="size-[1.35em] opacity-75" />
        </div>
        <span className="cardchip mt-[0.9em]" />
        <div className="mt-auto flex items-end justify-between gap-[0.6em]">
          <div className="min-w-0">
            <p className="truncate text-[0.98em] font-medium leading-tight">{productName(a)}</p>
            {a.last4 && <p className="num mt-[0.25em] text-[0.86em] tracking-[0.14em] opacity-75">•••• {a.last4}</p>}
          </div>
          {net && <span className={cn("cardnet shrink-0", net === "mastercard" && "not-italic text-[0.9em] font-semibold tracking-[-0.01em]")}>{net}</span>}
        </div>
      </div>
    </div>
  );
}

/** A bank account is not a card: a frosted tile with the bank's colour, showing the balance itself. */
export function AccountFace({ a, size = "md", className, onSetBalance }: {
  a: AccountRow; size?: "sm" | "md" | "lg"; className?: string; onSetBalance?: () => void;
}) {
  const t = useT();
  const color = instColor(a.institution_code);
  return (
    <div className={cn("accountface relative flex aspect-[1.586] shrink-0 flex-col overflow-hidden rounded-[0.95em] p-[1.25em]", SIZE[size], className)}>
      <span className="pointer-events-none absolute inset-0" style={{ background: `radial-gradient(120% 90% at 0% 0%, color-mix(in srgb, ${color} 22%, transparent), transparent 62%)` }} aria-hidden />
      <span className="pointer-events-none absolute inset-y-[1.1em] left-0 w-[3px] rounded-r-full" style={{ background: color }} aria-hidden />
      <div className="relative flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-[0.92em] font-semibold text-fg-2">{bankShort(a) || t("Account", "账户")}</p>
          <p className="mt-[0.15em] truncate text-[1em] font-medium text-fg">{productName(a)}{a.last4 ? <span className="num ml-[0.4em] text-fg-3">••{a.last4}</span> : null}</p>
        </div>
        <AccountGlyph type={a.type} color={color} className="size-[2.3em] rounded-[0.7em] [&_svg]:size-[1.1em]" />
      </div>
      <div className="relative mt-auto">
        {a.balance_minor == null ? (
          onSetBalance ? (
            <span role="button" tabIndex={0} onClick={(e) => { e.stopPropagation(); onSetBalance(); }}
              onKeyDown={(e) => { if (e.key === "Enter") { e.stopPropagation(); onSetBalance(); } }}
              className="inline-flex rounded-full bg-primary px-[0.9em] py-[0.35em] text-[0.9em] font-semibold text-white">{t("Set balance", "设置余额")}</span>
          ) : <span className="text-[0.95em] text-fg-3">{t("Balance unknown", "余额未知")}</span>
        ) : <>
          <Money minor={a.balance_minor} currency={a.currency} className="block text-[1.6em] font-semibold leading-none tracking-[-0.02em] text-fg" />
          <p className="mt-[0.35em] text-[0.85em] text-fg-3">
            {a.known_date ? t(`as of ${fmtDate(a.known_date, "en", false)}`, `截至 ${fmtDate(a.known_date, "zh", false)}`) : ""}
            {a.estimated ? t(" · estimated", " · 估算") : ""}
          </p>
        </>}
      </div>
    </div>
  );
}

function FundsFace({ g, size = "md" }: { g?: WealthGroup; size?: "sm" | "md" | "lg" }) {
  const t = useT();
  const n = (g?.holdings.length || 0) + (g?.accounts.reduce((s, a) => s + (a.holdings?.length || 0), 0) || 0);
  return (
    <div className={cn("accountface relative flex aspect-[1.586] shrink-0 flex-col overflow-hidden rounded-[0.95em] p-[1.25em]", SIZE[size])}>
      <span className="pointer-events-none absolute inset-0" style={{ background: "radial-gradient(120% 90% at 0% 0%, color-mix(in srgb, var(--inst-invest) 24%, transparent), transparent 62%)" }} aria-hidden />
      <div className="relative flex items-start justify-between">
        <div>
          <p className="text-[0.92em] font-semibold text-fg-2">{t("Investments", "投资")}</p>
          <p className="mt-[0.15em] text-[1em] font-medium text-fg">{n ? t(`${n} holding${n === 1 ? "" : "s"}`, `${n} 项持仓`) : t("Unit trusts and funds", "UT 基金与其他投资")}</p>
        </div>
        <AccountGlyph type="investment" color="var(--inst-invest)" className="size-[2.3em] rounded-[0.7em] [&_svg]:size-[1.1em]" />
      </div>
      <div className="relative mt-auto">
        {g && g.total_minor ? <>
          <Money minor={g.total_minor} className="block text-[1.6em] font-semibold leading-none tracking-[-0.02em] text-fg" />
          {g.gain_minor != null && <p className={cn("mt-[0.35em] text-[0.85em]", g.gain_minor >= 0 ? "text-positive" : "text-negative")}>
            <Money minor={g.gain_minor} sign="always" /> {t("overall", "累计")}</p>}
        </> : <span className="inline-flex items-center gap-1 text-[0.95em] font-medium text-primary"><Plus className="size-[1.1em]" />{t("Add a unit trust", "添加 UT 基金")}</span>}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ what sits under a face */
export function CardCaption({ a, period }: { a: AccountRow; period?: boolean }) {
  const t = useT();
  const v = a.balance_minor;
  const b = a.bill;
  let owe: ReactNode;
  if (v == null) owe = <span className="text-fg-3">{t("Balance unknown", "余额未知")}</span>;
  else if (v < 0) owe = <><span className="text-fg-3">{t("To pay ", "待还 ")}</span><Money minor={-v} className="font-semibold text-fg" /></>;
  else if (v > 0) owe = <><span className="text-fg-3">{t("In credit ", "溢缴 ")}</span><Money minor={v} className="font-semibold text-positive" /></>;
  else owe = <span className="font-medium text-fg-2">{t("Nothing owed", "无欠款")}</span>;
  let due: ReactNode = null;
  if (b?.status === "due" && b.due_date) {
    const days = b.days_to_due ?? 0;
    due = <span className={cn(days <= 5 ? "font-medium text-warning" : "text-fg-3")}>
      {t("Bill ", "账单 ")}<Money minor={b.remaining_minor} className="text-fg-2" />
      {t(` due ${fmtDate(b.due_date, "en", false)}`, `，${fmtDate(b.due_date, "zh", false)}到期`)}
      {days >= 0 ? t(` · ${days} days left`, ` · 还剩 ${days} 天`) : ""}</span>;
  } else if (b?.status === "unverified") {
    due = <span className="font-medium text-warning">{t("Payment unverified", "还款待核实")}</span>;
  } else if (b?.status === "overdue") {
    due = <span className="font-medium text-negative">{t("Bill overdue", "账单已逾期")}</span>;
  } else if (b?.status === "paid") {
    due = <span className="text-positive">{t("Last bill paid", "上期账单已还清")}</span>;
  } else if (b?.status === "nothing_due") {
    due = <span className="text-fg-3">{t("No payment due", "本期无需还款")}</span>;
  }
  return (
    <div className="mt-2.5 space-y-0.5 px-0.5 text-[12.5px] leading-snug">
      <p className="truncate">{owe}</p>
      {due && <p className="truncate text-[12px]">{due}</p>}
      {period && <p className="truncate text-[12px] text-fg-3"><SpentLine minor={a.spend_minor} /></p>}
    </div>
  );
}

/* ------------------------------------------------------------------ the strip */
export function walletAccounts(w?: WealthOverview) {
  const all = (w?.groups || []).flatMap((g) => g.kind === "investments" || g.kind === "cpf" ? [] : g.accounts);
  const cards = all.filter((a) => a.type === "credit_card").sort((x, y) => (x.balance_minor ?? 0) - (y.balance_minor ?? 0));
  const others = all.filter((a) => a.type !== "credit_card").sort((x, y) => (y.base_minor ?? -1) - (x.base_minor ?? -1));
  return { cards, others };
}

/** Tap a card or account to filter the page to it; tap it again (or "All") to clear. */
export function Wallet({ w, selected, onSelect, onSetBalance, showFunds = true, size = "md", period = true }: {
  w: WealthOverview; selected: number[]; onSelect: (ids: number[]) => void; onSetBalance?: (a: AccountRow) => void;
  showFunds?: boolean; size?: "sm" | "md"; period?: boolean;
}) {
  const t = useT();
  const { cards, others } = walletAccounts(w);
  const funds = w.groups.find((g) => g.kind === "investments");
  const any = selected.length > 0;
  const toggle = (id: number) => onSelect(selected.length === 1 && selected[0] === id ? [] : [id]);
  const item = (a: AccountRow, face: ReactNode) => {
    const on = selected.includes(a.account_id);
    return (
      <li key={a.account_id} className="snap-start">
        <button type="button" onClick={() => toggle(a.account_id)} aria-pressed={on}
          aria-label={t(`Show only ${a.name}`, `只看 ${a.name}`)}
          className={cn("wallet-item group block rounded-[16px] text-left outline-none", on && "is-on", any && !on && "is-dim")}>
          <span className="relative block">
            {face}
            {on && <span className="absolute right-2 top-2 grid size-6 place-items-center rounded-full bg-white text-[#1d1d1f] shadow"><Check className="size-3.5" strokeWidth={3} /></span>}
          </span>
          {a.type === "credit_card" ? <CardCaption a={a} period={period} /> : (
            period ? <p className="mt-2.5 truncate px-0.5 text-[12px] text-fg-3"><SpentLine minor={a.spend_minor} /></p> : null
          )}
        </button>
      </li>
    );
  };
  return (
    <ul className="wallet -mx-1 flex snap-x gap-4 overflow-x-auto px-1 pb-3 pt-1" aria-label={t("Cards and accounts", "卡与账户")}>
      {cards.map((a) => item(a, <CardFace a={a} size={size} />))}
      {others.map((a) => item(a, <AccountFace a={a} size={size} onSetBalance={onSetBalance ? () => onSetBalance(a) : undefined} />))}
      {showFunds && (
        <li className="snap-start">
          <Link to="/investments" className="wallet-item block rounded-[16px] outline-none" aria-label={t("Investments", "投资")}>
            <FundsFace g={funds} size={size} />
            <p className="mt-2.5 px-0.5 text-[12px] text-fg-3">{t("Open investments", "查看投资")}</p>
          </Link>
        </li>
      )}
      <li className="snap-start">
        <Tip content={t("Import a statement and its card or account appears here.", "导入账单后，对应的卡或账户会出现在这里。")}>
          <Link to="/import" className={cn("wallet-add grid aspect-[1.586] place-items-center rounded-[0.95em] text-fg-3", SIZE[size])}>
            <span className="flex flex-col items-center gap-[0.4em] text-[1em] font-medium">
              <Plus className="size-[1.6em]" />{t("Add a card or account", "添加卡或账户")}
            </span>
          </Link>
        </Tip>
      </li>
    </ul>
  );
}

export function FundsIcon() {
  return <BriefcaseBusiness />;
}

/** "Spent S$x this period", or "Net refund S$x" when refunds outweighed purchases. */
function SpentLine({ minor }: { minor: number }) {
  const t = useT();
  if (minor < 0) return <>{t("Net refund ", "本期净退款 ")}<Money minor={-minor} className="text-positive" />{t(" this period", "")}</>;
  return <>{t("Spent ", "本期花费 ")}<Money minor={minor} className="text-fg-2" />{t(" this period", "")}</>;
}
