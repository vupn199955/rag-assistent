"""Upload a synthetic PDF and wait for real worker persistence.

Run with the root .env loaded. The worker must already be running. The uploaded
document is retained for inspection, just like a normal application upload.
"""

import argparse
import json
import os
import time
from urllib.error import URLError
from urllib.request import Request, urlopen
from uuid import UUID, uuid4

from sqlalchemy import create_engine, text

from be_python.infrastructure.embeddings import DIMENSIONS, EMBEDDING_MODEL


def synthetic_pdf() -> bytes:
    """Build a two-page PDF with text and a valid cross-reference table."""
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    for page in (1, 2):
        stream = (f"BT /F1 14 Tf 50 740 Td (Synthetic ingestion report - page {page}) Tj "
                  "0 -24 Td (The research library opens at nine and closes at five.) Tj "
                  "0 -24 Td (This document contains artificial data for pipeline validation.) Tj ET").encode()
        objects.append(b"<< /Length " + str(len(stream)).encode() + b" >>\nstream\n" + stream + b"\nendstream")
    result = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for index, body in enumerate(objects, 1):
        offsets.append(len(result))
        result.extend(f"{index} 0 obj\n".encode() + body + b"\nendobj\n")
    xref = len(result)
    result.extend(f"xref\n0 {len(offsets)}\n0000000000 65535 f \n".encode())
    for offset in offsets[1:]:
        result.extend(f"{offset:010d} 00000 n \n".encode())
    result.extend(f"trailer\n<< /Size {len(offsets)} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode())
    return bytes(result)


def upload_pdf(api: str, session: str, filename: str) -> dict:
    session_request = Request(f"{api}/admin/session")
    cookie = f"rag_admin_session={session}"
    session_request.add_unredirected_header("Cookie", cookie)
    with urlopen(session_request, timeout=10) as response:
        csrf_token = json.load(response)["csrfToken"]

    boundary = uuid4().hex
    body = (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{filename}"\r\n'
            "Content-Type: application/pdf\r\n\r\n").encode()
    body += synthetic_pdf() + f"\r\n--{boundary}--\r\n".encode()
    request = Request(f"{api}/upload", data=body,
                      headers={"Content-Type": f"multipart/form-data; boundary={boundary}"})
    request.add_unredirected_header("Cookie", cookie)
    request.add_unredirected_header("X-CSRF-Token", csrf_token)
    with urlopen(request, timeout=30) as response:
        if response.status != 201:
            raise RuntimeError(f"Expected upload HTTP 201, received {response.status}")
        return json.load(response)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--api-url", default="http://localhost:3001")
    parser.add_argument("--timeout", type=int, default=420)
    args = parser.parse_args()
    if args.timeout <= 0:
        parser.error("--timeout must be positive")
    url = os.environ.get("VECTOR_DATABASE_URL")
    if not url or not os.environ.get("LLAMA_CLOUD_API_KEY", "").strip():
        parser.error("Load VECTOR_DATABASE_URL and LLAMA_CLOUD_API_KEY from the root .env")
    session = os.environ.get("RAG_ADMIN_SESSION", "").strip()
    if not session or not all(c.isascii() and (c.isalnum() or c in "-_.") for c in session):
        parser.error("Supply the browser cookie value in RAG_ADMIN_SESSION")
    api = args.api_url.rstrip("/")
    ollama = os.environ.get("OLLAMA_BASE_URL", "http://127.0.0.1:11434").rstrip("/")
    try:
        with urlopen(f"{ollama}/api/tags", timeout=10) as response:
            models = json.load(response).get("models", [])
    except (URLError, TimeoutError):
        parser.error("Cannot reach Ollama; start it and check OLLAMA_BASE_URL before uploading")
    if not any(model.get("name") == EMBEDDING_MODEL for model in models):
        parser.error(f"Ollama is missing {EMBEDDING_MODEL}; pull it before running this test")

    engine = create_engine(url, connect_args={"connect_timeout": 10}, pool_pre_ping=True)
    try:
        with engine.connect() as connection:
            connection.execute(text("SELECT embedding FROM document_embeddings LIMIT 0"))
        filename = f"ingestion-smoke-{uuid4().hex}.pdf"
        uploaded = upload_pdf(api, session, filename)
        document_id = UUID(uploaded["id"])
        print(f"Uploaded synthetic PDF documentId={document_id}", flush=True)
        deadline = time.monotonic() + args.timeout
        while time.monotonic() < deadline:
            with engine.connect() as connection:
                rows = connection.execute(text("""
                    SELECT chunk_index, page_number, content, model, filename, original_name,
                           vector_dims(embedding) AS dimensions
                    FROM document_embeddings WHERE document_id = :id ORDER BY chunk_index
                """), {"id": document_id}).mappings().all()
                if rows:
                    if [row["chunk_index"] for row in rows] != list(range(len(rows))):
                        raise RuntimeError("Stored chunks are not contiguous and ordered")
                    if {row["page_number"] for row in rows} != {1, 2}:
                        raise RuntimeError("Expected indexed text from both synthetic pages")
                    if any(not row["content"].strip() or row["model"] != EMBEDDING_MODEL
                           or row["dimensions"] != DIMENSIONS or row["original_name"] != filename
                           or row["filename"] != uploaded["filename"] for row in rows):
                        raise RuntimeError("Stored chunk content, metadata, or dimensions do not match")
                    # Exercise real vector distance operators without adding a retrieval API.
                    distance = connection.execute(text("""
                        SELECT embedding <=> (
                            SELECT embedding FROM document_embeddings
                            WHERE document_id = :id AND chunk_index = 0
                        ) AS distance FROM document_embeddings WHERE document_id = :id
                        ORDER BY distance LIMIT 1
                    """), {"id": document_id}).scalar_one()
                    if distance is None or not abs(distance) < 0.00001:
                        raise RuntimeError("Stored embedding failed cosine self-match")
                    print(f"PASS: {len(rows)} chunks, two pages, {DIMENSIONS} dimensions, cosine query succeeded")
                    print("Document retained. Check worker logs for acknowledgement and this documentId.")
                    return
            time.sleep(2)
        raise RuntimeError(f"No vectors within {args.timeout}s for documentId={document_id}; "
                           "inspect worker logs, document_uploads, and document_uploads.dead")
    finally:
        engine.dispose()


if __name__ == "__main__":
    main()
