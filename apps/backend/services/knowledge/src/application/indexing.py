"""RAG indexing orchestration: document -> chunks -> (context) -> embeddings.

Called after a document's `content_md` is ready (ingest) or changes (edit). It
fully replaces a document's chunks each time, so re-indexing on update and
FK ON DELETE CASCADE on delete keep the index fresh (时效性). Best-effort:
returns a note instead of raising when no embedding provider is configured, so
document upload/edit never fails because RAG is unconfigured.
"""

from __future__ import annotations

import base64
import logging
from datetime import UTC, datetime

from bootstrap.config import get_settings
from domain.chunking import chunk_text, estimate_tokens
from domain.indexing import IndexResult
from infrastructure.persistence.models.chunk import DocumentChunkRow
from infrastructure.persistence.models.document import DocumentRow
from infrastructure.persistence.repositories import chunks as chunk_crud

from application.ai_gateway_client import ProviderNotConfiguredError, ProviderSnapshot, get_ai_gateway_client
from application.contextual import contextualize_chunks
from application.embed_client import embed_image, embed_texts, is_multimodal_embedding_model
from application.storage_client import get_storage_client

logger = logging.getLogger("knowledge.indexing")


def _is_image_document(row: DocumentRow) -> bool:
    return (row.source_mime_type or "").lower().startswith("image/")


async def _maybe_append_image_chunk(
    new_rows: list[DocumentChunkRow],
    *,
    row: DocumentRow,
    embed_provider: ProviderSnapshot,
    pieces: list[str],
    now: datetime,
    embedding_dim: int,
) -> str | None:
    """Add an image-body vector (multimodal embedding) alongside the caption
    chunks. Shares the single pgvector column as text, so hybrid+rerank is
    unchanged. Best-effort: any problem degrades to caption-only.
    """
    if not _is_image_document(row):
        return None
    if not is_multimodal_embedding_model(embed_provider.model):
        return None
    if not (row.asset_id and row.source_revision_id and row.tenant_id and row.workspace_id):
        return "image vector skipped: source Asset revision missing"
    try:
        image_bytes = await get_storage_client().read(
            asset_id=row.asset_id,
            revision_id=row.source_revision_id,
            max_bytes=get_settings().attachment_max_upload_bytes,
        )
        mime = (row.source_mime_type or "application/octet-stream").split(";")[0].strip().lower()
        data_uri = f"data:{mime};base64,{base64.b64encode(image_bytes).decode('utf-8')}"
        vector = await embed_image(data_uri, provider=embed_provider)
    except Exception as exc:
        logger.warning("image embedding failed for %s: %s", row.id, exc)
        return f"image vector skipped: {str(exc)[:120]}"
    if len(vector) != embedding_dim:
        return f"image vector skipped: dim {len(vector)} != configured {embedding_dim}"
    name = row.source_filename or row.filename or "image"
    lexical = pieces[0] if pieces else name
    new_rows.append(
        DocumentChunkRow(
            id=chunk_crud.new_chunk_id(),
            document_id=row.id,
            user_id=row.user_id,
            workspace_id=row.workspace_id,
            tenant_id=row.tenant_id,
            chunk_index=len(new_rows),
            content=f"[图片] {name}\n\n{lexical}",
            contextualized_content=None,
            embedding=vector,
            token_count=estimate_tokens(lexical),
            embed_model=embed_provider.model,
            created_at=now,
        )
    )
    return None


async def index_document(row: DocumentRow) -> tuple[IndexResult, list[DocumentChunkRow]]:
    """Build the next chunk set from a document snapshot without touching the DB."""
    settings = get_settings()
    workspace_id = row.workspace_id
    tenant_id = row.tenant_id
    if workspace_id is None or tenant_id is None:
        return (IndexResult("skipped", reason="document has no workspace"), [])
    text = (row.content_md or "").strip()
    if not text:
        return (IndexResult("skipped", reason="no text content"), [])
    try:
        embed_provider = await get_ai_gateway_client().get_provider_by_kind(
            user_id=row.user_id, workspace_id=workspace_id, tenant_id=tenant_id, kind="embedding"
        )
    except ProviderNotConfiguredError:
        pieces = chunk_text(text, max_tokens=settings.chunk_max_tokens, overlap_tokens=settings.chunk_overlap_tokens)
        now = datetime.now(UTC)
        sparse_rows = [
            DocumentChunkRow(
                id=chunk_crud.new_chunk_id(),
                document_id=row.id,
                user_id=row.user_id,
                workspace_id=row.workspace_id,
                tenant_id=row.tenant_id,
                chunk_index=index,
                content=piece,
                contextualized_content=None,
                embedding=None,
                token_count=estimate_tokens(piece),
                embed_model=None,
                created_at=now,
            )
            for index, piece in enumerate(pieces)
        ]
        return (
            IndexResult("indexed", indexed=len(sparse_rows), reason="sparse-only: no embedding provider configured"),
            sparse_rows,
        )
    pieces = chunk_text(text, max_tokens=settings.chunk_max_tokens, overlap_tokens=settings.chunk_overlap_tokens)
    if not pieces:
        return (IndexResult("skipped", reason="no chunks"), [])
    contexts: list[str | None] = [None] * len(pieces)
    if settings.contextual_retrieval_enabled:
        try:
            chat_provider = await get_ai_gateway_client().get_provider(
                user_id=row.user_id, workspace_id=workspace_id, tenant_id=tenant_id
            )
            contexts = await contextualize_chunks(pieces, document_text=text, provider=chat_provider)
        except ProviderNotConfiguredError:
            logger.info(
                "contextual retrieval skipped: no chat provider for tenant %s workspace %s", tenant_id, workspace_id
            )
        except Exception:
            logger.warning("contextual retrieval failed for %s; using raw chunks", row.id)
    embed_inputs = [f"{ctx}\n\n{piece}" if ctx else piece for piece, ctx in zip(pieces, contexts, strict=True)]
    vectors = await embed_texts(embed_inputs, provider=embed_provider)
    if len(vectors) != len(pieces):
        return (IndexResult("failed", reason="embedding count mismatch"), [])
    if vectors and len(vectors[0]) != settings.embedding_dim:
        return (
            IndexResult(
                "failed",
                reason=f"embedding dim {len(vectors[0])} != configured {settings.embedding_dim}; re-index after aligning",
            ),
            [],
        )
    now = datetime.now(UTC)
    new_rows = [
        DocumentChunkRow(
            id=chunk_crud.new_chunk_id(),
            document_id=row.id,
            user_id=row.user_id,
            workspace_id=row.workspace_id,
            tenant_id=row.tenant_id,
            chunk_index=index,
            content=pieces[index],
            contextualized_content=embed_inputs[index] if contexts[index] else None,
            embedding=vectors[index],
            token_count=estimate_tokens(pieces[index]),
            embed_model=embed_provider.model,
            created_at=now,
        )
        for index in range(len(pieces))
    ]
    image_note = await _maybe_append_image_chunk(
        new_rows, row=row, embed_provider=embed_provider, pieces=pieces, now=now, embedding_dim=settings.embedding_dim
    )
    return (IndexResult("indexed", indexed=len(new_rows), reason=image_note), new_rows)
