/* Money / number / date formatting. All amounts arrive as integer minor units. */
const DECIMALS: Record<string, number> = { JPY: 0, KRW: 0, VND: 0 };
const SYMBOL: Record<string, string> = { SGD: "S$", USD: "US$", EUR: "€", GBP: "£", JPY: "¥", CNY: "CN¥", MYR: "RM", AUD: "A$", HKD: "HK$" };

export function decimals(currency = "SGD") {
  return DECIMALS[currency] ?? 2;
}

export function toMajor(minor: number | null | undefined, currency = "SGD"): number {
  if (minor === null || minor === undefined) return 0;
  return minor / 10 ** decimals(currency);
}

export interface MoneyOpts {
  currency?: string;
  sign?: "auto" | "always" | "never";
  compact?: boolean;
  symbol?: boolean;
  decimals?: number;
}

const amountFormats = new Map<number, Intl.NumberFormat>();
function formatAmount(value: number, digits: number) {
  let formatter = amountFormats.get(digits);
  if (!formatter) {
    formatter = new Intl.NumberFormat("en-SG", { minimumFractionDigits: digits, maximumFractionDigits: digits });
    amountFormats.set(digits, formatter);
  }
  return formatter.format(value);
}

export function fmtMoney(minor: number | null | undefined, opts: MoneyOpts = {}): string {
  if (minor === null || minor === undefined || Number.isNaN(minor)) return "—";
  const cur = opts.currency || "SGD";
  const v = toMajor(minor, cur);
  const abs = Math.abs(v);
  const d = opts.decimals ?? decimals(cur);
  let body: string;
  if (opts.compact && abs >= 10000) {
    const units: [number, string][] = [[1e9, "B"], [1e6, "M"], [1e3, "k"]];
    const [div, suf] = units.find(([n]) => abs >= n) || [1, ""];
    const x = abs / div;
    body = `${x.toLocaleString("en-SG", { maximumFractionDigits: x < 100 ? 1 : 0 })}${suf}`;
  } else {
    body = formatAmount(abs, d);
  }
  const sym = opts.symbol === false ? "" : SYMBOL[cur] ?? `${cur} `;
  const neg = v < 0 && Math.abs(v) >= 10 ** -d / 2;
  const signMode = opts.sign ?? "auto";
  let sign = "";
  if (signMode === "always") sign = neg ? "−" : v > 0 ? "+" : "";
  else if (signMode === "auto") sign = neg ? "−" : "";
  return `${sign}${sym}${body}`;
}

export function fmtNumber(n: number | null | undefined, d = 0) {
  if (n === null || n === undefined) return "—";
  return n.toLocaleString("en-SG", { minimumFractionDigits: d, maximumFractionDigits: d });
}

export function fmtPct(v: number | string | null | undefined, d = 1, sign = false) {
  if (v === null || v === undefined || v === "") return "—";
  const n = typeof v === "string" ? parseFloat(v) : v;
  if (!Number.isFinite(n)) return "—";
  const s = sign && n > 0 ? "+" : n < 0 ? "−" : "";
  return `${s}${Math.abs(n).toFixed(d)}%`;
}

/** Percentage change that refuses to mislead (zero/negative bases). */
export function pctChange(cur: number | null | undefined, prev: number | null | undefined): number | null {
  if (cur === null || cur === undefined || prev === null || prev === undefined) return null;
  if (prev <= 0) return null;
  return ((cur - prev) / prev) * 100;
}

const MONTHS_EN = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function parseISO(d: string): Date {
  const [y, m, day] = d.split("-").map(Number);
  return new Date(y, (m || 1) - 1, day || 1);
}

export function isoDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function fmtDate(d: string | null | undefined, lang: "en" | "zh" = "en", withYear = true): string {
  if (!d) return "—";
  const x = parseISO(d.slice(0, 10));
  if (lang === "zh") return withYear ? `${x.getFullYear()}年${x.getMonth() + 1}月${x.getDate()}日` : `${x.getMonth() + 1}月${x.getDate()}日`;
  return withYear ? `${x.getDate()} ${MONTHS_EN[x.getMonth()]} ${x.getFullYear()}` : `${x.getDate()} ${MONTHS_EN[x.getMonth()]}`;
}

export function fmtMonth(ym: string, lang: "en" | "zh" = "en", short = false): string {
  const [y, m] = ym.split("-").map(Number);
  if (lang === "zh") return short ? `${m}月` : `${y}年${m}月`;
  return short ? `${MONTHS_EN[m - 1]} ${String(y).slice(2)}` : `${MONTHS_EN[m - 1]} ${y}`;
}

export function fmtDateTime(iso: string | null | undefined, lang: "en" | "zh" = "en") {
  if (!iso) return "—";
  const d = new Date(iso.endsWith("Z") || iso.includes("+") ? iso : iso + "Z");
  return d.toLocaleString(lang === "zh" ? "zh-CN" : "en-SG", { dateStyle: "medium", timeStyle: "short" });
}

export function fmtBytes(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

export function fmtDuration(ms: number | null | undefined) {
  if (!ms && ms !== 0) return "—";
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`;
}

export function monthBounds(d: Date): [string, string] {
  const s = new Date(d.getFullYear(), d.getMonth(), 1);
  const e = new Date(d.getFullYear(), d.getMonth() + 1, 0);
  return [isoDate(s), isoDate(e)];
}

export function addMonths(d: Date, n: number) {
  return new Date(d.getFullYear(), d.getMonth() + n, Math.min(d.getDate(), 28));
}

/** Short axis label for a major-unit value: S$0, S$800, S$9k, S$12.5k, S$1.2M. Never shows cents. */
export function fmtAxisMoney(major: number, currency = "SGD"): string {
  const abs = Math.abs(major);
  const sym = SYMBOL[currency] ?? `${currency} `;
  const sign = major < 0 ? "−" : "";
  if (abs >= 1e6) return `${sign}${sym}${+(abs / 1e6).toFixed(abs >= 1e7 ? 0 : 1)}M`;
  if (abs >= 1e3) return `${sign}${sym}${+(abs / 1e3).toFixed(abs >= 1e4 ? 0 : 1)}k`;
  return `${sign}${sym}${Math.round(abs)}`;
}
