"""Document types shared by ingestion and its adapters."""

from dataclasses import dataclass
from uuid import UUID


class InvalidDocument(ValueError):
    """The event or PDF cannot be indexed as provided."""


@dataclass(frozen=True)
class UploadedDocument:
    id: UUID
    filename: str
    original_name: str


@dataclass(frozen=True)
class EmbeddedChunk:
    index: int
    page: int
    content: str
    vector: list[float]
