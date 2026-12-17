"""Idempotent source conversion during Knowledge ingest."""

from __future__ import annotations

import asyncio
import logging

from knowledge_kernel.errors import BaseError

from application.contracts.document import Document
from application.model_ports import ProviderSnapshot
from application.processing_ports import Processing, ProcessingTransaction

logger = logging.getLogger("knowledge.processor")


async def convert_document(ports: Processing, document_id: str, *, provider_id: str | None = None) -> str:
    async with ports.lock("convert", document_id) as transaction:
        return await _convert_once(ports, transaction, document_id, provider_id=provider_id)


async def _convert_once(
    ports: Processing, transaction: ProcessingTransaction, document_id: str, *, provider_id: str | None
) -> str:
    cached_markdown: str | None = None
    async with transaction() as store:
        row = await store.load(document_id)
        if row is None:
            return "deleted"
        if row.kind != "source":
            return "not-source"
        if row.ingest_status == "ready" and row.content_md:
            return "already-ready"
        if not row.asset_id or not row.source_revision_id or not row.tenant_id or not row.workspace_id:
            await store.set_ingest_status(row, "failed", "document has no source Asset revision")
            return "failed"
        source_mime = row.source_mime_type or row.mime_type
        source_filename = row.source_filename or row.filename
        workspace_id = row.workspace_id
        tenant_id = row.tenant_id
        user_id = row.user_id
        source_sha256 = row.source_sha256
        asset_id = row.asset_id
        source_revision_id = row.source_revision_id
        is_media = source_mime.lower().startswith(("image/", "audio/", "video/"))
        if not is_media and source_sha256:
            cached_markdown = await store.converted_cache(row)
        await store.set_ingest_status(row, "converting")
    try:
        if cached_markdown is not None:
            markdown = cached_markdown
        else:
            content = await ports.storage().read(
                asset_id=asset_id,
                revision_id=source_revision_id,
                max_bytes=ports.settings.attachment_max_upload_bytes,
            )
            provider = await _resolve_provider(
                ports,
                source_mime,
                user_id=user_id,
                workspace_id=workspace_id,
                tenant_id=tenant_id,
                provider_id=provider_id,
            )
            settings = ports.settings
            markdown = await asyncio.wait_for(
                ports.converter.convert(
                    filename=source_filename, mime_type=source_mime, content=content, provider=provider
                ),
                timeout=max(settings.llm_timeout_seconds * 2, 90),
            )
    except Exception as exc:
        await _mark_failed(transaction, row, str(exc))
        raise
    async with transaction() as store:
        fresh = await store.load(document_id)
        if fresh is None:
            return "deleted"
        updated = await store.apply_conversion(
            row,
            {
                "content_md": markdown,
                "mime_type": "text/markdown",
                "ingest_status": "ready",
                "ingest_progress": 100,
                "ingest_error": None,
                "index_status": "pending",
            },
        )
        if not updated:
            logger.info("conversion result for %s superseded by a newer edit", document_id)
            return "superseded"
    return "ready"


async def _resolve_provider(
    ports: Processing,
    mime_type: str,
    *,
    user_id: str,
    workspace_id: str | None,
    tenant_id: str | None,
    provider_id: str | None,
) -> ProviderSnapshot | None:
    if not mime_type.lower().startswith(("image/", "audio/", "video/")):
        return None
    try:
        return await ports.providers().get_provider(
            user_id=user_id,
            workspace_id=workspace_id or "",
            tenant_id=tenant_id or "",
            provider_id=provider_id,
        )
    except BaseError:
        return None


async def _mark_failed(transaction: ProcessingTransaction, row: Document, message: str) -> None:
    try:
        async with transaction() as store:
            await store.apply_conversion(row, {"ingest_status": "failed", "ingest_error": message[:500]})
    except Exception:
        logger.exception("failed to mark convert failure for %s", row.id)
