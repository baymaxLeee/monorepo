"""Workspace document endpoints."""

from application.contracts.document import Document
from application.contracts.storage import StorageDelivery
from application.documents import WorkspaceDocuments
from fastapi import APIRouter, Query
from pydantic import BaseModel, Field

from api.http.dependencies import CurrentUser


class UpdateDocumentInput(BaseModel):
    title: str | None = Field(default=None, min_length=1, max_length=255)
    content_md: str | None = Field(default=None, min_length=1)


class BatchDeleteInput(BaseModel):
    ids: list[str] = Field(min_length=1, max_length=200)


class BatchDeleteResult(BaseModel):
    requested: int
    deleted: int


def routes(documents: WorkspaceDocuments) -> APIRouter:
    router = APIRouter(prefix="/documents", tags=["documents"])

    @router.get("", response_model=list[Document])
    async def list_my_documents(current_user: CurrentUser, kind: str | None = Query(default=None)) -> list[Document]:
        return await documents.list_documents(current_user, kind)

    @router.post("/batch-delete", response_model=BatchDeleteResult)
    async def batch_delete_my_documents(payload: BatchDeleteInput, current_user: CurrentUser) -> BatchDeleteResult:
        """Delete several documents in one transaction.

        Same policy as single delete: an workspace_admin may delete any of the workspace's
        documents; a member may delete only their own uploads. If ANY requested id
        is outside the workspace or not deletable by the caller, the whole batch is
        rejected with 403 — no silent partial success that would mislead the caller.
        Storage references are released transactionally and RAG `document_chunks` drop via
        the FK `ON DELETE CASCADE`.
        """
        deleted = await documents.delete_many(current_user, payload.ids)
        return BatchDeleteResult(requested=len(payload.ids), deleted=deleted)

    @router.get("/{document_id}", response_model=Document)
    async def get_my_document(document_id: str, current_user: CurrentUser) -> Document:
        return await documents.get(current_user, document_id)

    @router.patch("/{document_id}", response_model=Document)
    async def update_my_document(document_id: str, payload: UpdateDocumentInput, current_user: CurrentUser) -> Document:
        return await documents.edit(current_user, document_id, title=payload.title, content=payload.content_md)

    @router.post("/{document_id}/reindex", response_model=Document)
    async def reindex_my_document(document_id: str, current_user: CurrentUser) -> Document:
        """Synchronously rebuild a document's RAG index."""
        return await documents.reindex(current_user, document_id)

    @router.delete("/{document_id}", status_code=204)
    async def delete_my_document(document_id: str, current_user: CurrentUser) -> None:
        await documents.delete(current_user, document_id)

    @router.post("/{document_id}/delivery", response_model=StorageDelivery)
    async def authorize_document_delivery(document_id: str, current_user: CurrentUser) -> StorageDelivery:
        return await documents.delivery(current_user, document_id)

    return router
