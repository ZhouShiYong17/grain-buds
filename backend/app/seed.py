"""Default reference data: categories, institutions, settings. Idempotent (safe on every start).
Never inserts personal financial values."""
from __future__ import annotations

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import AIProviderState, AppSetting, Category, Institution

# (key, name, name_zh, color, icon, essential, fixed, [(subkey, name, name_zh, essential, fixed)])
EXPENSE_TREE = [
    ("food", "Food & Dining", "餐饮", "#E07A3F", "utensils", None, False, [
        ("restaurants", "Restaurants", "餐厅", False, False), ("hawker", "Hawker centres", "小贩中心", True, False),
        ("food_court", "Food courts", "美食广场", True, False), ("food_delivery", "Food delivery", "外卖", False, False),
        ("cafes", "Cafes", "咖啡馆", False, False), ("coffee", "Coffee", "咖啡", False, False),
        ("snacks", "Snacks", "零食", False, False), ("drinks", "Drinks", "饮品", False, False)]),
    ("groceries", "Groceries", "日常杂货", "#4F9D69", "shopping-basket", True, False, [
        ("supermarkets", "Supermarkets", "超市", True, False), ("fresh_food", "Fresh food", "生鲜", True, False),
        ("household_groceries", "Household groceries", "家用杂货", True, False)]),
    ("transport", "Transport", "交通", "#3A7CA5", "train-front", True, False, [
        ("mrt", "MRT", "地铁", True, False), ("bus", "Bus", "巴士", True, False), ("taxi", "Taxi", "出租车", False, False),
        ("ride_hailing", "Ride-hailing", "网约车", False, False), ("petrol", "Petrol", "汽油", True, False),
        ("parking", "Parking", "停车", True, False), ("tolls", "Tolls", "路费", True, False),
        ("vehicle_maintenance", "Vehicle maintenance", "车辆保养", True, False)]),
    ("shopping", "Shopping", "购物", "#9B5DE5", "shopping-bag", False, False, [
        ("clothing", "Clothing", "服装", False, False), ("electronics", "Electronics", "电子产品", False, False),
        ("online_shopping", "Online shopping", "网购", False, False), ("personal_care", "Personal care", "个人护理", True, False),
        ("luxury", "Luxury purchases", "奢侈品", False, False), ("household_products", "Household products", "家居用品", True, False)]),
    ("housing", "Housing", "住房", "#8D6E63", "house", True, True, [
        ("rental", "Rental", "房租", True, True), ("mortgage_interest", "Mortgage interest", "房贷利息", True, True),
        ("home_maintenance", "Maintenance", "维修保养", True, False), ("furniture", "Furniture", "家具", False, False),
        ("home_improvement", "Home improvement", "装修", False, False)]),
    ("utilities", "Utilities & Bills", "水电账单", "#00897B", "plug-zap", True, True, [
        ("electricity", "Electricity", "电费", True, True), ("water", "Water", "水费", True, True),
        ("mobile", "Mobile", "手机费", True, True), ("internet", "Internet", "网费", True, True),
        ("other_utilities", "Other utilities", "其他公共事业", True, True)]),
    ("travel", "Travel", "旅行", "#1E88E5", "plane", False, False, [
        ("flights", "Flights", "机票", False, False), ("hotels", "Hotels", "酒店", False, False),
        ("overseas_transport", "Overseas transport", "境外交通", False, False), ("attractions", "Attractions", "景点", False, False),
        ("travel_expenses", "Travel expenses", "旅行杂费", False, False)]),
    ("entertainment", "Entertainment", "娱乐", "#D81B60", "clapperboard", False, False, [
        ("movies", "Movies", "电影", False, False), ("gaming", "Gaming", "游戏", False, False),
        ("events", "Events", "活动", False, False), ("hobbies", "Hobbies", "爱好", False, False),
        ("books", "Books", "书籍", False, False)]),
    ("healthcare", "Healthcare", "医疗健康", "#E53935", "heart-pulse", True, False, [
        ("medical", "Medical", "看病", True, False), ("dental", "Dental", "牙科", True, False),
        ("pharmacy", "Pharmacy", "药房", True, False), ("health_screening", "Health screening", "体检", True, False),
        ("fitness", "Fitness", "健身", False, True)]),
    ("pets", "Pets", "宠物", "#F4A261", "paw-print", True, False, [
        ("pet_food", "Pet food", "宠物食品", True, False), ("vet", "Veterinary care", "兽医", True, False),
        ("pet_supplies", "Pet supplies", "宠物用品", True, False), ("grooming", "Grooming", "美容", False, False)]),
    ("subscriptions", "Subscriptions", "订阅", "#5C6BC0", "repeat", False, True, [
        ("streaming", "Streaming", "流媒体", False, True), ("software", "Software", "软件", False, True),
        ("ai_subscriptions", "AI subscriptions", "AI 订阅", False, True), ("memberships", "Memberships", "会员", False, True),
        ("cloud_services", "Cloud services", "云服务", False, True)]),
    ("family_gifts", "Family & Gifts", "家庭与礼物", "#C2185B", "gift", None, False, [
        ("family_support", "Family support", "家庭支持", True, True), ("gifts", "Gifts", "礼物", False, False),
        ("donations", "Donations", "捐款", False, False), ("celebrations", "Celebrations", "庆祝", False, False)]),
    ("insurance", "Insurance", "保险", "#546E7A", "shield-check", True, True, [
        ("health_insurance", "Health insurance", "医疗保险", True, True), ("life_insurance", "Life insurance", "人寿保险", True, True),
        ("general_insurance", "General insurance", "一般保险", True, True)]),
    ("education", "Education", "教育", "#7CB342", "graduation-cap", False, False, [
        ("courses", "Courses", "课程", False, False), ("certifications", "Certifications", "认证", False, False),
        ("learning_materials", "Learning materials", "学习资料", False, False)]),
    ("taxes_fees", "Taxes & Fees", "税费", "#6D4C41", "landmark", True, False, [
        ("income_tax", "Income tax", "所得税", True, False), ("government_charges", "Government charges", "政府收费", True, False),
        ("banking_fees", "Banking fees", "银行手续费", False, False), ("fx_fees", "Foreign transaction fees", "外汇手续费", False, False),
        ("interest_charges", "Interest charges", "利息支出", False, False)]),
    ("other", "Other", "其他", "#9E9E9E", "circle-ellipsis", None, False, [
        ("misc", "Miscellaneous", "杂项", None, False), ("uncategorised", "Uncategorised", "未分类", None, False),
        ("cash_spending", "Cash spending", "现金消费", None, False)]),
]

INCOME_TREE = ("income", "Income", "收入", "#2E7D32", "wallet", [
    ("salary", "Salary", "工资", "income_salary"), ("bonus", "Bonus", "奖金", "income_bonus"),
    ("interest", "Interest", "利息", "income_interest"), ("dividends", "Dividends", "股息", "income_dividend"),
    ("freelance", "Freelance", "自由职业", "income_other"), ("other_income", "Other income", "其他收入", "income_other"),
    ("refunds_rebates", "Rebates & cashback", "返现", "income_other")])

TRANSFER_TREE = ("transfers", "Transfers", "转账", "#78909C", "arrow-left-right", [
    ("internal_transfer", "Internal transfer", "内部转账", "transfer_internal"),
    ("card_repayment", "Credit card repayment", "信用卡还款", "cc_payment"),
    ("personal_transfer", "Personal transfer", "个人转账", "transfer_external"),
    ("cash_withdrawal", "Cash withdrawal", "取现", "cash_withdrawal"),
    ("cash_deposit", "Cash deposit", "存现", "cash_deposit"),
    ("fx_exchange", "Currency exchange", "货币兑换", "fx_exchange"),
    ("loan_principal", "Loan principal", "贷款本金", "loan_repayment"),
    ("loan_proceeds", "Loan proceeds", "贷款收入", "loan_proceeds"),
    ("reimbursement_received", "Reimbursement received", "报销/还款收入", "reimbursement")])

INVESTMENT_TREE = ("investments", "Investments", "投资", "#00695C", "trending-up", [
    ("investment_buy", "Investment purchase", "投资买入", "investment_buy"),
    ("investment_sell", "Investment sale", "投资卖出", "investment_sell")])

INSTITUTIONS = [
    ("dbs", "DBS Bank", "#E31837"), ("posb", "POSB", "#0A3D91"), ("ocbc", "OCBC Bank", "#D71920"),
    ("uob", "UOB", "#005EB8"), ("citi", "Citibank", "#056DAE"), ("hsbc", "HSBC", "#DB0011"),
    ("scb", "Standard Chartered", "#0072AA"), ("maybank", "Maybank", "#FFC600"), ("trust", "Trust Bank", "#1A1A1A"),
    ("gxs", "GXS Bank", "#5A2D82"), ("maribank", "MariBank", "#EE4D2D"), ("cpf", "CPF Board", "#00447C"),
    ("grabpay", "GrabPay", "#00B14F"), ("youtrip", "YouTrip", "#6B2BD9"), ("wise", "Wise", "#9FE870"),
    ("revolut", "Revolut", "#0666EB"), ("cash", "Cash", "#4CAF50"), ("other", "Other institution", "#757575"),
]

DEFAULT_SETTINGS: dict = {
    "general": {"language": "en", "theme": "system", "timezone": "Asia/Singapore", "date_format": "DD MMM YYYY",
                "base_currency": "SGD", "week_start": "monday", "number_format": "1,234.56",
                "financial_month_start_day": 1},
    "financial": {"date_basis": "transaction", "refund_treatment": "refund_date", "cash_treatment": "wallet",
                  "reimbursement_adjusted": True, "count_unclassified_outflows": True,
                  "data_mode": "all",  # all | confirmed
                  "exclude_account_ids": []},
    "classification": {"auto_accept_threshold": 0.85, "review_threshold": 0.6, "ai_enabled_for_unknown": True,
                       "history_min_occurrences": 2},
    "privacy": {"mask_account_numbers": True, "privacy_mode": False, "lock_enabled": False,
                "lock_password_hash": None, "inactivity_minutes": 15, "verbose_logging": False,
                "telemetry": False},
    "data": {"statement_retention": "keep_encrypted",  # keep_encrypted | discard_after_import
             "backup_frequency_hours": 24, "backup_retention_count": 14, "backup_location": None},
    "ai": {"tasks": {"classification": "none", "document": "none", "analysis": "none",
                     "assistant": "none", "reports": "none"},
           "fallback": "deterministic", "cache_enabled": True, "external_redaction": True},
    "dashboard": {"hidden_widgets": [], "order": []},
    "onboarding": {"completed": False},
}


def _get_or_create_category(s: Session, key: str, **kw) -> Category:
    c = s.scalar(select(Category).where(Category.key == key))
    if c is None:
        c = Category(key=key, is_system=True, **kw)
        s.add(c)
        s.flush()
    return c


def seed_defaults(s: Session) -> None:
    # categories
    order = 0
    for key, name, zh, color, icon, ess, fixed, subs in EXPENSE_TREE:
        order += 10
        parent = _get_or_create_category(s, key, name=name, name_zh=zh, kind="expense", color=color, icon=icon,
                                         sort_order=order, essential=ess, fixed=fixed, default_txn_type="expense")
        for i, (sk, sn, szh, sess, sfixed) in enumerate(subs):
            _get_or_create_category(s, f"{key}.{sk}", parent_id=parent.id, name=sn, name_zh=szh, kind="expense",
                                    color=color, icon=icon, sort_order=i, essential=sess, fixed=sfixed,
                                    default_txn_type="expense")
    for kind, (key, name, zh, color, icon, subs) in (("income", INCOME_TREE), ("transfer", TRANSFER_TREE),
                                                      ("investment", INVESTMENT_TREE)):
        order += 10
        parent = _get_or_create_category(s, key, name=name, name_zh=zh, kind=kind, color=color, icon=icon,
                                         sort_order=order)
        for i, (sk, sn, szh, ttype) in enumerate(subs):
            _get_or_create_category(s, f"{key}.{sk}", parent_id=parent.id, name=sn, name_zh=szh, kind=kind,
                                    color=color, icon=icon, sort_order=i, default_txn_type=ttype)
    # institutions
    for code, name, color in INSTITUTIONS:
        if s.scalar(select(Institution).where(Institution.code == code)) is None:
            s.add(Institution(code=code, name=name, color=color))
    # settings (merge new default keys without overwriting user values)
    for key, default in DEFAULT_SETTINGS.items():
        row = s.get(AppSetting, key)
        if row is None:
            s.add(AppSetting(key=key, value=default))
        elif isinstance(default, dict) and isinstance(row.value, dict):
            merged = {**default, **row.value}
            if merged != row.value:
                row.value = merged
    # Provider selection is separate from the installed binaries.
    for provider, enabled, cfg in (
        ("codex_cli", False, {"model": None, "timeout_s": 180}),
        ("claude_cli", False, {"model": None, "timeout_s": 180}),
    ):
        if s.get(AIProviderState, provider) is None:
            s.add(AIProviderState(provider=provider, enabled=enabled, config=cfg, external_consent=False))
    s.flush()
