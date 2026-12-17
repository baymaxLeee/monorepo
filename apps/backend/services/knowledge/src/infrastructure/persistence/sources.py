"""Atomic registration of a source document and its Storage claim intent."""

from application.auth import AuthContext
from application.contracts.document import Document
from application.documents import document_to_schema
from application.storage_client import StorageRevision, ensure_document_claim_active

from infrastructure.persistence.database import get_session_factory, write_tx
from infrastructure.persistence.repositories import documents as document_crud


async def register_source(
    document_id: str,
    current_user: AuthContext,
    conversation_id: str | None,
    provider_id: str | None,
    asset: StorageRevision,
) -> None:
    factory = get_session_factory()
    async with factory() as session, write_tx(session):
        existing = await document_crud.get_document_by_id(session, document_id)
        if existing is not None:
            if existing.asset_id != asset.asset_id or existing.source_revision_id != asset.revision_id:
                raise ValueError("client_ref was already used for a different asset")
            return
        row = await document_crud.create_document(
            session,
            document_id=document_id,
            user_id=current_user.user_id,
            workspace_id=current_user.workspace_id,
            tenant_id=current_user.tenant_id,
            conversation_id=conversation_id,
            kind="source",
            title=asset.filename,
            filename=asset.filename,
            mime_type="text/markdown",
            source_size=asset.size_bytes,
            source_mime_type=asset.media_type,
            source_filename=asset.filename,
            source_sha256=asset.sha256,
            asset_id=asset.asset_id,
            source_revision_id=asset.revision_id,
            conversion_provider_id=provider_id,
            ingest_status="received",
            ingest_progress=100,
        )
        await ensure_document_claim_active(
            session,
            tenant_id=current_user.tenant_id,
            workspace_id=current_user.workspace_id,
            document_id=row.id,
            asset_id=asset.asset_id,
            revision_id=asset.revision_id,
        )


async def read_source(document_id: str) -> Document | None:
    factory = get_session_factory()
    async with factory() as session:
        row = await document_crud.get_document_by_id(session, document_id)
        return document_to_schema(row) if row is not None else None
