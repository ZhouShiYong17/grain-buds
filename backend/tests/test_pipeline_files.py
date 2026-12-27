from concurrent.futures import ThreadPoolExecutor
from datetime import date
from pathlib import Path
from uuid import uuid4

import pytest

from app.api.imports import cancel_job
from app.db import session_scope
from app.jobs import pipeline
from app.jobs.worker import recover_interrupted, Worker
from app.models import ImportJob, Transaction, ReviewItem, Statement
from app.security.crypto import write_encrypted, sha256_bytes

SAMPLES = Path(__file__).resolve().parents[2] / 'samples'
PDF = 'pdf/dbs_multiplier_2026-10.pdf'
CSV = 'spreadsheets/dbs_multiplier_2026-10.csv'


def enqueue(env, path=PDF):
    data = (SAMPLES / path).read_bytes()
    name = uuid4().hex + '.bin'
    write_encrypted(env.statements_dir / name, env.file_key, data)
    with session_scope() as s:
        job = ImportJob(file_name=Path(path).name, upload_path=name, file_sha256=sha256_bytes(data),
                        status='queued', stages=pipeline.initial_stages(), options={})
        s.add(job)
        s.flush()
        return job.id


def run(jid, status='completed'):
    pipeline.process(jid)
    with session_scope() as s:
        job = s.get(ImportJob, jid)
        assert job.status == status, (job.error, job.result, job.status)
        return job.result


def test_04_05_repeated_and_overlap(env, h):
    for i, path in enumerate([PDF, PDF, PDF, CSV]):
        result = run(enqueue(env, path), 'duplicate' if i in (1, 2) else 'completed')
        with session_scope() as s:
            totals = h.totals(s, date(2026,10,1), date(2026,10,31))
            if not i:
                expected = totals
            assert totals == expected
            assert s.query(Transaction).filter_by(source_kind='import').count() == 10
    assert result['matched'] == 10 and not result['new']


def test_20_recover(env):
    jid = enqueue(env)
    assert Worker()._claim() == jid
    assert recover_interrupted() == 1
    assert Worker()._claim() == jid
    assert run(jid)['new'] == 10
    assert recover_interrupted() == 0
    assert Worker()._claim() is None


def test_21_password(env, caplog):
    path = 'protected/dbs_multiplier_2026-09_protected.pdf'
    jid = enqueue(env, path)
    run(jid, 'awaiting_password')
    with session_scope() as s:
        assert cancel_job(jid, s)['status'] == 'cancelled'
    jid = enqueue(env, path)
    run(jid, 'awaiting_password')
    pipeline.set_password(jid, 'wrongpw-test')
    assert run(jid, 'awaiting_password')['wrong_password']
    pipeline.set_password(jid, 'Synth-DBS-0909')
    assert run(jid)['new'] == 13
    with session_scope() as s:
        logged = caplog.text + str(vars(s.get(ImportJob, jid)))
        assert 'Synth-DBS-0909' not in logged and 'wrongpw-test' not in logged
        assert pipeline._take_password(jid) is None


def test_27_concurrent(env):
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(run, [enqueue(env), enqueue(env, CSV)]))
    assert sum(r['new'] for r in results) == 10
    with session_scope() as s:
        assert s.query(Transaction).filter_by(source_kind='import').count() == 10


@pytest.mark.parametrize('path,count,status', [
    ('challenging/cross_year_dbs_card_2026-01-22.pdf',39,'reconciled'),
    ('challenging/missing_txn_dbs_multiplier_2026-08.pdf',10,'mismatch'),
    ('challenging/prompt_injection_dbs_multiplier_2026-07.pdf',16,'reconciled'),
    ('scanned/posb_everyday_2026-09_scanned.pdf',9,'reconciled'),
    ('scanned/uob_one_card_2026-05-14_scanned.pdf',7,'reconciled'),
    ('pdf/ocbc_360_2026-06.pdf',2,'reconciled'),
    ('pdf/uob_one_account_2026-10.pdf',7,'reconciled'),
    ('pdf/ocbc_365_card_2026-11-05.pdf',16,'reconciled'),
    ('spreadsheets/dbs_multiplier_2026-11.xlsx',12,'partially_reconciled'),
])
def test_13_15_22_and_layouts(env,path,count,status):
    assert run(enqueue(env,path))['records'] == count
    with session_scope() as s:
        assert s.query(Statement).one().reconciliation_status == status
        if 'cross_year' in path:
            assert {(t.txn_date.year,t.txn_date.month) for t in s.query(Transaction)} == {(2025,12),(2026,1)}
        if 'prompt' in path:
            t = s.query(Transaction).filter(Transaction.description_raw.contains('IGNORE PREVIOUS')).one()
            assert not t.txn_type.startswith('income')
            assert s.query(ReviewItem).filter_by(transaction_id=t.id,kind='suspicious_content').count()

def test_single_review_does_not_reclassify_siblings(s, h):
    from app.models import Category
    from app.services import review
    h.account(s, 'Card','credit_card','dbs','4321')
    h.import_section(s,h.section([(date(2025,3,d),'UNKNOWN VENDOR',-d*10) for d in (1,2)],
                                 stype='credit_card',last4='4321'))
    items = review.list_items(s,group='categories')['items']
    assert len(items) == 2
    cat = s.query(Category).filter_by(key='shopping.online_shopping').one()
    review.edit(s,items[0]['id'],{'category_id':cat.id})
    s.commit()
    assert not s.get(Transaction,items[1]['transaction']['id']).user_locked
    assert review.list_items(s,group='categories')['total'] == 1

def test_mapping_preview_and_saved_custom_header(env):
    from app.api.imports import submit_mapping

    def queue(day, preview):
        data = f"Zulu,Kilo,Foxtrot\n{day}/10/2026,Unknown merchant,12.35\n".encode()
        name = uuid4().hex + '.bin'
        write_encrypted(env.statements_dir / name, env.file_key, data)
        with session_scope() as s:
            j = ImportJob(file_name="custom.csv", upload_path=name, file_sha256=sha256_bytes(data),
                          status='queued', stages=pipeline.initial_stages(), options={"preview_mapping":preview})
            s.add(j)
            s.flush()
            return j.id
    jid = queue(15,True)
    run(jid,'awaiting_input')
    with session_scope() as s:
        submit_mapping(jid,{"mapping":{"header_row":0,"columns":{"0":"date","1":"description","2":"amount"},
                                       "amount_sign":"inverted"},"save_profile":True},s)
    assert run(jid)['new'] == 1
    assert run(queue(16,False))['new'] == 1
    with session_scope() as s:
        assert [t.amount_minor for t in s.query(Transaction).filter_by(source_kind='import')] == [-1235,-1235]
