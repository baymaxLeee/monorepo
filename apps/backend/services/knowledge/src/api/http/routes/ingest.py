"""Register Asset revisions as Knowledge source documents."""

from application.contracts.document import (
    CreateSourceDocumentsInput,
    IngestResult,
    PrepareSourceUploadsInput,
    PrepareSourceUploadsResult,
)
from application.ingest import IngestSettings, ReadSource, RegisterSource, ingest_assets, prepare_source_uploads
from application.storage_client import get_storage_client
from fastapi import APIRouter

from api.http.dependencies import CurrentUser


def create_router(settings: IngestSettings, register_source: RegisterSource, read_source: ReadSource) -> APIRouter:
    router = APIRouter(prefix="/ingest", tags=["ingest"])

    @router.post(":prepare", response_model=PrepareSourceUploadsResult)
    async def prepare_ingest(
        payload: PrepareSourceUploadsInput, current_user: CurrentUser
    ) -> PrepareSourceUploadsResult:
        """Authorize file metadata and create resumable Asset upload capabilities."""
        return await prepare_source_uploads(
            settings=settings,
            client=get_storage_client(),
            current_user=current_user,
            conversation_id=payload.conversation_id,
            files=payload.files,
        )

    @router.post("", response_model=IngestResult)
    async def ingest_documents(payload: CreateSourceDocumentsInput, current_user: CurrentUser) -> IngestResult:
        """Attach already-uploaded immutable Asset revisions to Knowledge."""
        return await ingest_assets(
            settings=settings,
            client=get_storage_client(),
            current_user=current_user,
            conversation_id=payload.conversation_id,
            provider_id=payload.provider_id,
            items=payload.uploads,
            register_source=register_source,
            read_source=read_source,
        )

    return router
