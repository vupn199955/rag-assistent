"""Store PDF chunks with their vectors and source metadata."""
from alembic import op

revision = "20261210_02"
down_revision = "20261210_01"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        CREATE TABLE document_embeddings (
            document_id uuid NOT NULL,
            chunk_index integer NOT NULL,
            page_number integer NOT NULL,
            original_name text NOT NULL,
            filename text NOT NULL,
            model text NOT NULL,
            content text NOT NULL,
            embedding vector(768) NOT NULL,
            PRIMARY KEY (document_id, chunk_index)
        )
    """)
    op.execute("""
        CREATE INDEX document_embeddings_cosine_idx ON document_embeddings
        USING hnsw (embedding vector_cosine_ops)
    """)


def downgrade() -> None:
    op.drop_table("document_embeddings")
