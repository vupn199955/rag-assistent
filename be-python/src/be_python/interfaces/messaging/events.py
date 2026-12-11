"""Decode document events emitted by the NestJS outbox."""

import json
from uuid import UUID

from be_python.domain.documents import InvalidDocument, UploadedDocument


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

