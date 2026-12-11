"""Ollama document embedding adapter."""

import json
import math
from urllib.request import Request, urlopen

EMBEDDING_MODEL = "nomic-embed-text:v1.5"
DIMENSIONS = 768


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
