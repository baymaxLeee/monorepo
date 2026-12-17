"""Synchronous Knowledge-owned document conversion and indexing."""

from dataclasses import dataclass
from typing import Protocol

from application.indexer import index_document_by_id
from application.processing_ports import Processing
from application.processor import convert_document


@dataclass(frozen=True)
class DocumentProcessingResult:
    conversion: str
    indexing: str


class ProcessingState(Protocol):
    @property
    def kind(self) -> str: ...
    @property
    def ingest_status(self) -> str: ...
    @property
    def index_status(self) -> str: ...


def needs_processing(row: ProcessingState) -> bool:
    return row.kind == "source" and (
        row.ingest_status in {"received", "converting", "failed"}
        or (row.ingest_status == "ready" and row.index_status in {"pending", "indexing", "failed"})
    )


class ProcessDocument(Protocol):
    async def __call__(self, document_id: str, *, provider_id: str | None = None) -> DocumentProcessingResult: ...


def build_processing(ports: Processing) -> ProcessDocument:
    async def process_document(document_id: str, *, provider_id: str | None = None) -> DocumentProcessingResult:
        conversion = await convert_document(ports, document_id, provider_id=provider_id)
        if conversion in {"deleted", "not-source", "failed"}:
            return DocumentProcessingResult(conversion=conversion, indexing="skipped")
        indexing = await index_document_by_id(ports, document_id)
        return DocumentProcessingResult(conversion=conversion, indexing=indexing)

    return process_document
