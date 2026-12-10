"""Enable vector support for the embedding database."""
from alembic import op

revision = "20261210_01"
down_revision = None
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("CREATE EXTENSION IF NOT EXISTS vector")


def downgrade() -> None:
    # Keep the extension: it may have been installed before this migration.
    pass
