"""Register immutable Asset revisions as source documents."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from hashlib import blake2b
from typing import Protocol

from knowledge_kernel.errors import BaseError, RequestError

from application.auth import AuthContext
from application.contracts.document import (
    Document,
    IngestFailure,
    IngestReceipt,
    IngestResult,
    PrepareSourceUploadsResult,
    SourceUploadCompletion,
    SourceUploadIntentInput,
    SourceUploadPlan,
)
from application.processor import process_document
from application.storage_client import StorageClient, StorageRevision


class IngestSettings(Protocol):
    ingest_max_files: int
    attachment_max_upload_bytes: int
    ingest_max_batch_bytes: int
    ingest_max_parallel: int


RegisterSource = Callable[[str, AuthContext, str | None, str | None, StorageRevision], Awaitable[None]]
ReadSource = Callable[[str], Awaitable[Document | None]]


def _document_id(current_user: AuthContext, conversation_id: str | None, client_ref: str) -> str:
    scope = f"{current_user.tenant_id}\0{current_user.workspace_id}\0{current_user.user_id}\0{conversation_id or ''}\0{client_ref}"
    return blake2b(scope.encode(), digest_size=8).hexdigest()


def _upload_intent_id(current_user: AuthContext, conversation_id: str | None, client_ref: str) -> str:
    return f"knowledge-source:{_document_id(current_user, conversation_id, client_ref)}"


async def prepare_source_uploads(
    *,
    settings: IngestSettings,
    client: StorageClient,
    current_user: AuthContext,
    conversation_id: str | None,
    files: list[SourceUploadIntentInput],
) -> PrepareSourceUploadsResult:
    if len(files) > settings.ingest_max_files:
        raise RequestError("too many files in one ingest request")
    if len({item.client_ref for item in files}) != len(files):
        raise RequestError("client_ref values must be unique within one ingest request")
    if any(item.size_bytes > settings.attachment_max_upload_bytes for item in files):
        raise RequestError("a file exceeds the Knowledge upload limit")
    if sum(item.size_bytes for item in files) > settings.ingest_max_batch_bytes:
        raise RequestError("ingest batch exceeds the Knowledge upload limit")

    semaphore = asyncio.Semaphore(settings.ingest_max_parallel)

    async def prepare(item: SourceUploadIntentInput) -> SourceUploadPlan:
        async with semaphore:
            session = await client.create_upload_session(
                intent_id=_upload_intent_id(current_user, conversation_id, item.client_ref),
                filename=item.filename,
                media_type=item.media_type,
                size_bytes=item.size_bytes,
            )
        return SourceUploadPlan(
            client_ref=item.client_ref,
            upload_session_id=session.upload_session_id,
            intent_id=session.intent_id,
            state=session.state,
            upload_url=session.upload_url,
            expires_at=session.expires_at.isoformat(),
            asset_id=session.asset_id,
            revision_id=session.revision_id,
        )

    return PrepareSourceUploadsResult(uploads=list(await asyncio.gather(*(prepare(item) for item in files))))


async def ingest_assets(
    *,
    settings: IngestSettings,
    client: StorageClient,
    register_source: RegisterSource,
    read_source: ReadSource,
    current_user: AuthContext,
    conversation_id: str | None,
    provider_id: str | None,
    items: list[SourceUploadCompletion],
) -> IngestResult:
    semaphore = asyncio.Semaphore(settings.ingest_max_parallel)

    async def ingest_one(index: int, item: SourceUploadCompletion) -> IngestReceipt | IngestFailure:
        document_id = _document_id(current_user, conversation_id, item.client_ref)
        try:
            async with semaphore:
                upload = await client.get_upload_session(
                    upload_session_id=item.upload_session_id,
                )
                if upload.intent_id != _upload_intent_id(current_user, conversation_id, item.client_ref):
                    raise ValueError("upload session does not belong to this document intent")
                if upload.state != "completed" or not upload.asset_id or not upload.revision_id:
                    raise ValueError("upload session is not complete")
                asset = await client.describe(
                    asset_id=upload.asset_id,
                    revision_id=upload.revision_id,
                )
            if asset.size_bytes > settings.attachment_max_upload_bytes:
                raise ValueError("asset exceeds Knowledge conversion limit")
            await register_source(document_id, current_user, conversation_id, provider_id, asset)
            async with semaphore:
                await process_document(document_id, provider_id=provider_id)
            processed = await read_source(document_id)
            if processed is None:
                raise ValueError("document was deleted during processing")
            return IngestReceipt(index=index, client_ref=item.client_ref, document=processed)
        except Exception as exc:
            return IngestFailure(
                index=index,
                client_ref=item.client_ref,
                artifact_id=None,
                error=str(exc),
                code=exc.code if isinstance(exc, BaseError) else None,
            )

    results = await asyncio.gather(*(ingest_one(index, item) for index, item in enumerate(items)))
    return IngestResult(
        documents=[item for item in results if isinstance(item, IngestReceipt)],
        failed=[item for item in results if isinstance(item, IngestFailure)],
    )
