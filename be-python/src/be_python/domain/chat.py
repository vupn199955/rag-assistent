"""Transport-independent chat values. No conversation state is retained here."""

from dataclasses import dataclass
from contextvars import ContextVar
from typing import Any

CHAT_CONTEXT: ContextVar[dict[str, str]] = ContextVar("chat_context", default={})


@dataclass(frozen=True)
class Passage:
    document_id: str
    filename: str
    page: int
    chunk_index: int
    content: str

    def source(self, index: int) -> dict[str, Any]:
        return {"id": f"S{index}", "documentId": self.document_id,
                "filename": self.filename, "page": self.page,
                "chunkIndex": self.chunk_index, "excerpt": self.content[:800]}


@dataclass(frozen=True)
class ModelEvent:
    text: str = ""
    finish_reason: str | None = None
    usage: dict[str, int] | None = None


class ChatError(Exception):
    """A stable public error; upstream exception details must not be displayed."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code

