"""Resolve uploaded documents within the shared storage directory."""

from pathlib import Path

from be_python.domain.documents import InvalidDocument, UploadedDocument


class LocalDocumentStorage:
    def __init__(self, root: Path) -> None:
        self.root = root.resolve()

    def resolve(self, document: UploadedDocument) -> Path:
        path = (self.root / document.filename).resolve(strict=True)
        if path.parent != self.root or path.name != document.filename or not path.is_file():
            raise InvalidDocument("Stored PDF path is not a regular file inside upload storage")
        return path
