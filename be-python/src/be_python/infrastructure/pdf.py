"""LlamaCloud PDF extraction and text chunking."""

from collections.abc import Iterator
from pathlib import Path

from llama_cloud import LlamaCloud

from be_python.domain.documents import InvalidDocument

CHUNK_SIZE = 480
CHUNK_OVERLAP = 64
MAX_PDF_SIZE = 10 * 1024 * 1024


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
    def __init__(self, api_key: str) -> None:
        self.client = LlamaCloud(api_key=api_key)

    def __call__(self, path: Path) -> list[tuple[int, str]]:
        if path.stat().st_size > MAX_PDF_SIZE:
            raise InvalidDocument("PDF exceeds the maximum size")
        with path.open("rb") as source:
            if source.read(5) != b"%PDF-":
                raise InvalidDocument("Stored file is not a PDF")

        uploaded = self.client.files.create(file=path, purpose="parse")
        result = self.client.parsing.parse(
            file_id=uploaded.id, tier="fast", version="latest", expand=["markdown"],
            timeout=300,
        )
        if result.markdown is None or not result.markdown.pages:
            raise RuntimeError("PDF parsing returned no page results")
        pages = result.markdown.pages
        if any(not page.success for page in pages):
            raise RuntimeError("PDF parsing failed for one or more pages")
        chunks = []
        for page in sorted(pages, key=lambda item: item.page_number):
            chunks.extend((page.page_number, chunk) for chunk in chunk_text(page.markdown))
        return chunks

