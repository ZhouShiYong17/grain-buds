"""Financial assistant (English + Simplified Chinese).

Pipeline: question -> validated structured request (deterministic parser; optional AI planner that may only
choose among whitelisted read-only tools) -> deterministic tool execution -> verified facts -> answer text
(deterministic template; optional AI phrasing whose numbers are checked against the facts).
The assistant never modifies data and never sees the database directly."""
from __future__ import annotations

import calendar
import re
from dataclasses import dataclass, field
from datetime import date, timedelta
from decimal import ROUND_HALF_UP, Decimal

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.models import (
    AnalyticLine, Category, ChatConversation, ChatMessage, Goal, Merchant, Tag, Transaction, TransactionTag, utcnow,
)
from app.money import change_pct, format_minor, pct
from app.services import analytics as AN
from app.services import planning, wealth
from app.services.coverage import period_coverage_note

CJK = re.compile(r"[一-鿿]")
ZH_NUM = {"零": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9}


def zh_to_int(text: str) -> int | None:
    if not text:
        return None
    if text.isdigit():
        return int(text)
    total, section, num = 0, 0, 0
    units = {"十": 10, "百": 100, "千": 1000}
    for ch in text:
        if ch in ZH_NUM:
            num = ZH_NUM[ch]
        elif ch in units:
            section += (num or 1) * units[ch]
            num = 0
        elif ch == "万":
            total += (section + num) * 10000
            section, num = 0, 0
        else:
            return None
    return total + section + num


def lang_of(text: str) -> str:
    return "zh" if CJK.search(text or "") else "en"


def money(v: int | None) -> str:
    return format_minor(v, "SGD")


# ------------------------------------------------------------------------------ periods
@dataclass
class Period:
    start: date
    end: date
    label_en: str
    label_zh: str
    explicit: bool = True

    def label(self, lang: str) -> str:
        return self.label_zh if lang == "zh" else self.label_en


def _month(y: int, m: int) -> tuple[date, date]:
    return date(y, m, 1), date(y, m, calendar.monthrange(y, m)[1])


MONTHS_EN = {m.lower(): i for i, m in enumerate(calendar.month_name) if m} | \
            {m.lower(): i for i, m in enumerate(calendar.month_abbr) if m}


def parse_period(q: str, today: date) -> Period | None:
    t = q.lower()
    ms = date(today.year, today.month, 1)
    if re.search(r"this month|current month|month to date|so far this month|本月|这个月|这月|当月", t):
        return Period(ms, _month(today.year, today.month)[1], "this month", "本月")
    if re.search(r"last month|previous month|上个月|上月", t):
        a, b = _month(*(lambda d: (d.year, d.month))(AN.add_months(ms, -1)))
        return Period(a, b, a.strftime("%B %Y"), f"{a.year}年{a.month}月")
    m = re.search(r"(?:last|past|previous)\s+(\d+|two|three|four|five|six|twelve)\s+months?", t)
    if m or re.search(r"(?:最近|过去|近)([\d一二两三四五六七八九十]+)个?月", q):
        words = {"two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "twelve": 12}
        if m:
            n = int(m.group(1)) if m.group(1).isdigit() else words[m.group(1)]
        else:
            n = zh_to_int(re.search(r"(?:最近|过去|近)([\d一二两三四五六七八九十]+)个?月", q).group(1)) or 3
        n = max(1, min(n, 60))
        a = AN.add_months(ms, -n)
        b = ms - timedelta(days=1)
        return Period(a, b, f"the last {n} complete months ({a.strftime('%b %Y')}–{b.strftime('%b %Y')})",
                      f"过去{n}个完整月份（{a.year}年{a.month}月至{b.year}年{b.month}月）")
    if re.search(r"this week|本周|这周|这个星期", t):
        a = today - timedelta(days=today.weekday())
        return Period(a, a + timedelta(days=6), "this week", "本周")
    if re.search(r"last week|上周|上个星期", t):
        a = today - timedelta(days=today.weekday() + 7)
        return Period(a, a + timedelta(days=6), "last week", "上周")
    if re.search(r"\btoday\b|今天", t):
        return Period(today, today, "today", "今天")
    if re.search(r"yesterday|昨天", t):
        d = today - timedelta(days=1)
        return Period(d, d, "yesterday", "昨天")
    if re.search(r"year to date|\bytd\b|this year|今年|本年", t):
        return Period(date(today.year, 1, 1), date(today.year, 12, 31), f"{today.year} (this year)", f"今年（{today.year}年）")
    if re.search(r"last year|previous year|去年|上一年", t):
        y = today.year - 1
        return Period(date(y, 1, 1), date(y, 12, 31), str(y), f"{y}年")
    m = re.search(r"(\d{4})\s*年\s*(\d{1,2})\s*月", q) or re.search(r"(\d{4})-(\d{1,2})\b", q)
    if m:
        y, mo = int(m.group(1)), int(m.group(2))
        if 1 <= mo <= 12:
            a, b = _month(y, mo)
            return Period(a, b, a.strftime("%B %Y"), f"{y}年{mo}月")
    m = re.search(r"(?<!\d)([\d一二三四五六七八九十]{1,3})\s*月(?:份)?", q)
    if m and not re.search(r"个月", q[m.start():m.end() + 1]):
        mo = zh_to_int(m.group(1))
        if mo and 1 <= mo <= 12:
            y = today.year if mo <= today.month else today.year - 1
            a, b = _month(y, mo)
            return Period(a, b, a.strftime("%B %Y"), f"{y}年{mo}月")
    for name, mo in sorted(MONTHS_EN.items(), key=lambda kv: -len(kv[0])):
        if len(name) < 3:
            continue
        mm = re.search(rf"\b{name}\b(?:\s+(\d{{4}}))?", t)
        if not mm or (name == "may" and not re.search(r"\b(?:in|during|of) may\b|\bmay \d{4}", t)):
            continue
        y = int(mm.group(1)) if mm.group(1) else (today.year if mo <= today.month else today.year - 1)
        a, b = _month(y, mo)
        return Period(a, b, a.strftime("%B %Y"), f"{y}年{mo}月")
    m = re.search(r"\b(?:in\s+)?(20\d{2})\b|(\d{4})年", q)
    if m:
        y = int(m.group(1) or m.group(2))
        return Period(date(y, 1, 1), date(y, 12, 31), str(y), f"{y}年")
    return None


def default_period(today: date) -> Period:
    return Period(date(today.year, today.month, 1), _month(today.year, today.month)[1], "this month", "本月", explicit=False)


# ------------------------------------------------------------------------------ entities
SYNONYMS = {
    # word -> category key (parent or leaf)
    "food delivery": "food.food_delivery", "delivery": "food.food_delivery", "外卖": "food.food_delivery",
    "eating out": "food", "dining": "food", "food": "food", "餐饮": "food", "吃饭": "food", "饮食": "food",
    "hawker": "food.hawker", "小贩": "food.hawker", "coffee": "food.coffee", "咖啡": "food.coffee",
    "grocer": "groceries", "groceries": "groceries", "supermarket": "groceries.supermarkets", "买菜": "groceries", "杂货": "groceries",
    "public transport": ["transport.mrt", "transport.bus"], "公共交通": ["transport.mrt", "transport.bus"],
    "mrt": "transport.mrt", "地铁": "transport.mrt", "bus": "transport.bus", "taxi": "transport.taxi",
    "transport": "transport", "交通": "transport", "ride": "transport.ride_hailing", "打车": "transport.ride_hailing",
    "shopping": "shopping", "购物": "shopping", "clothes": "shopping.clothing", "衣服": "shopping.clothing",
    "travel": "travel", "trip": "travel", "旅行": "travel", "旅游": "travel", "flight": "travel.flights", "机票": "travel.flights",
    "hotel": "travel.hotels", "酒店": "travel.hotels",
    "cat": "pets", "dog": "pets", "pet": "pets", "猫": "pets", "狗": "pets", "宠物": "pets",
    "subscription": "subscriptions", "订阅": "subscriptions", "utilities": "utilities", "bills": "utilities", "水电": "utilities",
    "rent": "housing.rental", "房租": "housing.rental", "housing": "housing", "住房": "housing",
    "insurance": "insurance", "保险": "insurance", "health": "health", "medical": "health", "医疗": "health", "看病": "health",
    "entertainment": "entertainment", "娱乐": "entertainment", "education": "education", "教育": "education",
    "gift": "family_gifts.gifts", "礼物": "family_gifts.gifts",
}
INCOME_KEYS = {"salary": "income.salary", "工资": "income.salary", "薪水": "income.salary", "bonus": "income.bonus",
               "奖金": "income.bonus", "dividend": "income.dividends", "股息": "income.dividends", "interest": "income.interest",
               "利息": "income.interest"}


@dataclass
class Entities:
    category_ids: list[int] = field(default_factory=list)
    category_names: list[str] = field(default_factory=list)
    merchant_ids: list[int] = field(default_factory=list)
    merchant_names: list[str] = field(default_factory=list)
    tag_ids: list[int] = field(default_factory=list)
    tag_names: list[str] = field(default_factory=list)
    groups: list[dict] = field(default_factory=list)  # for "A versus B"


def _cat_by_key(s: Session) -> dict[str, Category]:
    return {c.key: c for c in s.scalars(select(Category).where(Category.is_archived.is_(False))).all()}


def find_entities(s: Session, q: str, lang: str) -> Entities:
    e = Entities()
    t = " " + q.lower() + " "
    cats = _cat_by_key(s)
    used_spans: list[tuple[int, int]] = []

    def free(a, b):
        return all(b <= x or a >= y for x, y in used_spans)

    # tags first (e.g. "Japan trip")
    for tag in s.scalars(select(Tag)).all():
        i = t.find(tag.name.lower())
        if len(tag.name) >= 3 and i >= 0 and free(i, i + len(tag.name)):
            e.tag_ids.append(tag.id)
            e.tag_names.append(tag.name)
            used_spans.append((i, i + len(tag.name)))
    # merchants (longest names first; >=4 chars to avoid noise)
    for m in sorted(s.scalars(select(Merchant)).all(), key=lambda m: -len(m.name or "")):
        nm = (m.name or "").lower()
        if len(nm) < 3:
            continue
        hit = re.search(rf"(?<![a-z0-9]){re.escape(nm)}(?![a-z0-9])", t)
        i = hit.start() if hit else -1
        if i >= 0 and free(i, i + len(nm)):
            e.merchant_ids.append(m.id)
            e.merchant_names.append(m.name)
            used_spans.append((i, i + len(nm)))
    # brand families like "Grab" covering GrabFood/GrabCar/...
    for brand in ("grab", "gojek", "foodpanda", "deliveroo", "shopee", "lazada", "amazon", "netflix", "spotify"):
        mm = re.search(rf"\b{brand}\b", t)
        if mm and free(mm.start(), mm.end()):
            ids = [m.id for m in s.scalars(select(Merchant).where(func.lower(Merchant.name).like(f"{brand}%"))).all()]
            if ids:
                e.merchant_ids += ids
                e.merchant_names.append(brand.capitalize())
                used_spans.append((mm.start(), mm.end()))
    # categories: exact names (en/zh) then synonyms
    for c in sorted(cats.values(), key=lambda c: -len(c.name)):
        for nm in (c.name.lower(), (c.name_zh or "")):
            if not nm or len(nm) < 2:
                continue
            i = t.find(nm)
            if i >= 0 and free(i, i + len(nm)) and (CJK.search(nm) or re.search(rf"\b{re.escape(nm)}\b", t)):
                e.category_ids.append(c.id)
                e.category_names.append(c.name_zh if lang == "zh" and c.name_zh else c.name)
                used_spans.append((i, i + len(nm)))
                break
    for word, key in sorted({**SYNONYMS, **INCOME_KEYS}.items(), key=lambda kv: -len(kv[0])):
        i = t.find(word)
        if i < 0 or not free(i, i + len(word)):
            continue
        if not CJK.search(word) and not re.search(rf"\b{re.escape(word)}s?\b", t):
            continue
        keys = key if isinstance(key, list) else [key]
        found = [cats[k] for k in keys if k in cats]
        if found:
            for c in found:
                if c.id not in e.category_ids:
                    e.category_ids.append(c.id)
            e.category_names.append(word if lang == "en" else word)
            used_spans.append((i, i + len(word)))
    return e


# ------------------------------------------------------------------------------ intents
INTENT_PATTERNS = [
    ("scenario", r"would i save|if i (?:reduce|cut|spend less)|reduced? .* by \d+|少花|如果.*(?:减少|少)|可以多存"),
    ("explain_change", r"\bwhy\b|为什么|原因|怎么.*多了"),
    ("categories_trend", r"categor(?:y|ies) .*increas|which .*increas|哪些.*(?:增加|上涨|变多)"),
    ("unusual", r"unusual|anomal|suspicious|strange|异常|不寻常|奇怪"),
    ("recurring", r"recurring|subscription|fixed (?:cost|expense)|regular payment|定期|订阅|固定支出|固定开销"),
    ("net_worth", r"net worth|total assets|净资产|总资产|身家"),
    ("budget", r"budget|预算"),
    ("goal", r"\bgoals?\b|目标"),
    ("forecast", r"forecast|on track|end of (?:the )?month|project|预计|预测|月底"),
    ("cash_flow", r"cash ?flow|现金流"),
    ("largest", r"largest|biggest|most expensive|top \d+ transaction|最大|最贵|金额最高"),
    ("merchants", r"\bmerchants?\b|\bshops?\b|\bstores?\b|where do i spend|商家|哪些店|哪家店"),
    ("breakdown", r"breakdown|where did my money go|which categor|spending by category|分类|哪些类别|花在哪|都花在"),
    ("average_savings", r"average.*(?:save|saving)|平均.*存|每个月.*存"),
    ("savings", r"\bsav(?:e|ed|ing|ings)\b|savings rate|储蓄|存了|存下|结余|攒"),
    ("income", r"income|earn|salary|paid me|收入|工资|赚|薪水"),
    ("average_spend", r"average.*(?:spend|expenditure|expense)|lifestyle|平均.*(?:花|支出|消费)"),
    ("count", r"how many times|how often|number of|多少次|几次"),
    ("transactions", r"show (?:me )?(?:the |my )?transactions|list (?:the |my )?transactions|显示.*交易|列出.*交易|查看.*交易"),
    ("spending", r"spend|spent|spending|expens|cost|paid|pay for|花了|花费|支出|消费|开销|花多少|用了多少"),
]
COMPARE_RE = re.compile(r"\b(?:versus|vs\.?|compared? (?:to|with)|against)\b|对比|相比|比较|和.*比|与.*比")


def detect_intent(q: str) -> str | None:
    t = q.lower()
    for name, pat in INTENT_PATTERNS:
        if re.search(pat, t):
            return name
    return None


# ------------------------------------------------------------------------------ tools (read-only)
def _filters(p: Period, e: Entities | None = None, confirmed_only: bool = False) -> AN.Filters:
    f = AN.Filters(start=p.start, end=p.end, confirmed_only=confirmed_only)
    if e:
        f.category_ids = e.category_ids or None
        f.merchant_ids = e.merchant_ids or None
        f.tag_ids = e.tag_ids or None
    return f


def _source_txns(s: Session, f: AN.Filters, kind: str = "expense", limit: int = 50) -> list[dict]:
    rows = AN._txn_amounts(s, f, kind)
    rows.sort(key=lambda r: -r[2])
    return AN._txn_rows(s, [r[0] for r in rows[:limit]], {r[0]: r[2] for r in rows[:limit]})


def tool_spending(s, p: Period, e: Entities, ctx) -> dict:
    f = _filters(p, e, ctx["confirmed_only"])
    tot = AN.totals(s, f)
    return {"tool": "get_spending_summary", "expense_minor": tot["expense_minor"], "gross_minor": tot["gross_expense_minor"],
            "offsets_minor": tot["offsets_minor"], "count": tot["expense_txn_count"], "provisional_minor": tot["provisional_minor"],
            "transactions": _source_txns(s, f), "filters": _filter_desc(p, e, ctx["lang"])}


def tool_income(s, p: Period, e: Entities, ctx) -> dict:
    f = _filters(p, e, ctx["confirmed_only"])
    inc = AN.income_analysis(s, f)
    return {"tool": "get_income_summary", "income_minor": inc["total_income_minor"], "by_type": inc["by_type"],
            "transactions": _source_txns(s, f, "income"), "filters": _filter_desc(p, e, ctx["lang"])}


def tool_savings(s, p: Period, e: Entities, ctx) -> dict:
    tot = AN.totals(s, _filters(p, None, ctx["confirmed_only"]))
    return {"tool": "get_cash_flow", "income_minor": tot["income_minor"], "expense_minor": tot["expense_minor"],
            "net_savings_minor": tot["net_savings_minor"], "savings_rate": tot["savings_rate"],
            "filters": _filter_desc(p, None, ctx["lang"])}


def tool_breakdown(s, p: Period, e: Entities, ctx) -> dict:
    f = _filters(p, e, ctx["confirmed_only"])
    rows = AN.category_breakdown(s, f, level="leaf" if e.category_ids else "parent")
    return {"tool": "get_category_breakdown", "rows": rows[:12], "total_minor": sum(r["amount_minor"] for r in rows),
            "filters": _filter_desc(p, e, ctx["lang"])}


def tool_merchants(s, p: Period, e: Entities, ctx) -> dict:
    f = _filters(p, e, ctx["confirmed_only"])
    return {"tool": "get_merchant_breakdown", "rows": AN.merchant_breakdown(s, f, 10), "filters": _filter_desc(p, e, ctx["lang"])}


def tool_largest(s, p: Period, e: Entities, ctx) -> dict:
    f = _filters(p, e, ctx["confirmed_only"])
    return {"tool": "get_transaction_details", "transactions": AN.largest_transactions(s, f, ctx.get("limit") or 10),
            "filters": _filter_desc(p, e, ctx["lang"])}


def tool_compare_groups(s, p: Period, groups: list[tuple[str, Entities]], ctx) -> dict:
    out = []
    for label, ent in groups:
        tot = AN.totals(s, _filters(p, ent, ctx["confirmed_only"]))
        out.append({"label": label, "expense_minor": tot["expense_minor"], "count": tot["expense_txn_count"]})
    return {"tool": "compare_periods", "groups": out, "filters": _filter_desc(p, None, ctx["lang"])}


def tool_explain_change(s, p: Period, e: Entities, ctx) -> dict:
    today = ctx["today"]
    start, eff_end, partial = AN.elapsed_period(p.start, p.end, today)
    prev_start = AN.add_months(p.start, -1)
    prev_end = min(prev_start + timedelta(days=(eff_end - start).days), p.start - timedelta(days=1))
    cur_f, prev_f = _filters(Period(start, eff_end, "", ""), e, ctx["confirmed_only"]), \
        _filters(Period(prev_start, prev_end, "", ""), e, ctx["confirmed_only"])
    att = AN.attribution(s, cur_f, prev_f, level="leaf" if e.category_ids else "parent")
    att["partial"] = partial
    att["previous_period"] = [prev_start.isoformat(), prev_end.isoformat()]
    att["current_period"] = [start.isoformat(), eff_end.isoformat()]
    att["coverage_current"] = period_coverage_note(s, start, eff_end)
    att["coverage_previous"] = period_coverage_note(s, prev_start, prev_end)
    att["tool"] = "explain_spending_change"
    att["filters"] = _filter_desc(p, e, ctx["lang"])
    return att


def tool_categories_trend(s, p: Period, e: Entities, ctx) -> dict:
    today = ctx["today"]
    ms = date(today.year, today.month, 1)
    cur = AN.Filters(start=AN.add_months(ms, -3), end=ms - timedelta(days=1), confirmed_only=ctx["confirmed_only"])
    prev = AN.Filters(start=AN.add_months(ms, -6), end=AN.add_months(ms, -3) - timedelta(days=1), confirmed_only=ctx["confirmed_only"])
    rows = AN.category_breakdown(s, cur, compare=prev)
    rising = [r for r in rows if r["change_minor"] > 0 and r["previous_minor"] > 0]
    rising.sort(key=lambda r: -r["change_minor"])
    return {"tool": "compare_periods", "rows": rising[:8], "current": [cur.start.isoformat(), cur.end.isoformat()],
            "previous": [prev.start.isoformat(), prev.end.isoformat()]}


def tool_recurring(s, p, e, ctx) -> dict:
    rows = [r for r in planning.recurring_list(s) if r["is_active"] and r["group"] == "expense"]
    other = [r for r in planning.recurring_list(s) if r["is_active"] and r["group"] != "expense"]
    return {"tool": "get_recurring_payments", "rows": rows[:30], "monthly_total_minor": sum(r["monthly_minor"] for r in rows),
            "other_monthly_minor": sum(r["monthly_minor"] for r in other), "other_count": len(other)}


def tool_net_worth(s, p, e, ctx) -> dict:
    nw = wealth.net_worth(s, ctx["today"])
    return {"tool": "get_net_worth", **{k: nw[k] for k in ("net_worth_minor", "assets_minor", "liabilities_minor",
                                                            "liquid_minor", "unknown_balances", "as_of")}}


def tool_budget(s, p, e, ctx) -> dict:
    from app.models import Budget
    rows = [planning.budget_status(s, b, ctx["today"]) for b in s.scalars(select(Budget).where(Budget.is_active.is_(True))).all()]
    return {"tool": "get_budget_status", "rows": rows}


def tool_goals(s, p, e, ctx) -> dict:
    rows = [planning.goal_status(s, g, ctx["today"]) for g in s.scalars(select(Goal).where(Goal.status == "active")).all()]
    return {"tool": "get_goal_progress", "rows": rows}


def tool_unusual(s, p: Period, e, ctx) -> dict:
    from app.services.insights import detect_anomalies
    found = detect_anomalies(s, p.start, min(p.end, ctx["today"]), create_reviews=False)
    return {"tool": "detect_unusual_spending", "rows": found[:10]}


def tool_forecast(s, p, e, ctx) -> dict:
    return {"tool": "forecast", **planning.forecast_month(s, ctx["today"])}


def tool_cash_flow(s, p: Period, e, ctx) -> dict:
    cf = AN.cash_flow(s, _filters(p))
    return {"tool": "get_cash_flow", **{k: cf[k] for k in ("cash_received_minor", "cash_paid_minor", "net_cash_flow_minor")},
            "filters": _filter_desc(p, None, ctx["lang"])}


def _complete_months(today: date, n: int) -> tuple[date, date]:
    ms = date(today.year, today.month, 1)
    return AN.add_months(ms, -n), ms - timedelta(days=1)


def tool_average(s, p, e: Entities, ctx, kind: str) -> dict:
    a, b = _complete_months(ctx["today"], 6)
    f = AN.Filters(start=a, end=b, confirmed_only=ctx["confirmed_only"])
    series = AN.monthly_series(s, f)
    months = [m for m in series if m["has_data"]]
    if kind == "savings":
        vals = [m["savings_minor"] for m in months]
    elif kind == "lifestyle":
        travel = [c.id for c in s.scalars(select(Category).where(Category.key == "travel")).all()]
        vals = []
        for m in months:
            ma, mb = AN.month_bounds(m["month"])
            vals.append(next(v["expense_minor"] for v in AN.normalised(s, f.shifted(ma, mb), travel) if v["key"] == "regular"))
    else:
        ff = _filters(Period(a, b, "", ""), e, ctx["confirmed_only"])
        vals = [m["expense_minor"] for m in AN.monthly_series(s, ff) if m["has_data"]]
    avg = int((Decimal(sum(vals)) / len(vals)).quantize(Decimal(1), rounding=ROUND_HALF_UP)) if vals else None
    return {"tool": "get_spending_summary", "kind": kind, "average_minor": avg, "months": len(vals),
            "monthly": [{"month": m["month"], "value_minor": v} for m, v in zip(months, vals)],
            "range": [a.isoformat(), b.isoformat()]}


def tool_scenario(s, q: str, e: Entities, ctx) -> dict:
    lang = ctx["lang"]
    pct_m = re.search(r"(\d+(?:\.\d+)?)\s*%|百分之([\d一二三四五六七八九十]+)", q)
    amt_m = re.search(r"(?:sgd|s\$|\$)\s*([\d,]+(?:\.\d+)?)|([\d,]+(?:\.\d+)?)\s*(?:dollars|元|块|新币)|"
                      r"([一二两三四五六七八九十百千万]+)\s*(?:块|元|新币)", q, re.I)
    a, b = _complete_months(ctx["today"], 3)
    if pct_m:
        p = Decimal(pct_m.group(1)) if pct_m.group(1) else Decimal(zh_to_int(pct_m.group(2)) or 0)
        f = _filters(Period(a, b, "", ""), e, ctx["confirmed_only"])
        base = AN.totals(s, f)["expense_minor"]
        monthly_base = int(Decimal(base) / 3)
        monthly_saving = int((Decimal(monthly_base) * p / 100).quantize(Decimal(1), rounding=ROUND_HALF_UP))
        return {"tool": "calculate_savings_scenario", "mode": "percent", "percent": str(p), "monthly_base_minor": monthly_base,
                "basis_months": [a.isoformat(), b.isoformat()], "monthly_saving_minor": monthly_saving,
                "annual_saving_minor": monthly_saving * 12, "target": e.category_names or (["all spending"] if lang == "en" else ["全部支出"])}
    if amt_m:
        raw = amt_m.group(1) or amt_m.group(2)
        val = Decimal(raw.replace(",", "")) if raw else Decimal(zh_to_int(amt_m.group(3)) or 0)
        monthly = int(val * 100)
        return {"tool": "calculate_savings_scenario", "mode": "amount", "monthly_saving_minor": monthly,
                "annual_saving_minor": monthly * 12, "assumption": "constant monthly reduction, no interest or returns"}
    return {"tool": "calculate_savings_scenario", "mode": "unclear"}


def tool_count(s, p, e, ctx) -> dict:
    f = _filters(p, e, ctx["confirmed_only"])
    rows = AN._txn_amounts(s, f)
    n = len([r for r in rows if r[2] > 0])
    total = sum(r[2] for r in rows)
    return {"tool": "get_transaction_details", "count": n, "expense_minor": total,
            "average_minor": total // n if n else None, "transactions": _source_txns(s, f), "filters": _filter_desc(p, e, ctx["lang"])}


def _filter_desc(p: Period, e: Entities | None, lang: str) -> dict:
    return {"period": p.label(lang), "start": p.start.isoformat(), "end": p.end.isoformat(),
            "categories": e.category_names if e else [], "merchants": e.merchant_names if e else [],
            "tags": e.tag_names if e else []}


TOOL_NAMES = ["get_spending_summary", "get_income_summary", "get_category_breakdown", "get_merchant_breakdown",
              "compare_periods", "get_cash_flow", "get_transaction_details", "get_budget_status", "get_recurring_payments",
              "get_net_worth", "get_goal_progress", "detect_unusual_spending", "explain_spending_change",
              "calculate_savings_scenario"]


# ------------------------------------------------------------------------------ answer composition
def _subject(e: Entities, lang: str) -> str:
    names = e.tag_names + e.merchant_names + e.category_names
    if not names:
        return ""
    joined = ("、" if lang == "zh" else ", ").join(dict.fromkeys(names))
    return joined


DRIVER_ZH = {"new spending this period": "本期新增支出", "no spending this period": "本期无支出", "exceptional purchases": "特殊大额消费",
             "more frequent purchases": "消费次数增加", "fewer purchases": "消费次数减少",
             "higher average purchase amount": "平均每笔金额上升", "lower average purchase amount": "平均每笔金额下降"}


def _when(label: str, lang: str) -> str:
    """'November 2026' -> 'in November 2026'; '2026-01-01 to 2026-03-31' -> 'from …'; 'this month' unchanged."""
    if lang == "zh" or not label:
        return label
    if re.match(r"\d{4}-\d{2}-\d{2}", label):
        return "from " + label
    if re.match(r"(?:[A-Z][a-z]+ \d{4}|\d{4})", label):
        return "in " + label
    return "over " + label if label.startswith("the last") else label


def _pct_change(cur: int, prev: int) -> str:
    if not prev:
        return ""
    v = (cur - prev) * 100 / abs(prev)
    return f"{'+' if v >= 0 else '−'}{abs(v):.1f}%"


def compose(intent: str, r: dict, p: Period | None, e: Entities, lang: str) -> tuple[str, dict | None]:
    """Deterministic answer text + optional visual (table/chart)."""
    zh = lang == "zh"
    pl = _when(p.label(lang), lang) if p else ""
    subj = _subject(e, lang)
    visual = None
    if intent in ("spending", "transactions"):
        amt = r["expense_minor"]
        if zh:
            txt = f"{pl}{'在' + subj + '上' if subj else ''}的支出为 **{money(amt)}**（{r['count']} 笔交易）。"
        else:
            txt = f"You spent **{money(amt)}**{' on ' + subj if subj else ''} {pl} across {r['count']} transaction(s)."
        if r["offsets_minor"]:
            txt += (f" 其中已扣除退款/报销 {money(r['offsets_minor'])}（总消费 {money(r['gross_minor'])}）。" if zh else
                    f" This is net of {money(r['offsets_minor'])} in refunds/reimbursements (gross {money(r['gross_minor'])}).")
        if r["provisional_minor"]:
            txt += (f" 其中 {money(r['provisional_minor'])} 为待确认数据。" if zh else
                    f" {money(r['provisional_minor'])} of this is provisional (awaiting review).")
        if r["count"] == 0:
            txt = (f"{pl}没有找到{subj + '的' if subj else ''}支出记录。" if zh else
                   f"I found no spending{' on ' + subj if subj else ''} {pl}.")
        visual = {"type": "transactions", "rows": r["transactions"][:20]}
    elif intent == "income":
        txt = (f"{pl}的收入为 **{money(r['income_minor'])}**。" if zh else f"Your income {pl} was **{money(r['income_minor'])}**.")
        if r["by_type"]:
            parts = [f"{x['label']} {money(x['amount_minor'])}" for x in r["by_type"][:4]]
            txt += (" 构成：" + "；".join(parts) + "。") if zh else (" Breakdown: " + "; ".join(parts) + ".")
        visual = {"type": "transactions", "rows": r["transactions"][:20]}
    elif intent == "savings":
        rate = f"{Decimal(r['savings_rate']):.2f}%" if r["savings_rate"] is not None else None
        if zh:
            txt = (f"{pl}收入 {money(r['income_minor'])}，支出 {money(r['expense_minor'])}，净储蓄 **{money(r['net_savings_minor'])}**"
                   + (f"，储蓄率 {rate}。" if rate else "。由于没有收入，无法计算储蓄率。"))
        else:
            txt = (f"{pl.capitalize()}: income {money(r['income_minor'])}, expenses {money(r['expense_minor'])}, net savings "
                   f"**{money(r['net_savings_minor'])}**" + (f" (savings rate {rate})." if rate else
                                                            ". The savings rate is not shown because there was no recognised income."))
    elif intent == "breakdown":
        rows = r["rows"]
        if not rows:
            txt = f"{pl}没有支出数据。" if zh else f"There is no spending data {pl}."
        else:
            top = rows[:5]
            items = [f"{(x['name_zh'] if zh else x['name'])} {money(x['amount_minor'])}" for x in top]
            txt = (f"{pl}支出最多的类别：" + "；".join(items) + f"。合计 {money(r['total_minor'])}。") if zh else \
                (f"Top categories {pl}: " + "; ".join(items) + f". Total {money(r['total_minor'])}.")
            visual = {"type": "bar", "rows": [{"label": x["name_zh"] if zh else x["name"], "value_minor": x["amount_minor"],
                                               "color": x["color"]} for x in rows]}
    elif intent == "merchants":
        rows = r["rows"]
        if not rows:
            txt = f"{pl}没有商家消费记录。" if zh else f"No merchant spending found {pl}."
        else:
            items = [f"{x['name']} {money(x['amount_minor'])}（{x['count']}笔）" if zh else
                     f"{x['name']} {money(x['amount_minor'])} ({x['count']}×)" for x in rows[:5]]
            txt = (f"{pl}消费最多的商家：" + "；".join(items) + "。") if zh else (f"Merchants receiving the most {pl}: " + "; ".join(items) + ".")
            visual = {"type": "bar", "rows": [{"label": x["name"], "value_minor": x["amount_minor"]} for x in rows]}
    elif intent == "largest":
        rows = r["transactions"]
        items = [f"{x['date']} {x['merchant'] or x['description'][:30]} {money(x['recognised_minor'])}" for x in rows[:5]]
        txt = ((f"{pl}金额最大的交易：" + "；".join(items) + "。") if zh else (f"Largest transactions {pl}: " + "; ".join(items) + ".")) \
            if rows else ("没有找到交易。" if zh else "No transactions found.")
        visual = {"type": "transactions", "rows": rows}
    elif intent == "compare_periods":
        a_, b_ = r["periods"]
        key = {"income": "income_minor", "savings": "net_savings_minor"}.get(r.get("metric"), "expense_minor")
        cur, prev = a_[key], b_[key]
        diff = cur - prev
        la, lb = (a_["label_zh"], b_["label_zh"]) if zh else (_when(a_["label_en"], lang), _when(b_["label_en"], lang))
        pct_ = _pct_change(cur, prev)
        if zh:
            what = {"income_minor": "收入", "net_savings_minor": "净储蓄"}.get(key, (f"在{subj}上的支出" if subj else "支出"))
            txt = f"{la}{what}为 **{money(cur)}**，{lb}为 {money(prev)}"
            txt += "，两者持平。" if diff == 0 else f"，{'增加' if diff > 0 else '减少'} {money(abs(diff))}" + (f"（{pct_}）。" if pct_ else "。")
        else:
            what = {"income_minor": "Your income", "net_savings_minor": "Your net savings"}.get(key, "")
            if key == "expense_minor":
                txt = f"You spent **{money(cur)}**{' on ' + subj if subj else ''} {la}, compared with {money(prev)} {lb}"
            else:
                txt = f"{what} {la} was **{money(cur)}**, compared with {money(prev)} {lb}"
            txt += " — no change." if diff == 0 else f" — {money(abs(diff))} {'more' if diff > 0 else 'less'}" + (f" ({pct_})." if pct_ else ".")
        if r.get("movers") and key == "expense_minor":
            items = [f"{(m_['name_zh'] or m_['name']) if zh else m_['name']} {'+' if m_['change_minor'] > 0 else '−'}{money(abs(m_['change_minor']))}"
                     for m_ in r["movers"]]
            txt += ("变化最大的类别：" + "；".join(items) + "。") if zh else (" Biggest category changes: " + "; ".join(items) + ".")
        if r.get("partial_days"):
            txt += (f"（注意：{a_['label_zh']}尚未结束，目前仅有 {r['partial_days']} 天的数据。）" if zh else
                    f" (Note: {a_['label_en']} is still in progress — {r['partial_days']} day(s) so far.)")
        visual = {"type": "bar", "rows": [{"label": b_["label_zh"] if zh else b_["label_en"], "value_minor": prev},
                                          {"label": a_["label_zh"] if zh else a_["label_en"], "value_minor": cur}]}
    elif intent == "compare_groups":
        g = r["groups"]
        items = [f"{x['label']} {money(x['expense_minor'])}" for x in g]
        diff = g[0]["expense_minor"] - g[1]["expense_minor"] if len(g) == 2 else None
        txt = ((f"{pl}：" + " 对比 ".join(items) + (f"，相差 {money(abs(diff))}。" if diff is not None else "。")) if zh else
               (f"{pl.capitalize()}: " + " versus ".join(items) + (f" — a difference of {money(abs(diff))}." if diff is not None else ".")))
        visual = {"type": "bar", "rows": [{"label": x["label"], "value_minor": x["expense_minor"]} for x in g]}
    elif intent == "explain_change":
        ch = r["change_minor"]
        cats = [c for c in r["categories"] if (c["change_minor"] > 0) == (ch > 0)][:3]
        parts = []
        for c in cats:
            drv = DRIVER_ZH.get(c["driver"], c["driver"]) if zh else c["driver"]
            parts.append(f"{c.get('name_zh') or c['name']} {'+' if c['change_minor'] > 0 else '-'}{money(abs(c['change_minor']))}（{drv}）" if zh else
                         f"{c['name']} {'+' if c['change_minor'] > 0 else '-'}{money(abs(c['change_minor']))} ({drv})")
        basis = ("与上月同期相比" if r.get("partial") else "与上月相比") if zh else \
            ("compared with the same days last month" if r.get("partial") else "compared with last month")
        if zh:
            txt = (f"{basis}，支出从 {money(r['previous_total_minor'])} 变为 {money(r['current_total_minor'])}，"
                   f"{'增加' if ch > 0 else '减少'}了 **{money(abs(ch))}**。主要原因：" + "；".join(parts) + "。")
        else:
            txt = (f"Spending went from {money(r['previous_total_minor'])} to {money(r['current_total_minor'])} {basis} — "
                   f"{'up' if ch > 0 else 'down'} **{money(abs(ch))}**. Main contributors: " + "; ".join(parts) + ".")
        if r["coverage_current"].get("status") == "incomplete" or r["coverage_previous"].get("status") == "incomplete":
            txt += " 注意：部分账户的对账单覆盖不完整，比较结果可能受影响。" if zh else \
                " Note: statement coverage is incomplete for one of the periods, which may affect this comparison."
        if ch == 0 and not parts:
            txt = "两个期间的支出相同。" if zh else "Spending is unchanged between the two periods."
        wf = dict(r["waterfall"])
        if zh:
            zh_names = {c["category_id"]: c.get("name_zh") or c["name"] for c in r["categories"]}
            wf["steps"] = [{**st, "label": zh_names.get(st.get("category_id"), st["label"]) if st.get("category_id") else "其他类别"}
                           for st in wf["steps"]]
        visual = {"type": "waterfall", **wf}
    elif intent == "categories_trend":
        rows = r["rows"]
        items = [f"{x['name']} +{money(x['change_minor'])}" for x in rows[:5]]
        txt = (("与之前三个月相比，增长的类别：" + "；".join(items) + "。") if zh else
               ("Categories increasing in the last 3 complete months vs the 3 months before: " + "; ".join(items) + ".")) \
            if rows else ("没有发现明显增长的类别。" if zh else "No categories increased between those periods.")
        visual = {"type": "bar", "rows": [{"label": x["name"], "value_minor": x["change_minor"]} for x in rows]}
    elif intent == "recurring":
        rows = r["rows"]
        items = [f"{x['name']} {money(x['typical_amount_minor'])}/{x['frequency']}" for x in rows[:8]]
        txt = ((f"检测到 {len(rows)} 项定期支出，约合每月 **{money(r['monthly_total_minor'])}**：" + "；".join(items) + "。") if zh else
               (f"I found {len(rows)} active recurring payment(s), about **{money(r['monthly_total_minor'])}** per month: "
                + "; ".join(items) + ".")) if rows else ("尚未检测到定期支出（需要至少三次规律付款）。" if zh else
                                                         "No recurring payments detected yet (needs at least 3 regular charges).")
        visual = {"type": "table", "columns": ["name", "frequency", "typical_amount_minor", "next_expected_date"], "rows": rows}
    elif intent == "net_worth":
        txt = (f"截至 {r['as_of']}，净资产为 **{money(r['net_worth_minor'])}**（资产 {money(r['assets_minor'])}，负债 {money(r['liabilities_minor'])}）。"
               if zh else f"Your net worth as of {r['as_of']} is **{money(r['net_worth_minor'])}** (assets {money(r['assets_minor'])}, "
                          f"liabilities {money(r['liabilities_minor'])}).")
        if r["unknown_balances"]:
            txt += (f" 有 {len(r['unknown_balances'])} 个账户余额未知，未计入。" if zh else
                    f" {len(r['unknown_balances'])} account(s) have no known balance and are excluded.")
    elif intent == "budget":
        rows = r["rows"]
        items = [f"{x['name']} {money(x['spent_minor'])}/{money(x['available_minor'])}（{x['status']}）" for x in rows[:8]]
        txt = (("预算情况：" + "；".join(items) + "。") if zh else ("Budget status: " + "; ".join(items) + ".")) if rows else \
            ("尚未设置预算。" if zh else "You have not set any budgets yet.")
        visual = {"type": "table", "columns": ["name", "spent_minor", "available_minor", "status"], "rows": rows}
    elif intent == "goal":
        rows = r["rows"]
        items = [f"{x['name']} {money(x['current_minor'])}/{money(x['target_minor'])}" for x in rows]
        txt = (("目标进度：" + "；".join(items) + "。") if zh else ("Goal progress: " + "; ".join(items) + ".")) if rows else \
            ("尚未设置财务目标。" if zh else "You have no active goals.")
    elif intent == "unusual":
        rows = r["rows"]
        txt = (("发现以下值得注意的情况（仅供参考，并非欺诈判断）：" + "；".join(x["title"] for x in rows[:5]) + "。") if zh else
               ("Items worth a look (for attention only — not an indication of fraud): " + "; ".join(x["title"] for x in rows[:5]) + ".")) \
            if rows else ("没有发现异常支出（或历史数据不足以判断）。" if zh else "Nothing unusual found (or there is not enough history to judge).")
        visual = {"type": "list", "rows": [{"title": x["title"], "body": x["body"]} for x in rows]}
    elif intent == "forecast":
        if r.get("projection_minor") is None:
            txt = "目前数据不足，无法可靠地预测月底支出。" if zh else "There is not enough data yet for a reliable month-end projection."
        else:
            txt = (f"本月至今支出 {money(r['spent_to_date_minor'])}，预计月底约 **{money(r['projection_minor'])}**"
                   f"（方法：{r['method']}，置信度：{r['confidence']}）。" if zh else
                   f"Spending so far this month is {money(r['spent_to_date_minor'])}; the month-end estimate is about "
                   f"**{money(r['projection_minor'])}** (method: {r['method']}, confidence: {r['confidence']}).")
            if r.get("range_low_minor") is not None:
                txt += (f" 区间 {money(r['range_low_minor'])}–{money(r['range_high_minor'])}。" if zh else
                        f" Range {money(r['range_low_minor'])}–{money(r['range_high_minor'])}.")
    elif intent == "cash_flow":
        txt = (f"{pl}现金流入 {money(r['cash_received_minor'])}，流出 {money(r['cash_paid_minor'])}，净现金流 **{money(r['net_cash_flow_minor'])}**。"
               if zh else f"Cash flow {pl}: received {money(r['cash_received_minor'])}, paid {money(r['cash_paid_minor'])}, "
                          f"net **{money(r['net_cash_flow_minor'])}**.")
    elif intent in ("average_spend", "average_savings"):
        if r["average_minor"] is None:
            txt = "数据不足，无法计算平均值。" if zh else "There is not enough complete-month data to calculate an average."
        else:
            what = {"savings": ("每月平均储蓄", "average monthly savings"), "lifestyle": ("每月平均日常生活支出（不含旅行、特殊及可报销支出）",
                                                                         "average monthly lifestyle spending (excluding travel, exceptional and reimbursable items)"),
                    "spend": ("每月平均支出", "average monthly spending")}[r["kind"]]
            txt = (f"过去 {r['months']} 个完整月份的{what[0]}为 **{money(r['average_minor'])}**。" if zh else
                   f"Your {what[1]}{' on ' + subj if subj and r['kind'] == 'spend' else ''} over the last {r['months']} complete "
                   f"month(s) is **{money(r['average_minor'])}**.")
            visual = {"type": "bar", "rows": [{"label": m["month"], "value_minor": m["value_minor"]} for m in r["monthly"]]}
    elif intent == "scenario":
        if r["mode"] == "percent":
            tgt = "、".join(r["target"]) if zh else ", ".join(r["target"])
            txt = (f"过去三个月{tgt}平均每月 {money(r['monthly_base_minor'])}。若减少 {r['percent']}%，每月可多存 "
                   f"**{money(r['monthly_saving_minor'])}**，一年约 **{money(r['annual_saving_minor'])}**（假设支出模式不变）。" if zh else
                   f"Over the last 3 complete months, {tgt} averaged {money(r['monthly_base_minor'])}/month. Reducing it by "
                   f"{r['percent']}% would save about **{money(r['monthly_saving_minor'])}** per month, or "
                   f"**{money(r['annual_saving_minor'])}** per year (assuming the same spending pattern).")
        elif r["mode"] == "amount":
            txt = (f"每月少花 {money(r['monthly_saving_minor'])}，一年可多存 **{money(r['annual_saving_minor'])}**（不计利息或投资收益）。" if zh else
                   f"Spending {money(r['monthly_saving_minor'])} less each month would add **{money(r['annual_saving_minor'])}** "
                   "per year (no interest or investment returns assumed).")
        else:
            txt = ("请说明减少的比例或金额，例如“购物减少15%”或“每月少花500元”。" if zh else
                   "Please specify the reduction, e.g. 'reduce shopping by 15%' or 'spend SGD 500 less per month'.")
    elif intent == "count":
        txt = (f"{pl}{subj}共 **{r['count']}** 笔，合计 {money(r['expense_minor'])}" + (f"，平均每笔 {money(r['average_minor'])}。" if r["average_minor"] else "。")
               if zh else f"{r['count']} transaction(s){' at/on ' + subj if subj else ''} {pl}, totalling {money(r['expense_minor'])}"
                          + (f" (average {money(r['average_minor'])})." if r["average_minor"] else "."))
        visual = {"type": "transactions", "rows": r["transactions"][:20]}
    else:
        txt = ""
    return txt, visual


SUGGESTIONS = {
    "en": ["How much did I spend this month?", "Why did my spending increase this month?",
           "Which merchants received the most money from me this year?", "What are my recurring expenses?",
           "How much did I spend on food delivery during the last three months?", "How much did I save last year?",
           "Which transactions are unusual?", "How much would I save if I reduced shopping by 15%?"],
    "zh": ["我这个月一共花了多少钱？", "为什么我这个月比上个月多花了这么多钱？", "我过去三个月在外卖上花了多少钱？",
           "我有哪些固定支出？", "我在哪些商家消费最多？", "我每个月平均能存多少钱？", "如果每个月少花五百块，一年可以多存多少钱？"],
}

PLANNER_SYSTEM = (
    "You convert a personal-finance question into ONE structured request for a read-only analytics API. "
    "Choose the single best tool. Dates must be ISO (YYYY-MM-DD). Use null when unknown. Never answer the question yourself."
)
PLANNER_SCHEMA = {"type": "object", "properties": {
    "tool": {"type": "string", "enum": TOOL_NAMES + ["unsupported"]},
    "start": {"type": ["string", "null"]}, "end": {"type": ["string", "null"]},
    "category": {"type": ["string", "null"]}, "merchant": {"type": ["string", "null"]}},
    "required": ["tool", "start", "end", "category", "merchant"]}
TOOL_TO_INTENT = {"get_spending_summary": "spending", "get_income_summary": "income", "get_category_breakdown": "breakdown",
                  "get_merchant_breakdown": "merchants", "compare_periods": "explain_change", "get_cash_flow": "cash_flow",
                  "get_transaction_details": "largest", "get_budget_status": "budget", "get_recurring_payments": "recurring",
                  "get_net_worth": "net_worth", "get_goal_progress": "goal", "detect_unusual_spending": "unusual",
                  "explain_spending_change": "explain_change", "calculate_savings_scenario": "scenario"}


def _ai_plan(s: Session, q: str, today: date) -> dict | None:
    from app.ai import manager
    from app.ai.base import AIError, AIUnavailable
    from app.ai.safety import neutralise, redact
    clean, _ = neutralise(q[:500])
    if manager.is_external("assistant"):
        clean = redact(clean)
    try:
        out, _meta = manager.call_json("assistant", PLANNER_SYSTEM, f"Today is {today.isoformat()}.\nQuestion: {clean}",
                                       PLANNER_SCHEMA, timeout=60)
    except (AIUnavailable, AIError):
        return None
    if not isinstance(out, dict) or out.get("tool") not in TOOL_NAMES:
        return None
    return out


def _run(s: Session, intent: str, q: str, p: Period, e: Entities, ctx: dict) -> dict:
    if intent in ("spending", "transactions"):
        return tool_spending(s, p, e, ctx)
    return {"income": tool_income, "savings": tool_savings, "breakdown": tool_breakdown, "merchants": tool_merchants,
            "largest": tool_largest, "explain_change": tool_explain_change, "categories_trend": tool_categories_trend,
            "recurring": tool_recurring, "net_worth": tool_net_worth, "budget": tool_budget, "goal": tool_goals,
            "unusual": tool_unusual, "forecast": tool_forecast, "cash_flow": tool_cash_flow, "count": tool_count,
            }.get(intent, tool_spending)(s, p, e, ctx) if intent not in ("average_spend", "average_savings", "scenario") else (
        tool_average(s, p, e, ctx, "savings" if intent == "average_savings" else
                     ("lifestyle" if re.search(r"lifestyle|生活", q.lower()) else "spend"))
        if intent != "scenario" else tool_scenario(s, q, e, ctx))


PERIOD_SPLIT_RE = re.compile(r"\bversus\b|\bvs\.?(?=\s)|\bcompared? (?:to|with)\b|\bagainst\b|对比|相比|比较|与|和|跟", re.I)
PREV_PERIOD_RE = re.compile(r"\b(?:the )?(?:month before|previous period|prior period|period before|month prior)\b|上一期|前一个月|之前一个月|前一期")


def _split_periods(q: str, today: date) -> tuple[Period, Period] | None:
    """'food in November vs October' / '11月和10月比' -> (November, October). None unless two different periods."""
    parts = PERIOD_SPLIT_RE.split(q, maxsplit=1)
    if len(parts) != 2:
        return None
    left, right = parts
    pa = parse_period(left, today)
    if PREV_PERIOD_RE.search(right.lower()):
        base = pa or default_period(today)
        months = (base.end.year - base.start.year) * 12 + base.end.month - base.start.month + 1
        if base.start.day == 1 and base.end == _month(base.end.year, base.end.month)[1]:
            a = AN.add_months(base.start, -months)
            b = base.start - timedelta(days=1)
            lbl = (a.strftime("%B %Y"), f"{a.year}年{a.month}月") if months == 1 else \
                (f"{a.strftime('%b %Y')}–{b.strftime('%b %Y')}", f"{a.year}年{a.month}月至{b.year}年{b.month}月")
        else:
            n = (base.end - base.start).days + 1
            b = base.start - timedelta(days=1)
            a = b - timedelta(days=n - 1)
            lbl = (f"{a.isoformat()} to {b.isoformat()}", f"{a.isoformat()}至{b.isoformat()}")
        return base, Period(a, b, *lbl)
    pb = parse_period(right, today)
    if pb is None:
        return None
    pa = pa or default_period(today)
    # "November 2025 vs October" -> October 2025, not October of the current year
    if not re.search(r"\d{4}", right) and pb.start.day == 1 and pb.end == _month(pb.start.year, pb.start.month)[1] \
            and pb.start.month == pb.end.month and pa.start.month == pa.end.month and pa.start.year == pa.end.year:
        y = pa.start.year if pb.start.month < pa.start.month else pa.start.year - 1
        a, b = _month(y, pb.start.month)
        pb = Period(a, b, a.strftime("%B %Y"), f"{y}年{pb.start.month}月")
    if (pa.start, pa.end) == (pb.start, pb.end):
        return None
    return pa, pb


def tool_compare_periods(s, pa: Period, pb: Period, e: Entities, ctx) -> dict:
    out = []
    for p in (pa, pb):
        tot = AN.totals(s, _filters(p, e, ctx["confirmed_only"]))
        out.append({"start": p.start.isoformat(), "end": p.end.isoformat(), "label_en": p.label_en, "label_zh": p.label_zh,
                    "expense_minor": tot["expense_minor"], "income_minor": tot["income_minor"],
                    "net_savings_minor": tot["net_savings_minor"], "count": tot["expense_txn_count"]})
    movers = []
    if not (e.category_ids or e.merchant_ids or e.tag_ids):
        rows = AN.category_breakdown(s, _filters(pa, None, ctx["confirmed_only"]), compare=_filters(pb, None, ctx["confirmed_only"]))
        movers = [r for r in sorted(rows, key=lambda r: -abs(r.get("change_minor") or 0)) if r.get("change_minor")][:3]
    today = ctx["today"]
    partial = pa.start <= today < pa.end
    return {"tool": "compare_periods", "periods": out, "movers": movers, "filters": _filter_desc(pa, e, ctx["lang"]),
            "partial_days": (today - pa.start).days + 1 if partial else None,
            "transactions": _source_txns(s, _filters(pa, e, ctx["confirmed_only"]))}


def _split_compare(s: Session, q: str, lang: str) -> list[tuple[str, Entities]] | None:
    m = re.split(r"\bversus\b|\bvs\.?\b|\bcompared (?:to|with)\b|对比|相比|与|和", q, maxsplit=1, flags=re.I)
    if len(m) != 2:
        return None
    left, right = find_entities(s, m[0], lang), find_entities(s, m[1], lang)
    if (left.category_ids or left.merchant_ids or left.tag_ids) and (right.category_ids or right.merchant_ids or right.tag_ids):
        return [(_subject(left, lang), left), (_subject(right, lang), right)]
    return None


def ask(s: Session, question: str, conversation_id: int | None = None, today: date | None = None,
        use_ai: bool = True, confirmed_only: bool = False) -> dict:
    today = today or date.today()
    q = (question or "").strip()[:1000]
    lang = lang_of(q)
    if not q:
        raise ValueError("empty question")
    conv = s.get(ChatConversation, conversation_id) if conversation_id else None
    if conv is None:
        conv = ChatConversation(title=q[:80])
    prev_ctx = None
    last = s.scalar(select(ChatMessage).where(ChatMessage.conversation_id == conv.id, ChatMessage.role == "assistant")
                    .order_by(ChatMessage.id.desc()))
    if last and last.data:
        prev_ctx = last.data.get("context")
    ctx = {"lang": lang, "today": today, "confirmed_only": confirmed_only,
           "limit": int(m.group(1)) if (m := re.search(r"top (\d+)|前(\d+)", q.lower())) and m.group(1) else 10}
    period = parse_period(q, today)
    ents = find_entities(s, q, lang)
    intent = detect_intent(q)
    planner_used = False
    # follow-up: "what about last month?" / "那上个月呢？" / "and on food?"
    is_followup = bool(re.search(r"^(?:and|what about|how about|那|那么|还有)|呢[？?]?$", q.lower()))
    if prev_ctx and (intent is None or is_followup):
        intent = intent if intent and not is_followup else prev_ctx.get("intent")
        if period is None and prev_ctx.get("start"):
            period = Period(date.fromisoformat(prev_ctx["start"]), date.fromisoformat(prev_ctx["end"]),
                            prev_ctx.get("label_en", ""), prev_ctx.get("label_zh", ""))
        if not (ents.category_ids or ents.merchant_ids or ents.tag_ids) and not re.search(r"\b(on|at)\b|在", q):
            ents.category_ids = prev_ctx.get("category_ids", [])
            ents.merchant_ids = prev_ctx.get("merchant_ids", [])
            ents.category_names = prev_ctx.get("category_names", [])
            ents.merchant_names = prev_ctx.get("merchant_names", [])
    refers_back = (bool(re.search(r"\b(?:it|that|this|these|those|them)\b|它|这些|那些|这个|那个|为什么变化", q.lower()))
        or q.lower().rstrip("?？ ") in ("show the largest transactions", "显示最大的几笔交易"))
    if prev_ctx and prev_ctx.get("start") and intent and not is_followup and period is None and refers_back and not (
            ents.category_ids or ents.merchant_ids or ents.tag_ids):
        period = Period(date.fromisoformat(prev_ctx["start"]), date.fromisoformat(prev_ctx["end"]),
                        prev_ctx.get("label_en", ""), prev_ctx.get("label_zh", ""))
        ents.category_ids = prev_ctx.get("category_ids", []) or []
        ents.merchant_ids = prev_ctx.get("merchant_ids", []) or []
        ents.category_names = prev_ctx.get("category_names", []) or []
        ents.merchant_names = prev_ctx.get("merchant_names", []) or []
    if intent is None and use_ai:
        plan = _ai_plan(s, q, today)
        if plan:
            planner_used = True
            intent = TOOL_TO_INTENT.get(plan["tool"])
            try:
                if plan.get("start") and plan.get("end") and period is None:
                    a, b = date.fromisoformat(plan["start"]), date.fromisoformat(plan["end"])
                    if a <= b and (b - a).days <= 3700:
                        period = Period(a, b, f"{a.isoformat()} to {b.isoformat()}", f"{a.isoformat()}至{b.isoformat()}")
            except ValueError:
                pass
            for field_, finder in (("category", "category"), ("merchant", "merchant")):
                val = plan.get(field_)
                if val and isinstance(val, str):
                    extra = find_entities(s, val, lang)
                    ents.category_ids += [i for i in extra.category_ids if i not in ents.category_ids]
                    ents.merchant_ids += [i for i in extra.merchant_ids if i not in ents.merchant_ids]
                    ents.category_names += extra.category_names
                    ents.merchant_names += extra.merchant_names
    if intent is None and (ents.category_ids or ents.merchant_ids or ents.tag_ids):
        intent = "spending"
    if intent is None:
        txt = ("抱歉，我暂时无法理解这个问题。我可以回答关于支出、收入、储蓄、类别、商家、预算、定期支出、净资产等问题。例如："
               if lang == "zh" else
               "I couldn't map that question to a supported financial query. I can answer questions about spending, income, "
               "savings, categories, merchants, budgets, recurring payments, net worth and more. For example:")
        resp = {"answer": txt, "suggestions": SUGGESTIONS[lang][:4], "visual": None, "data": None, "verified": True,
                "context": prev_ctx, "intent": None}
        return _store(s, conv, resp, q)
    if period is None:
        if intent == "breakdown" and re.search(r"this year|今年", q.lower()):
            period = parse_period("this year", today)
        else:
            period = default_period(today)
    compare_groups = _split_compare(s, q, lang) if COMPARE_RE.search(q) and intent in ("spending", None, "count") else None
    period_pair = _split_periods(q, today) if not compare_groups and COMPARE_RE.search(q) and intent in (
        "spending", "transactions", "count", "income", "savings") else None
    if compare_groups:
        result = tool_compare_groups(s, period, compare_groups, ctx)
        intent_used = "compare_groups"
    elif period_pair:
        period = period_pair[0]
        result = tool_compare_periods(s, period_pair[0], period_pair[1], ents, ctx)
        result["metric"] = {"income": "income", "savings": "savings"}.get(intent, "spending")
        intent_used = "compare_periods"
    else:
        result = _run(s, intent, q, period, ents, ctx)
        intent_used = intent
    text, visual = compose(intent_used, result, period, ents, lang)
    coverage = period_coverage_note(s, period.start, min(period.end, today)) if intent_used in (
        "spending", "income", "savings", "breakdown", "merchants", "compare_groups", "compare_periods", "count") else None
    if coverage and coverage.get("status") == "incomplete":
        text += (" （提示：该期间的对账单覆盖不完整，数字可能偏低。）" if lang == "zh" else
                 " (Note: statement coverage for this period is incomplete, so figures may be understated.)")
    elif coverage and coverage.get("status") == "unknown" and intent_used in ("spending", "income", "savings"):
        text += " （该期间尚未导入任何对账单。）" if lang == "zh" else " (No statements have been imported for this period yet.)"
    ai_meta = None
    final = text
    if use_ai and text:
        final, ai_meta = _phrase(text, q, lang)
    context = {"intent": intent if intent_used not in ("compare_groups", "compare_periods") else
               ("spending" if intent_used == "compare_groups" else intent), "start": period.start.isoformat(),
               "end": period.end.isoformat(), "label_en": period.label_en, "label_zh": period.label_zh,
               "category_ids": ents.category_ids, "merchant_ids": ents.merchant_ids, "tag_ids": ents.tag_ids,
               "category_names": ents.category_names, "merchant_names": ents.merchant_names}
    resp = {"answer": final, "deterministic_answer": text, "visual": visual, "intent": intent_used, "tool": result.get("tool"),
            "filters": result.get("filters") or _filter_desc(period, ents, lang), "verified": True, "ai": ai_meta,
            "planner_used": planner_used, "coverage": coverage, "context": context,
            "source_transaction_ids": [x["id"] for x in (result.get("transactions") or [])][:50],
            "suggestions": _followups(intent_used, lang)}
    return _store(s, conv, resp, q)


def _phrase(text: str, q: str, lang: str) -> tuple[str, dict | None]:
    """Optional AI rewording. Every number must already exist in the verified text, otherwise rejected."""
    from app.ai import manager
    from app.ai.base import AIError, AIUnavailable
    from app.ai.safety import UNTRUSTED_PREAMBLE, neutralise, unsupported_numbers, wrap_data
    from app.db import session_scope
    from app.services.settings import get_section
    with session_scope() as s2:
        if not get_section(s2, "ai").get("assistant_phrasing", True):
            return text, None
    provider, _reason = manager.provider_for("assistant")
    if provider is None:
        return text, None
    system = ("You are a friendly, precise personal-finance assistant. Rewrite the VERIFIED ANSWER below as a natural reply "
              f"to the user's question in {'Simplified Chinese' if lang == 'zh' else 'English'}. Use ONLY the facts given; "
              "copy every amount exactly as written (keep the SGD prefix). Do not add numbers, estimates, advice to buy or "
              "sell investments, or reasons for purchases. Keep any caveats. At most 90 words. Markdown bold allowed. "
              + UNTRUSTED_PREAMBLE)
    qq, _ = neutralise(q)
    if not provider.meta.is_local:
        from app.ai.safety import redact
        qq = redact(qq, transfer_like=True)
        text_for_provider = redact(text, transfer_like=True)
    else:
        text_for_provider = text
    try:
        out, meta = manager.call_text("assistant", system, f"Question: {qq}\n\nVERIFIED ANSWER:\n{wrap_data(text_for_provider)}", timeout=60)
    except (AIUnavailable, AIError) as exc:
        return text, {"used": False, "error": str(exc)[:120]}
    out = (out or "").strip()
    bad = unsupported_numbers(out, text, allow_small=12)
    if not out or bad or len(out) > 1500:
        return text, {"used": False, "rejected": True, "reason": "unverified numbers" if bad else "empty/too long",
                      "provider": meta.get("provider")}
    return out, {"used": True, "provider": meta.get("provider"), "model": meta.get("model"), "local": meta.get("local"),
                 "latency_ms": meta.get("latency_ms")}


def _followups(intent: str, lang: str) -> list[str]:
    zh = lang == "zh"
    m = {"spending": (["Why did it change?", "Show the largest transactions", "Break it down by category"],
                      ["为什么变化了？", "显示最大的几笔交易", "按类别细分"]),
         "breakdown": (["Which categories are increasing?", "Which merchants received the most?"],
                       ["哪些类别在增加？", "我在哪些商家消费最多？"]),
         "compare_periods": (["Why did it change?", "Break it down by category", "Show the largest transactions"],
                             ["为什么变化了？", "按类别细分", "显示最大的几笔交易"]),
         "explain_change": (["Show the largest transactions this month", "What about last month?"],
                            ["显示本月最大的交易", "那上个月呢？"])}
    pair = m.get(intent)
    return (pair[1] if zh else pair[0]) if pair else SUGGESTIONS["zh" if zh else "en"][:3]


def _store(s: Session, conv: ChatConversation, resp: dict, question: str) -> dict:
    # Keep the SQLite writer free while subscription calls record usage in another session.
    if conv.id is None:
        s.add(conv)
        s.flush()
    s.add(ChatMessage(conversation_id=conv.id, role="user", content=question))
    data = {k: v for k, v in resp.items() if k != "answer"}
    msg = ChatMessage(conversation_id=conv.id, role="assistant", content=resp["answer"], data=_jsonable(data))
    s.add(msg)
    conv.updated_at = utcnow()
    s.flush()
    return {"conversation_id": conv.id, "message_id": msg.id, **resp}


def _jsonable(o):
    if isinstance(o, dict):
        return {k: _jsonable(v) for k, v in o.items()}
    if isinstance(o, (list, tuple)):
        return [_jsonable(v) for v in o]
    if isinstance(o, (date,)):
        return o.isoformat()
    if isinstance(o, Decimal):
        return str(o)
    return o


def conversations(s: Session) -> list[dict]:
    rows = s.scalars(select(ChatConversation).order_by(ChatConversation.updated_at.desc()).limit(100)).all()
    return [{"id": c.id, "title": c.title, "updated_at": c.updated_at.isoformat()} for c in rows]


def messages(s: Session, conversation_id: int) -> list[dict]:
    rows = s.scalars(select(ChatMessage).where(ChatMessage.conversation_id == conversation_id).order_by(ChatMessage.id)).all()
    return [{"id": m.id, "role": m.role, "content": m.content, "data": m.data, "created_at": m.created_at.isoformat()} for m in rows]


def delete_conversation(s: Session, conversation_id: int | None = None) -> int:
    q = select(ChatConversation)
    if conversation_id:
        q = q.where(ChatConversation.id == conversation_id)
    n = 0
    for c in s.scalars(q).all():
        s.query(ChatMessage).filter(ChatMessage.conversation_id == c.id).delete()
        s.delete(c)
        n += 1
    return n


__all__ = ["ask", "conversations", "messages", "delete_conversation", "SUGGESTIONS", "AnalyticLine", "Transaction",
           "TransactionTag", "pct", "change_pct"]
