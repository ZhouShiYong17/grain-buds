"""Populate the isolated DEMO environment with 13 months of synthetic Singapore data.

Refuses to run against any environment other than 'demo' — the personal database is never touched."""
from __future__ import annotations

import hashlib
import logging
import time
from datetime import date, timedelta
from decimal import Decimal

from sqlalchemy import select

from app import db
from app.demo.world import ACC, ACCOUNTS, World
from app.models import (
    Account, AccountBalanceSnapshot, Budget, Category, ClassificationRule, Goal, GoalAccount, Holding,
    Institution, SecurityPrice, Statement, Tag, Transaction, TransactionTag,
)
from app.money import to_minor

log = logging.getLogger("fm.demo")


class DemoError(RuntimeError):
    pass


def generate(today: date | None = None, progress=None) -> dict:
    # Each stage opens a new session. Keep them on the same database.
    with db.write_lock:
        return _generate(today, progress)


def _generate(today, progress):
    env = db.get_env()
    if env.name != "demo":
        raise DemoError("demo data can only be generated in the demo environment")
    today = today or date.today()
    t0 = time.monotonic()
    world = World(end=today - timedelta(days=1))
    say = progress or (lambda msg: None)
    with db.write_lock, db.session_scope() as s:
        if s.scalar(select(Transaction.id).limit(1)):
            raise DemoError("demo environment already contains data — reset it first")
        say("Creating accounts")
        inst = {i.code: i for i in s.scalars(select(Institution)).all()}
        accounts = {}
        for a in ACCOUNTS:
            row = Account(name=a.name, account_type=a.atype, currency="SGD", number_last4=a.last4,
                          institution_id=inst[a.inst].id if a.inst in inst else None,
                          credit_limit_minor=to_minor(Decimal("12000"), "SGD") if a.atype == "credit_card" else None)
            s.add(row)
            accounts[a.key] = row
        s.flush()
        s.commit()
    from app.services import importer
    sections = world.sections()
    skipped = {("ocbc_card", 3)}          # missing coverage: one OCBC card statement never uploaded
    dup_csv = ("dbs_sav", 4)             # the same DBS month also uploaded as CSV (duplicates absorbed)
    counter: dict[str, int] = {}
    imported = 0
    for key, sec in sorted(sections, key=lambda x: (x[1].period_end, x[0])):
        n = counter.get(key, 0)
        counter[key] = n + 1
        if (key, n) in skipped:
            continue
        variants = [("pdf", sec)] + ([("csv", sec)] if (key, n) == dup_csv else [])
        for kind, sec_v in variants:
            with db.write_lock, db.session_scope() as s:
                acc = ACC[key]
                fname = f"{acc.name.replace(' ', '_')}_{sec_v.period_start:%Y-%m-%d}_{sec_v.period_end:%Y-%m-%d}.{kind}"
                st = Statement(file_name=fname, file_sha256=hashlib.sha256(fname.encode()).hexdigest(), file_size=0,
                               file_kind=kind, status="processing", parser_name="demo-generator", parser_version="1.0")
                s.add(st)
                s.flush()
                importer.finalise_section(s, st, sec_v, {"account_id": accounts[key].id}, "synthetic", "demo-1.0")
            imported += 1
        if imported % 10 == 0:
            say(f"Imported {imported} statements")
    say("Applying corrections, links and planning data")
    with db.write_lock, db.session_scope() as s:
        _post_process(s, world, accounts, today)
    with db.write_lock, db.session_scope() as s:
        from app.services import insights, ledger, planning
        from app.services.review import suggested_links_as_review
        planning.detect_recurring(s, today)
        suggested_links_as_review(s)
        ledger.rebuild_all(s)
        for i in (2, 1, 0):
            m = date(today.year, today.month, 1)
            for _ in range(i):
                m = date(m.year - (m.month == 1), (m.month - 2) % 12 + 1, 1)
            insights.generate(s, m.strftime("%Y-%m"), today)
        from app.services.settings import set_section
        set_section(s, "onboarding", {"completed": True, "demo": True})
    return {"statements": imported, "seconds": round(time.monotonic() - t0, 1), "period": [world.start.isoformat(), world.end.isoformat()],
            "notes": world.notes}


def _post_process(s, world: World, accounts: dict, today: date) -> None:
    from app.services import relationships, transactions as T, wealth
    cats = {c.key: c for c in s.scalars(select(Category)).all()}
    live = Transaction.deleted_at.is_(None)
    # reimbursements of shared dinners
    for meal in s.scalars(select(Transaction).where(live, Transaction.description_raw.like("JUMBO SEAFOOD%"))).all():
        T.correct(s, meal.id, {"category_id": cats["food.restaurants"].id}, "single")
        friends = s.scalars(select(Transaction).where(live, Transaction.description_raw.like("PAYNOW FROM%"),
                                                      Transaction.txn_date >= meal.txn_date,
                                                      Transaction.txn_date <= meal.txn_date + timedelta(days=3))).all()
        for f in friends:
            T.correct(s, f.id, {"purpose": "reimbursement"}, "single")
            relationships.link_refund(s, meal.id, f.id, kind="reimbursement")
    # family support PayNow: user explained most of them; the latest stays in the Review Center
    fam = s.scalars(select(Transaction).where(live, Transaction.description_raw.like("PAYNOW TRANSFER TO MDM%"))
                    .order_by(Transaction.txn_date)).all()
    for t in fam[:-1]:
        T.correct(s, t.id, {"purpose": "family_support", "category_id": cats["family_gifts.family_support"].id}, "single")
    # merchants the user already taught the app (applied to all past and future transactions)
    for pattern, key in (("PASTAMANIA%", "food.restaurants"), ("SUSHI TEI%", "food.restaurants"),
                         ("NETS QR OLD AIRPORT%", "food.hawker")):
        first = s.scalar(select(Transaction).where(live, Transaction.description_raw.like(pattern)))
        if first is not None:
            T.correct(s, first.id, {"category_id": cats[key].id, "txn_type": "expense"}, "historical")
    # cash wallet spending (recorded manually)
    wallet = s.scalar(select(Account).where(Account.account_type == "cash_wallet"))
    if wallet is not None:
        rng = world.rng
        cur = world.start
        while cur <= world.end:
            for k in range(rng.randint(3, 6)):
                d = cur + timedelta(days=rng.randint(0, 27))
                if d > world.end:
                    continue
                T.create_manual(s, {"account_id": wallet.id, "txn_date": d.isoformat(),
                                    "amount": str(-Decimal(str(round(rng.uniform(3.5, 9.0), 2)))),
                                    "description": rng.choice(["Hawker lunch (cash)", "Kopi & kaya toast (cash)", "Wet market (cash)"]),
                                    "category_id": cats["food.hawker"].id if k % 3 else cats["groceries.fresh_food"].id})
            cur = date(cur.year + (cur.month == 12), cur.month % 12 + 1, 1)
    # trip tag
    tag = Tag(name="Japan trip", color="#E4572E")
    s.add(tag)
    s.flush()
    trip_descs = {t.desc for _k, t in world.all_txns() if "Japan trip" in t.tags}
    for t in s.scalars(select(Transaction).where(live, Transaction.description_raw.in_(trip_descs))).all():
        if any(t.txn_date == wt.d for _k, wt in world.all_txns() if wt.desc == t.description_raw and "Japan trip" in wt.tags):
            s.add(TransactionTag(transaction_id=t.id, tag_id=tag.id))
    # a user rule example
    s.add(ClassificationRule(name="Pet Lovers Centre → Pet supplies", priority=50,
                             conditions=[{"field": "description", "op": "contains", "value": "PET LOVERS"}],
                             actions={"category_id": cats["pets.pet_supplies"].id, "txn_type": "expense"}))
    # investments
    broker = Account(name="Endowus (demo)", account_type="investment", currency="SGD")
    s.add(broker)
    s.flush()
    for hd in world.holdings:
        h = Holding(account_id=broker.id, name=hd["name"], symbol=hd["symbol"], asset_class=hd["asset_class"], currency=hd["currency"])
        s.add(h)
        s.flush()
        for tx in hd["txns"]:
            wealth.record_investment_txn(s, h.id, tx)
        s.add(SecurityPrice(holding_id=h.id, price_date=date.fromisoformat(hd["price_date"]), price=hd["price"],
                            currency="SGD", source="manual"))
    # CPF balances (manual snapshots)
    for name, atype, bal in (("CPF Ordinary Account", "cpf_oa", "48210.55"), ("CPF Special Account", "cpf_sa", "31480.10"),
                             ("CPF MediSave Account", "cpf_ma", "27904.32")):
        a = Account(name=name, account_type=atype, currency="SGD", institution_id=s.scalar(select(Institution.id).where(Institution.code == "cpf")))
        s.add(a)
        s.flush()
        s.add(AccountBalanceSnapshot(account_id=a.id, as_of_date=world.end - timedelta(days=20), balance_minor=to_minor(Decimal(bal), "SGD"),
                                     currency="SGD", source="manual"))
    # FX reference rates (manual)
    for d_off in (0, 90, 180, 270, 360):
        d = world.end - timedelta(days=d_off)
        wealth.add_rate(s, "USD", "SGD", d, "1.3480", "manual")
        wealth.add_rate(s, "JPY", "SGD", d, "0.00905", "manual")
    # budgets & goals
    for key, amt in (("food", 950), ("groceries", 450), ("shopping", 350), ("transport", 220), ("pets", 160)):
        s.add(Budget(name=cats[key].name, scope="category", category_id=cats[key].id, period_type="monthly",
                     amount_minor=to_minor(Decimal(amt), "SGD"), rollover=key == "shopping"))
    s.add(Budget(name="Total monthly spending", scope="total", period_type="monthly", amount_minor=to_minor(Decimal(3600), "SGD")))
    g1 = Goal(name="Emergency fund (6 months)", goal_type="emergency_fund", target_amount_minor=to_minor(Decimal(42000), "SGD"),
              monthly_contribution_minor=to_minor(Decimal(1500), "SGD"), target_date=date(today.year + 1, 6, 30), color="#3A7CA5")
    g2 = Goal(name="Japan trip 2027", goal_type="travel", target_amount_minor=to_minor(Decimal(6000), "SGD"),
              manual_amount_minor=to_minor(Decimal(1800), "SGD"), monthly_contribution_minor=to_minor(Decimal(400), "SGD"),
              target_date=date(today.year + 1, 3, 31), color="#E4572E")
    s.add_all([g1, g2])
    s.flush()
    s.add(GoalAccount(goal_id=g1.id, account_id=accounts["ocbc_sav"].id, allocation_pct=100))


def reset_demo() -> None:
    """Delete and recreate the demo environment (never touches personal data)."""
    import shutil
    from app.paths import env_dir
    current = db.get_env().name if db._env is not None else None  # noqa: SLF001
    if current == "demo":
        db.shutdown()
    d = env_dir("demo")
    for p in list(d.glob("finance.db*")):
        p.unlink()
    for sub in ("statements", "exports", "tmp"):
        shutil.rmtree(d / sub, ignore_errors=True)
    if current == "demo":
        db.init("demo")
