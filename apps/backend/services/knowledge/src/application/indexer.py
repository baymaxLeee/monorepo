"""Idempotent document indexing owned by Knowledge."""

from __future__ import annotations

import logging

from application.indexing import index_document
from application.processing_ports import Processing, ProcessingTransaction

logger = logging.getLogger("knowledge.indexer")


async def index_document_by_id(ports: Processing, document_id: str) -> str:
    async with ports.lock("index", document_id) as transaction:
        async with transaction() as store:
            row = await store.load(document_id)
            if row is None:
                return "deleted"
            if row.kind != "source" or row.ingest_status != "ready":
                return "not-ready"
            if row.index_status == "indexed":
                return "already-indexed"
            captured_updated_at = row.updated_at
            await store.set_index_status(document_id, status="indexing")

        try:
            result, new_rows = await index_document(row, ports)
        except Exception as exc:
            await _mark_failed(transaction, document_id, str(exc), expected_updated_at=captured_updated_at)
            raise

        async with transaction() as store:
            fresh = await store.load(document_id)
            if fresh is None:
                return "deleted"
            if fresh.updated_at != captured_updated_at:
                await store.set_index_status(document_id, status="pending")
                logger.info("index result for %s superseded by a newer edit", document_id)
                return "superseded"
            await store.replace_chunks(document_id, new_rows)
            error = result.reason if result.status == "failed" else None
            await store.set_index_status(document_id, status=result.status, error=error[:500] if error else None)
            return result.status


async def _mark_failed(
    transaction: ProcessingTransaction, document_id: str, message: str, *, expected_updated_at: str
) -> None:
    try:
        async with transaction() as store:
            row = await store.load(document_id)
            if row is not None and row.updated_at == expected_updated_at:
                await store.set_index_status(document_id, "failed", message[:500])
    except Exception:
        logger.exception("failed to mark index failure for %s", document_id)
