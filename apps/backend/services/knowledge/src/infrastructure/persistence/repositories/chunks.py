"""Document chunk persistence (RAG index)."""

from __future__ import annotations

from collections.abc import Sequence
from secrets import token_hex
from typing import Any, cast

from bootstrap.config import get_settings
from domain.indexing import PendingChunk
from sqlalchemy import Row, delete, text
from sqlalchemy.engine import CursorResult
from sqlalchemy.ext.asyncio import AsyncSession

from infrastructure.persistence.models.chunk import DocumentChunkRow


async def delete_document_chunks(session: AsyncSession, document_id: str) -> int:
    result = cast(
        CursorResult[Any],
        await session.execute(delete(DocumentChunkRow).where(DocumentChunkRow.document_id == document_id)),
    )
    return result.rowcount or 0


async def insert_chunks(session: AsyncSession, rows: list[PendingChunk]) -> None:
    if rows:
        session.add_all(DocumentChunkRow(id=token_hex(16), **vars(row)) for row in rows)
        await session.flush()


async def dense_search(
    session: AsyncSession,
    *,
    workspace_id: str,
    tenant_id: str,
    embed_model: str,
    query_vector: list[float],
    limit: int,
) -> Sequence[Row[Any]]:
    """Dense ANN search over an workspace's chunk embeddings (cosine distance, best first).

    Orders by `embedding::halfvec(dim) <=> q::halfvec(dim)` — the exact expression
    the v1.1.0 `ix_document_chunks_embedding_hnsw` index is built on — so the HNSW
    index is used instead of an exact sequential scan. `hnsw.ef_search` is raised
    to cover the candidate pool (`limit`) so ANN recall is not truncated below it.
    Scope is the team workspace so members share one knowledge base.
    """
    dim = get_settings().embedding_dim
    vec_literal = "[" + ",".join(repr(float(value)) for value in query_vector) + "]"
    await session.execute(text("SET LOCAL hnsw.iterative_scan = strict_order"))
    await session.execute(text(f"SET LOCAL hnsw.ef_search = {max(limit * 4, 100)}"))
    stmt = text(
        f"\n        SELECT id, document_id, chunk_index, content, contextualized_content,\n               embedding::halfvec({dim}) <=> (:q)::halfvec({dim}) AS distance\n        FROM document_chunks\n        WHERE tenant_id = :tenant AND workspace_id = :workspace\n          AND embed_model = :embed_model AND embedding IS NOT NULL\n        ORDER BY embedding::halfvec({dim}) <=> (:q)::halfvec({dim})\n        LIMIT :lim\n        "
    )
    result = await session.execute(
        stmt,
        {
            "q": vec_literal,
            "tenant": tenant_id,
            "workspace": workspace_id,
            "embed_model": embed_model,
            "lim": limit,
        },
    )
    return result.all()


async def sparse_search(
    session: AsyncSession, *, workspace_id: str, tenant_id: str, query: str, limit: int
) -> Sequence[Row[Any]]:
    """Lexical search via pg_trgm word-similarity (CJK-friendly, best first).

    Replaces the old `to_tsvector('simple', ...)` path: the `simple` FTS config
    does not segment Chinese, so sparse recall was dead for CJK queries.
    `word_similarity(query, content)` scores the query against its best-matching
    span in each raw or contextualized chunk over character trigrams. The
    word-similarity threshold is lowered so this stays a high-recall candidate
    branch; RRF fusion + rerank restore precision.
    Scope is the team workspace so members share one knowledge base.
    """
    await session.execute(text("SET LOCAL pg_trgm.word_similarity_threshold = 0.2"))
    stmt = text(
        "\n        SELECT id, document_id, chunk_index, content, contextualized_content,\n               GREATEST(\n                   word_similarity(:q, content),\n                   COALESCE(word_similarity(:q, contextualized_content), 0)\n               ) AS score\n        FROM document_chunks\n        WHERE tenant_id = :tenant AND workspace_id = :workspace\n          AND ((:q) <% content OR (:q) <% contextualized_content)\n        ORDER BY score DESC\n        LIMIT :lim\n        "
    )
    result = await session.execute(stmt, {"q": query, "tenant": tenant_id, "workspace": workspace_id, "lim": limit})
    return result.all()
