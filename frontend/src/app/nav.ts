import {
  ArrowLeftRight, Bot, BriefcaseBusiness, CalendarSync, ChartPie, Cog, CreditCard, Database, FileText, FolderClock, Goal,
  Inbox, Landmark, LayoutDashboard, Lightbulb, PiggyBank, Tags, TrendingUp, Sparkles, Upload, Waves, Wallet, type LucideIcon,
} from "lucide-react";

export interface NavItem {
  path: string;
  en: string;
  zh: string;
  icon: LucideIcon;
  badge?: "review";
  keywords?: string;
}
export interface NavGroup {
  en: string;
  zh: string;
  /** Primary groups are always open; secondary groups fold away so daily destinations stay in view. */
  collapsible?: boolean;
  items: NavItem[];
}

/* Ordered by how often a person reaches for them: what I have, what I spent, then the chores. */
export const NAV: NavGroup[] = [
  {
    en: "My money", zh: "我的钱",
    items: [
      { path: "/", en: "Overview", zh: "总览", icon: LayoutDashboard, keywords: "home summary dashboard total 总资产" },
      { path: "/cards", en: "Credit cards", zh: "信用卡", icon: CreditCard, keywords: "card bill due date limit 账单 还款 额度" },
      { path: "/accounts", en: "Accounts", zh: "全部账户", icon: Wallet, keywords: "banks cards dbs ocbc balance 余额" },
      { path: "/analytics/spending", en: "Spending", zh: "消费", icon: ChartPie, keywords: "categories merchants 支出" },
      { path: "/investments", en: "Investments", zh: "投资", icon: BriefcaseBusiness, keywords: "portfolio holdings unit trust ut fund 基金" },
      { path: "/transactions", en: "Transactions", zh: "交易记录", icon: ArrowLeftRight, keywords: "ledger search" },
    ],
  },
  {
    en: "To do", zh: "待办",
    items: [
      { path: "/import", en: "Import statements", zh: "导入账单", icon: Upload, keywords: "upload pdf csv" },
      { path: "/review", en: "Review", zh: "待审核", icon: Inbox, badge: "review", keywords: "clarify confirm 审核" },
    ],
  },
  {
    en: "Plan & analyse", zh: "规划与分析", collapsible: true,
    items: [
      { path: "/analytics/income", en: "Income", zh: "收入", icon: TrendingUp, keywords: "salary" },
      { path: "/analytics/cashflow", en: "Cash flow", zh: "现金流", icon: Waves, keywords: "inflow outflow" },
      { path: "/budgets", en: "Budgets", zh: "预算", icon: PiggyBank, keywords: "limits" },
      { path: "/recurring", en: "Recurring", zh: "周期性支出", icon: CalendarSync, keywords: "subscriptions bills" },
      { path: "/networth", en: "Net worth history", zh: "净资产走势", icon: Landmark, keywords: "assets liabilities" },
      { path: "/goals", en: "Goals", zh: "财务目标", icon: Goal, keywords: "savings target" },
      { path: "/reports", en: "Reports", zh: "财务报告", icon: FileText, keywords: "pdf excel export" },
      { path: "/insights", en: "Insights", zh: "财务洞察", icon: Lightbulb, keywords: "anomalies trends" },
      { path: "/assistant", en: "Assistant", zh: "AI 助手", icon: Bot, keywords: "ask question chat" },
    ],
  },
  {
    en: "Manage", zh: "管理", collapsible: true,
    items: [
      { path: "/categories", en: "Categories & rules", zh: "分类与规则", icon: Tags, keywords: "merchants tags" },
      { path: "/history", en: "Import history", zh: "导入历史", icon: FolderClock, keywords: "statements coverage" },
      { path: "/data", en: "Data & backup", zh: "数据与备份", icon: Database, keywords: "backup restore export" },
      { path: "/settings/ai", en: "AI settings", zh: "AI 设置", icon: Sparkles, keywords: "chatgpt codex claude subscription 订阅" },
      { path: "/settings", en: "Settings", zh: "应用设置", icon: Cog, keywords: "preferences theme language lock" },
    ],
  },
];

/** Bottom tab bar on phones: four destinations plus "More" (opens the full menu). */
export const TABS = ["/", "/cards", "/analytics/spending", "/transactions"];

export const ALL_NAV = NAV.flatMap((g) => g.items.map((i) => ({ ...i, group: g })));
