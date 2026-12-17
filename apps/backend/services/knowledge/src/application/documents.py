"""Workspace-scoped document operations. Remote calls run outside the unit of work."""

from collections.abc import Callable
from contextlib import AbstractAsyncContextManager
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Protocol
from uuid import uuid4

from knowledge_kernel.errors import ConflictError, ForbiddenError, NotFoundError

from application.auth import AuthContext
from application.contracts.document import Document
from application.contracts.storage import StorageDelivery, StorageRevision
from application.document_content import TextStorage, store_document_text
from application.document_processing import ProcessDocument, needs_processing


@dataclass(frozen=True)
class Snapshot:
    document: Document
    version: datetime
    provider_id: str | None


@dataclass(frozen=True)
class DeletionTarget:
    id: str
    user_id: str
    has_asset: bool


class DocumentStore(Protocol):
    async def list_documents(self, kind: str | None) -> list[Document]: ...
    async def find(self, document_id: str) -> Snapshot | None: ...
    async def save(self, previous: Snapshot, values: dict[str, Any]) -> Snapshot | None: ...
    async def activate(self, document_id: str, revision: StorageRevision) -> None: ...
    async def lock(self, ids: list[str]) -> list[DeletionTarget]: ...
    async def release(self, ids: list[str]) -> None: ...
    async def delete(self, ids: list[str]) -> None: ...


class DocumentStorage(TextStorage, Protocol):
    async def mint_delivery(self, *, asset_id: str, revision_id: str) -> StorageDelivery: ...


type Transaction = Callable[[AuthContext], AbstractAsyncContextManager[DocumentStore]]


def may_manage(user: AuthContext, owner: str) -> bool:
    return user.is_workspace_admin or user.user_id == owner


@dataclass(frozen=True)
class WorkspaceDocuments:
    transaction: Transaction
    storage: Callable[[], DocumentStorage]
    process: ProcessDocument

    async def list_documents(self, user: AuthContext, kind: str | None) -> list[Document]:
        async with self.transaction(user) as store:
            return await store.list_documents(kind)

    async def _load(self, user: AuthContext, document_id: str) -> Snapshot:
        async with self.transaction(user) as store:
            row = await store.find(document_id)
        if row is None:
            raise NotFoundError(f"document {document_id} not found")
        return row

    async def _process(self, user: AuthContext, snapshot: Snapshot) -> Document:
        doc_id = snapshot.document.id
        await self.process(doc_id, provider_id=snapshot.provider_id)
        return (await self._load(user, doc_id)).document

    async def get(self, user: AuthContext, document_id: str) -> Document:
        current = await self._load(user, document_id)
        if needs_processing(current.document):
            return await self._process(user, current)
        return current.document

    async def delivery(self, user: AuthContext, document_id: str) -> StorageDelivery:
        doc = (await self._load(user, document_id)).document
        if not doc.asset_id or not doc.source_revision_id:
            raise NotFoundError("document has no accessible Storage revision")
        return await self.storage().mint_delivery(asset_id=doc.asset_id, revision_id=doc.source_revision_id)

    async def _save(
        self, user: AuthContext, current: Snapshot, values: dict[str, Any], revision: StorageRevision | None = None
    ) -> Snapshot:
        async with self.transaction(user) as store:
            updated = await store.save(current, values)
            if updated is None:
                raise ConflictError("document changed while the revision was being generated")
            if revision is not None:
                await store.activate(updated.document.id, revision)
            return updated

    async def edit(self, user: AuthContext, document_id: str, *, title: str | None, content: str | None) -> Document:
        current = await self._load(user, document_id)
        doc = current.document
        if not may_manage(user, doc.user_id):
            raise ForbiddenError("you may only update your own documents")
        values: dict[str, Any] = {}
        if title is not None:
            values["title"] = title
        revision = None
        if content is not None:
            if doc.kind == "artifact" and not doc.editable_source:
                raise ConflictError("immutable artifacts require a new snapshot")
            values.update(content_md=content, index_status="pending", ingest_status="ready", ingest_error=None)
            if doc.editable_source:
                revision = await store_document_text(
                    self.storage(),
                    filename=doc.filename,
                    media_type=doc.mime_type,
                    content=content,
                    operation_id=f"document:{document_id}:{uuid4().hex}",
                )
                values.update(
                    asset_id=revision.asset_id,
                    source_revision_id=revision.revision_id,
                    source_sha256=revision.sha256,
                    source_size=revision.size_bytes,
                    source_mime_type=revision.media_type,
                    source_filename=revision.filename,
                )
        if not values:
            return doc
        updated = await self._save(user, current, values, revision)
        if content is not None:
            return await self._process(user, updated)
        return updated.document

    async def reindex(self, user: AuthContext, document_id: str) -> Document:
        current = await self._load(user, document_id)
        if not may_manage(user, current.document.user_id):
            raise ForbiddenError("you may only reindex your own documents")
        updated = await self._save(user, current, {"index_status": "pending", "index_error": None})
        return await self._process(user, updated)

    async def delete(self, user: AuthContext, document_id: str) -> None:
        await self._delete(user, [document_id], single=True)

    async def delete_many(self, user: AuthContext, ids: list[str]) -> int:
        return await self._delete(user, sorted(set(ids)), single=False)

    async def _delete(self, user: AuthContext, ids: list[str], *, single: bool) -> int:
        async with self.transaction(user) as store:
            targets = await store.lock(ids)
            if single and not targets:
                raise NotFoundError(f"document {ids[0]} not found")
            if {row.id for row in targets} != set(ids) or any(not may_manage(user, row.user_id) for row in targets):
                raise ForbiddenError("you may only delete your own documents")
            claimed = [row.id for row in targets if row.has_asset]
            if claimed:
                await store.release(claimed)
            await store.delete(ids)
            return len(targets)
