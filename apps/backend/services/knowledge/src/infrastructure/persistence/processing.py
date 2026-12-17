import hashlib
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import datetime
from typing import Any

from application.contracts.document import Document
from application.processing_ports import ProcessingStore, ProcessingTransaction
from domain.indexing import PendingChunk
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from infrastructure.persistence.database import get_engine, write_tx
from infrastructure.persistence.document_projection import document_to_schema
from infrastructure.persistence.models.document import DocumentRow
from infrastructure.persistence.repositories import chunks, documents


@asynccontextmanager
async def document_lock(kind: str, document_id: str) -> AsyncIterator[ProcessingTransaction]:
    digest = hashlib.blake2b(f"{kind}:{document_id}".encode(), digest_size=8).digest()
    key = int.from_bytes(digest, "big", signed=True)
    async with get_engine().connect() as connection:
        try:
            await connection.execute(text("SELECT pg_advisory_lock(:k)"), {"k": key})
            await connection.commit()

            # Reuse the lock holder. A saturated pool cannot supply a second
            # connection to each document that already holds one.
            @asynccontextmanager
            async def transaction() -> AsyncIterator[ProcessingStore]:
                async with AsyncSession(bind=connection, expire_on_commit=False) as session, write_tx(session):
                    yield ProcessingRepository(session)

            yield transaction
        finally:
            try:
                await connection.execute(text("SELECT pg_advisory_unlock(:k)"), {"k": key})
                await connection.commit()
            except BaseException:
                await connection.invalidate()
                raise


class ProcessingRepository:
    def __init__(self, session: AsyncSession) -> None:
        self.session = session

    async def load(self, document_id: str) -> Document | None:
        row = await self.session.scalar(select(DocumentRow).where(DocumentRow.id == document_id).with_for_update())
        return document_to_schema(row, include_content=True) if row else None

    async def converted_cache(self, doc: Document) -> str | None:
        if not doc.source_sha256:
            return None
        return await documents.find_converted_cache(
            self.session,
            source_sha256=doc.source_sha256,
            workspace_id=doc.workspace_id,
            tenant_id=doc.tenant_id,
            user_id=doc.user_id,
            exclude_document_id=doc.id,
        )

    async def set_ingest_status(self, doc: Document, status: str, error: str | None = None) -> None:
        await documents.set_ingest_status(
            self.session, doc.id, status=status, progress=doc.ingest_progress, error=error
        )

    async def apply_conversion(self, doc: Document, values: dict[str, Any]) -> bool:
        return await documents.apply_conversion_if_unchanged(
            self.session, doc.id, values, expected_updated_at=datetime.fromisoformat(doc.updated_at)
        )

    async def set_index_status(self, document_id: str, status: str, error: str | None = None) -> None:
        await documents.set_index_status(self.session, document_id, status=status, error=error)

    async def replace_chunks(self, document_id: str, rows: list[PendingChunk]) -> None:
        await chunks.delete_document_chunks(self.session, document_id)
        await chunks.insert_chunks(self.session, rows)
