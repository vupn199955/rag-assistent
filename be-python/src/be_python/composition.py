"""Construct infrastructure at the process boundary."""

import os
from pathlib import Path

from sqlalchemy import create_engine

from be_python.application.ingestion import DocumentIngester
from be_python.infrastructure.embeddings import EMBEDDING_MODEL, OllamaEmbedder
from be_python.infrastructure.pdf import PdfExtractor
from be_python.infrastructure.repository import PostgresEmbeddingRepository
from be_python.infrastructure.storage import LocalDocumentStorage


def create_ingester() -> tuple[DocumentIngester, PostgresEmbeddingRepository]:
    url = os.environ.get("VECTOR_DATABASE_URL")
    if not url:
        raise RuntimeError("Set VECTOR_DATABASE_URL in the root .env")
    api_key = os.environ.get("LLAMA_CLOUD_API_KEY", "").strip()
    if not api_key:
        raise RuntimeError("Set LLAMA_CLOUD_API_KEY in the root .env")
    default_storage = Path(__file__).resolve().parents[3] / ".storage"
    storage = LocalDocumentStorage(Path(os.environ.get("UPLOAD_STORAGE_PATH", default_storage)))
    embedder = OllamaEmbedder(os.environ.get("OLLAMA_BASE_URL", "http://127.0.0.1:11434"))
    repository = PostgresEmbeddingRepository(create_engine(url, pool_pre_ping=True), EMBEDDING_MODEL)
    return DocumentIngester(storage, PdfExtractor(api_key), embedder, repository), repository
