import os
import sys
from datetime import date
from decimal import Decimal
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))


@pytest.fixture()
def env(tmp_path, monkeypatch):
    monkeypatch.setenv("FM_DATA_DIR", str(tmp_path / "data"))
    from app import db
    from app.ai import manager
    from app.models import AIProviderState
    from app.security import crypto
    crypto._key_cache.clear()
    e = db.init("personal")
    # tests never call real AI providers unless a test registers a scripted one
    with db.session_scope() as s:
        for st in s.query(AIProviderState).all():
            st.enabled = False
    yield e
    for t in list(manager._test_override):
        manager.register_test_provider(t, None)
    db.shutdown()


@pytest.fixture()
def s(env):
    session = env.SessionLocal()
    yield session
    session.rollback()
    session.close()


class H:
    """Test helpers building data through the real services."""

    @staticmethod
    def account(s, name, atype="savings", inst="dbs", last4=None, currency="SGD"):
        from app.models import Account, Institution
        inst_row = s.query(Institution).filter_by(code=inst).one_or_none() if inst else None
        a = Account(name=name, account_type=atype, currency=currency, number_last4=last4,
                    institution_id=inst_row.id if inst_row else None)
        s.add(a)
        s.flush()
        return a

    @staticmethod
    def section(records, *, inst="dbs", stype="bank", last4="1234", start=date(2025, 3, 1), end=date(2025, 3, 31),
                opening=None, closing=None, currency="SGD"):
        from app.importing.model import ParsedRecord, ParsedSection
        sec = ParsedSection(institution_code=inst, statement_type=stype, account_last4=last4, currency=currency,
                            period_start=start, period_end=end,
                            opening_balance=Decimal(str(opening)) if opening is not None else None,
                            closing_balance=Decimal(str(closing)) if closing is not None else None)
        for i, r in enumerate(records, start=1):
            d, desc, amt = r[0], r[1], r[2]
            extra = r[3] if len(r) > 3 else {}
            sec.records.append(ParsedRecord(row_index=i, raw_text=f"{d} {desc} {amt}", description=desc, txn_date=d,
                                            amount=Decimal(str(amt)), currency=currency, **extra))
        return sec

    @staticmethod
    def import_section(s, sec, file_name="test.pdf", sha=None, options=None):
        import hashlib
        from app.models import Statement
        from app.services import importer
        sha = sha or hashlib.sha256((file_name + str(len(sec.records)) + str(sec.period_start)).encode()).hexdigest()
        st = Statement(file_name=file_name, file_sha256=sha, file_size=1, file_kind="pdf", status="processing")
        s.add(st)
        s.flush()
        res = importer.finalise_section(s, st, sec, options or {}, "text", "test")
        s.commit()
        return st, res

    @staticmethod
    def totals(s, start, end, **kw):
        from app.services.analytics import Filters, totals
        return totals(s, Filters(start=start, end=end, **kw))


from app.ai.base import Provider  # noqa: E402


class MockProvider(Provider):
    """Scripted provider base for tests (never calls a real model)."""

    def status(self) -> dict:
        return {"available": True}

    def generate_text(self, system, user, timeout=None):
        return ""

    def generate_json(self, system, user, schema, timeout=None):
        return {}


@pytest.fixture()
def h():
    return H
