from collections.abc import Sequence
from typing import cast

from application.retrieval import DenseHit, SparseHit

from infrastructure.persistence.database import get_session_factory
from infrastructure.persistence.repositories import chunks, documents


class SearchStore:
    async def dense_search(
        self, *, workspace_id: str, tenant_id: str, embed_model: str, query_vector: list[float], limit: int
    ) -> Sequence[DenseHit]:
        async with get_session_factory()() as session:
            rows = await chunks.dense_search(
                session,
                workspace_id=workspace_id,
                tenant_id=tenant_id,
                embed_model=embed_model,
                query_vector=query_vector,
                limit=limit,
            )
            return cast(Sequence[DenseHit], rows)

    async def sparse_search(self, *, workspace_id: str, tenant_id: str, query: str, limit: int) -> Sequence[SparseHit]:
        async with get_session_factory()() as session:
            rows = await chunks.sparse_search(
                session, workspace_id=workspace_id, tenant_id=tenant_id, query=query, limit=limit
            )
            return cast(Sequence[SparseHit], rows)

    async def get_documents_meta(
        self, ids: list[str], *, workspace_id: str, tenant_id: str
    ) -> dict[str, tuple[str, str, str]]:
        async with get_session_factory()() as session:
            return await documents.get_documents_meta(session, ids, workspace_id=workspace_id, tenant_id=tenant_id)
