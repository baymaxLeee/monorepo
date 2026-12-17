from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from typing import Any

from application.auth import AuthContext
from application.contracts.document import Document
from application.contracts.storage import StorageRevision
from application.documents import DeletionTarget, Snapshot
from sqlalchemy import delete, text
from sqlalchemy.ext.asyncio import AsyncSession

from infrastructure.persistence.claim_intents import ensure_document_claim_active, mark_asset_claims_released
from infrastructure.persistence.database import get_engine, get_session_factory, write_tx
from infrastructure.persistence.document_projection import document_to_schema
from infrastructure.persistence.models.document import DocumentRow
from infrastructure.persistence.repositories import documents


async def ping() -> None:
    async with get_engine().connect() as connection:
        await connection.execute(text("SELECT 1"))


@asynccontextmanager
async def transaction(user: AuthContext) -> AsyncIterator[WorkspaceStore]:
    async with get_session_factory()() as session, write_tx(session):
        yield WorkspaceStore(session, user.tenant_id, user.workspace_id, user.user_id)


def snapshot(row: DocumentRow) -> Snapshot:
    return Snapshot(document_to_schema(row, include_content=True), row.updated_at, row.conversion_provider_id)


@dataclass
class WorkspaceStore:
    session: AsyncSession
    tenant_id: str
    workspace_id: str
    user_id: str

    async def list_documents(self, kind: str | None) -> list[Document]:
        rows = await documents.list_workspace_documents(
            self.session, workspace_id=self.workspace_id, tenant_id=self.tenant_id, kind=kind
        )
        return [document_to_schema(row) for row in rows]

    async def find(self, document_id: str) -> Snapshot | None:
        row = await documents.get_workspace_document(self.session, document_id, self.workspace_id, self.tenant_id)
        return snapshot(row) if row else None

    async def save(self, previous: Snapshot, values: dict[str, Any]) -> Snapshot | None:
        row = await documents.get_workspace_document(
            self.session, previous.document.id, self.workspace_id, self.tenant_id
        )
        if row is None or row.user_id != previous.document.user_id:
            return None
        updated = await documents.update_document_if_unchanged(
            self.session, row, values, expected_updated_at=previous.version
        )
        return snapshot(updated) if updated else None

    async def activate(self, document_id: str, revision: StorageRevision) -> None:
        await ensure_document_claim_active(
            self.session,
            tenant_id=self.tenant_id,
            workspace_id=self.workspace_id,
            document_id=document_id,
            asset_id=revision.asset_id,
            revision_id=revision.revision_id,
        )

    async def lock(self, ids: list[str]) -> list[DeletionTarget]:
        rows = await documents.lock_workspace_documents(
            self.session, workspace_id=self.workspace_id, tenant_id=self.tenant_id, document_ids=ids
        )
        return [DeletionTarget(row.id, row.user_id, bool(row.asset_id)) for row in rows]

    async def release(self, ids: list[str]) -> None:
        await mark_asset_claims_released(
            self.session, tenant_id=self.tenant_id, workspace_id=self.workspace_id, owner_type="document", owner_ids=ids
        )

    async def delete(self, ids: list[str]) -> None:
        await self.session.execute(
            delete(DocumentRow).where(
                DocumentRow.id.in_(ids),
                DocumentRow.tenant_id == self.tenant_id,
                DocumentRow.workspace_id == self.workspace_id,
            )
        )

    async def find_source(self, document_id: str) -> Document | None:
        row = await documents.get_workspace_document(self.session, document_id, self.workspace_id, self.tenant_id)
        return document_to_schema(row) if row else None

    async def create_source(
        self, document_id: str, asset: StorageRevision, conversation_id: str | None, provider_id: str | None
    ) -> None:
        await documents.create_document(
            self.session,
            document_id=document_id,
            user_id=self.user_id,
            tenant_id=self.tenant_id,
            workspace_id=self.workspace_id,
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
