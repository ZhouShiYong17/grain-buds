"""Index active ledger ordering, date aggregates and investment lookups."""
from alembic import op

revision = "0002_ledger_indexes"
down_revision = "0001_initial"
branch_labels = None
depends_on = None


def upgrade():
    op.create_index("ix_txn_live_balance", "transactions", ["account_id", "deleted_at", "txn_date", "amount_minor"], if_not_exists=True)
    op.create_index("ix_txn_live_date", "transactions", ["deleted_at", "txn_date", "id", "base_amount_minor"], if_not_exists=True)
    op.create_index("ix_txn_live_type_date", "transactions", ["deleted_at", "txn_type", "txn_date"], if_not_exists=True)


def downgrade():
    op.drop_index("ix_txn_live_balance", table_name="transactions")
    op.drop_index("ix_txn_live_type_date", table_name="transactions")
    op.drop_index("ix_txn_live_date", table_name="transactions")
