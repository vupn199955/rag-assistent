"""Extract text from a stored PDF and commit its embeddings as one unit."""

import json
import math
import os
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from pathlib import Path
from urllib.request import Request, urlopen
from uuid import UUID

from sqlalchemy import Connection, Engine, create_engine, text

EMBEDDING_MODEL = "nomic-embed-text:v1.5"
DIMENSIONS = 768
BATCH_SIZE = 16
CHUNK_SIZE = 480
CHUNK_OVERLAP = 64
MAX_PDF_SIZE = 10 * 1024 * 1024


class InvalidDocument(ValueError):
    """The event or PDF cannot be indexed as provided."""


@dataclass(frozen=True)
class UploadedDocument:
    id: UUID
    filename: str
    original_name: str


def parse_upload_event(body: bytes) -> UploadedDocument:
    event = json.loads(body)
    if not isinstance(event, dict) or event.get("pattern") != "document.uploaded":
        raise InvalidDocument("Unsupported upload event pattern")
    data = event.get("data")
    if not isinstance(data, dict) or data.get("topic") != "document.uploaded":
        raise InvalidDocument("Missing upload event data")
    event_id = data.get("id")
    timestamp = data.get("createdAt")
    if not isinstance(event_id, str) or type(timestamp) is not int or timestamp <= 0:
        raise InvalidDocument("Invalid upload event ID or timestamp")
    UUID(event_id)
    payload = data.get("payload")
    if not isinstance(payload, dict):
        raise InvalidDocument("Missing upload event payload")

    document_id = payload.get("documentId")
    filename = payload.get("filename")
    original_name = payload.get("originalName")
    if not all(isinstance(value, str) and value for value in (document_id, filename, original_name)):
        raise InvalidDocument("Invalid upload event fields")
    parsed_id = UUID(document_id)
    if str(parsed_id) != document_id or filename != f"{document_id}.pdf":
        raise InvalidDocument("Invalid document ID or stored filename")
    return UploadedDocument(parsed_id, filename, original_name)


def chunk_text(content: str) -> Iterator[str]:
    content = content.replace("\x00", "").strip()
    start = 0
    while start < len(content):
        end = min(start + CHUNK_SIZE, len(content))
        if end < len(content):
            boundary = max(
                content.rfind(separator, start + 3 * CHUNK_SIZE // 4, end)
                for separator in (" ", "\n", "\t")
            )
            if boundary > start:
                end = boundary
        chunk = content[start:end].strip()
        if chunk:
            yield chunk
        if end == len(content):
            break
        overlap_start = end - CHUNK_OVERLAP
        start = next(
            (index for index in range(overlap_start, end) if content[index - 1].isspace()),
            overlap_start,
        )


class PdfExtractor:
    def __init__(self) -> None:
        self.converter = None

    def __call__(self, path: Path) -> list[tuple[int, str]]:
        from docling.datamodel.base_models import ConversionStatus, FailureCategory, InputFormat
        from docling.datamodel.pipeline_options import PdfPipelineOptions
        from docling.document_converter import DocumentConverter, PdfFormatOption

        if self.converter is None:
            self.converter = DocumentConverter(
                allowed_formats=[InputFormat.PDF],
                format_options={
                    InputFormat.PDF: PdfFormatOption(
                        pipeline_options=PdfPipelineOptions(do_ocr=False, document_timeout=120)
                    )
                },
            )
        result = self.converter.convert(path, raises_on_error=False, max_file_size=MAX_PDF_SIZE)
        if result.status != ConversionStatus.SUCCESS:
            categories = {error.category for error in result.errors}
            if FailureCategory.TIMEOUT in categories:
                raise TimeoutError("PDF conversion timed out")
            if FailureCategory.SOURCE_UNAVAILABLE in categories:
                raise OSError("PDF source became unavailable during conversion")
            if (
                not result.input.valid
                or result.status == ConversionStatus.SKIPPED
                or FailureCategory.POLICY in categories
            ):
                raise InvalidDocument(f"PDF conversion rejected the input ({result.status.value})")
            raise RuntimeError(f"PDF conversion did not complete ({result.status.value})")

        document = result.document
        chunks = []
        for page in sorted(document.pages):
            markdown = document.export_to_markdown(
                page_no=page, image_placeholder="", include_annotations=False
            )
            chunks.extend((page, chunk) for chunk in chunk_text(markdown))
        return chunks


class OllamaEmbedder:
    def __init__(self, base_url: str) -> None:
        self.url = f"{base_url.rstrip('/')}/api/embed"

    def __call__(self, chunks: list[str]) -> list[list[float]]:
        request = Request(
            self.url,
            data=json.dumps({
                "model": EMBEDDING_MODEL,
                "input": [f"search_document: {chunk}" for chunk in chunks],
                "truncate": False,
            }).encode(),
            headers={"Content-Type": "application/json"},
        )
        with urlopen(request, timeout=60) as response:
            vectors = json.load(response).get("embeddings")

        if not isinstance(vectors, list) or len(vectors) != len(chunks):
            raise ValueError("Ollama returned an unexpected number of vectors")
        for vector in vectors:
            if not isinstance(vector, list) or len(vector) != DIMENSIONS or not all(
                type(value) in (int, float) and math.isfinite(value) for value in vector
            ):
                raise ValueError(f"Ollama returned an invalid {DIMENSIONS}-dimensional vector")
        return vectors


class DocumentIngester:
    def __init__(
        self,
        engine: Engine,
        storage: Path,
        extract: Callable[[Path], list[tuple[int, str]]],
        embed: Callable[[list[str]], list[list[float]]],
    ) -> None:
        self.engine = engine
        self.storage = storage.resolve()
        self.extract = extract
        self.embed = embed

    @classmethod
    def from_environment(cls) -> "DocumentIngester":
        url = os.environ.get("VECTOR_DATABASE_URL")
        if not url:
            raise RuntimeError("Set VECTOR_DATABASE_URL in the root .env")
        default_storage = Path(__file__).resolve().parents[3] / ".storage"
        storage = Path(os.environ.get("UPLOAD_STORAGE_PATH", default_storage))
        embed = OllamaEmbedder(os.environ.get("OLLAMA_BASE_URL", "http://127.0.0.1:11434"))
        return cls(create_engine(url, pool_pre_ping=True), storage, PdfExtractor(), embed)

    @staticmethod
    def _indexed(connection: Connection, document: UploadedDocument) -> bool:
        return connection.execute(text("""
            SELECT 1 FROM document_embeddings WHERE document_id = :id LIMIT 1
        """), {"id": document.id}).scalar() is not None

    def __call__(self, document: UploadedDocument) -> int:
        with self.engine.connect() as connection:
            if self._indexed(connection, document):
                return 0

        path = (self.storage / document.filename).resolve(strict=True)
        if path.parent != self.storage or path.name != document.filename or not path.is_file():
            raise InvalidDocument("Stored PDF path is not a regular file inside upload storage")
        chunks = self.extract(path)
        if not chunks:
            raise InvalidDocument("PDF has no indexable text")

        rows = []
        for start in range(0, len(chunks), BATCH_SIZE):
            batch = chunks[start : start + BATCH_SIZE]
            vectors = self.embed([content for _, content in batch])
            for index, ((page, content), vector) in enumerate(zip(batch, vectors, strict=True), start):
                rows.append({
                    "id": document.id,
                    "index": index,
                    "page": page,
                    "filename": document.filename,
                    "original_name": document.original_name,
                    "model": EMBEDDING_MODEL,
                    "content": content,
                    "vector": json.dumps(vector),
                })

        with self.engine.begin() as connection:
            # The early check saves work on redelivery. Locking and checking again
            # lets only one worker commit if two deliveries were processed concurrently.
            lock_id = int.from_bytes(document.id.bytes[:8], signed=True)
            connection.execute(text("SELECT pg_advisory_xact_lock(:key)"), {"key": lock_id})
            if self._indexed(connection, document):
                return 0
            connection.execute(text("""
                INSERT INTO document_embeddings
                    (document_id, chunk_index, page_number, filename, original_name,
                     model, content, embedding)
                VALUES (:id, :index, :page, :filename, :original_name,
                        :model, :content, CAST(:vector AS vector))
            """), rows)
        return len(rows)
