"""Hybrid RAG retrieval: dense (pgvector) + sparse (BM25/tsvector) fused with
Reciprocal Rank Fusion, then an optional cross-encoder rerank.

Degrades gracefully: no embedding provider -> sparse-only; no rerank provider or
a rerank error -> RRF order. All results are scoped to the caller's team workspace
(ACL), and every chunk carries its source document for citation.
"""

from __future__ import annotations

import logging
from collections.abc import Callable, Sequence
from dataclasses import dataclass, replace
from typing import Protocol

from config import get_settings

from application.contracts.retrieval import RetrievedChunk, RetrieveResult
from application.model_ports import ProviderDirectory, ProviderNotConfiguredError, SearchModels

logger = logging.getLogger("knowledge.retrieval")


@dataclass
class _Candidate:
    chunk_id: str
    document_id: str
    chunk_index: int
    content: str
    retrieval_content: str
    score: float


def _rrf_fuse(dense: list[_Candidate], sparse: list[_Candidate], *, k: int) -> list[_Candidate]:
    """Reciprocal Rank Fusion (k=60 default). Rank-based, no score calibration."""
    scores: dict[str, float] = {}
    by_id: dict[str, _Candidate] = {}
    for ranked in (dense, sparse):
        for rank, candidate in enumerate(ranked):
            scores[candidate.chunk_id] = scores.get(candidate.chunk_id, 0.0) + 1.0 / (k + rank + 1)
            by_id.setdefault(candidate.chunk_id, candidate)
    fused = [
        _Candidate(
            chunk_id=cid,
            document_id=by_id[cid].document_id,
            chunk_index=by_id[cid].chunk_index,
            content=by_id[cid].content,
            retrieval_content=by_id[cid].retrieval_content,
            score=score,
        )
        for cid, score in scores.items()
    ]
    fused.sort(key=lambda item: item.score, reverse=True)
    return fused


class Hit(Protocol):
    id: str
    document_id: str
    chunk_index: int
    content: str
    contextualized_content: str | None


class DenseHit(Hit, Protocol):
    distance: float


class SparseHit(Hit, Protocol):
    score: float


class SearchStore(Protocol):
    async def dense_search(
        self, *, workspace_id: str, tenant_id: str, embed_model: str, query_vector: list[float], limit: int
    ) -> Sequence[DenseHit]: ...
    async def sparse_search(
        self, *, workspace_id: str, tenant_id: str, query: str, limit: int
    ) -> Sequence[SparseHit]: ...
    async def get_documents_meta(
        self, ids: list[str], *, workspace_id: str, tenant_id: str
    ) -> dict[str, tuple[str, str, str]]: ...


async def retrieve(
    store: SearchStore,
    providers: Callable[[], ProviderDirectory],
    models: SearchModels,
    *,
    user_id: str,
    workspace_id: str,
    tenant_id: str,
    query: str,
    top_k: int | None = None,
) -> RetrieveResult:
    """Hybrid retrieval over the team workspace's knowledge base.

    Both the chunk ACL scope and the embedding/rerank provider are resolved by
    ``workspace_id`` — model providers are team-shared, so the whole team retrieves
    against the same embedding space. If the team has no embedding provider,
    dense degrades to sparse-only.
    """
    settings = get_settings()
    top_k = top_k or settings.retrieval_top_k
    candidate_k = settings.retrieval_candidate_k
    note: str | None = None
    dense: list[_Candidate] = []
    try:
        embed_provider = await providers().get_provider_by_kind(
            user_id=user_id, workspace_id=workspace_id, tenant_id=tenant_id, kind="embedding"
        )
        query_vector = (await models.embed_texts([query], provider=embed_provider))[0]
        dense_rows = await store.dense_search(
            workspace_id=workspace_id,
            tenant_id=tenant_id,
            embed_model=embed_provider.model,
            query_vector=query_vector,
            limit=candidate_k,
        )
        dense = [
            _Candidate(
                row.id,
                row.document_id,
                row.chunk_index,
                row.content,
                row.contextualized_content or row.content,
                1.0 - float(row.distance),
            )
            for row in dense_rows
        ]
    except ProviderNotConfiguredError:
        note = "no embedding provider configured; sparse-only retrieval"
    except Exception as exc:
        logger.warning("dense retrieval failed: %s", exc)
        note = "dense retrieval unavailable; sparse-only retrieval"
    sparse_rows = await store.sparse_search(
        workspace_id=workspace_id, tenant_id=tenant_id, query=query, limit=candidate_k
    )
    sparse = [
        _Candidate(
            row.id,
            row.document_id,
            row.chunk_index,
            row.content,
            row.contextualized_content or row.content,
            float(row.score),
        )
        for row in sparse_rows
    ]
    fused = _rrf_fuse(dense, sparse, k=settings.rrf_k)[:candidate_k]
    if not fused:
        return RetrieveResult(query=query, chunks=[], note=note or "no matching content")
    ordered = fused
    if settings.rerank_enabled and len(fused) > 1:
        try:
            rerank_provider = await providers().get_provider_by_kind(
                user_id=user_id, workspace_id=workspace_id, tenant_id=tenant_id, kind="rerank"
            )
            ranking = await models.rerank(
                query, [c.retrieval_content for c in fused], provider=rerank_provider, top_n=top_k
            )
            if ranking:
                seen: set[int] = set()
                reranked: list[_Candidate] = []
                for index, score in ranking:
                    if index < 0 or index >= len(fused) or index in seen:
                        continue
                    seen.add(index)
                    reranked.append(replace(fused[index], score=score))
                ordered = reranked + [candidate for index, candidate in enumerate(fused) if index not in seen]
        except ProviderNotConfiguredError:
            pass
        except Exception as exc:
            logger.warning("rerank failed; using RRF order: %s", exc)
    top = ordered[:top_k]
    meta = await store.get_documents_meta([c.document_id for c in top], workspace_id=workspace_id, tenant_id=tenant_id)
    chunks = [
        RetrievedChunk(
            document_id=c.document_id,
            chunk_index=c.chunk_index,
            content=c.content,
            score=round(c.score, 6),
            title=meta.get(c.document_id, ("", "", "application/octet-stream"))[0],
            filename=meta.get(c.document_id, ("", "", "application/octet-stream"))[1],
            media_type=meta.get(c.document_id, ("", "", "application/octet-stream"))[2],
        )
        for c in top
    ]
    return RetrieveResult(query=query, chunks=chunks, note=note)
