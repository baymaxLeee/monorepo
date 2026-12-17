import asyncio
import os
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest
from application.document_processing import build_processing
from application.model_ports import ProviderNotConfiguredError
from application.processing_ports import Processing
from config import get_settings
from sqlalchemy import text
from sqlalchemy.ext.asyncio import create_async_engine

from infrastructure.persistence import database, processing


@pytest.mark.skipif(os.getenv("KNOWLEDGE_POSTGRES_INTEGRATION") != "1", reason="requires migrated Knowledge database")
@pytest.mark.asyncio
async def test_indexers_share_one_pool_slot_and_release_the_lock_after_failure(monkeypatch: pytest.MonkeyPatch) -> None:
    engine = create_async_engine(get_settings().database_url, pool_size=1, max_overflow=0, pool_timeout=2)
    monkeypatch.setattr(database, "_engine", engine)
    monkeypatch.setattr(database, "_session_factory", None)
    document_id = uuid4().hex
    params = {"id": document_id}
    providers = Mock()
    providers.return_value.get_provider_by_kind = AsyncMock(side_effect=ProviderNotConfiguredError("no provider"))
    process = build_processing(
        Processing(
            settings=get_settings(),
            lock=processing.document_lock,
            storage=Mock(),
            providers=providers,
            embeddings=Mock(),
            context=Mock(),
            converter=Mock(),
        )
    )
    try:
        async with engine.begin() as conn:
            await conn.execute(
                text("""
                INSERT INTO documents(id,user_id,workspace_id,tenant_id,kind,title,filename,content_md,
                          created_at,updated_at,asset_id,source_revision_id,index_status)
                VALUES(:id,'owner','workspace','tenant','source','title','note.md','one note',
                       now(),now(),gen_random_uuid(),gen_random_uuid(),'pending')
            """),
                params,
            )

        async def fail_before_commit() -> None:
            async with processing.document_lock("index", document_id) as transaction, transaction() as store:
                await store.set_index_status(document_id, "indexed")
                raise RuntimeError("rollback")

        with pytest.raises(RuntimeError, match="rollback"):
            await fail_before_commit()
        results = await asyncio.gather(process(document_id), process(document_id))
        assert sorted(result.indexing for result in results) == ["already-indexed", "indexed"]
        providers.return_value.get_provider_by_kind.assert_awaited_once_with(
            user_id="owner", workspace_id="workspace", tenant_id="tenant", kind="embedding"
        )
        async with engine.connect() as conn:
            assert await conn.scalar(text("SELECT count(*) FROM document_chunks WHERE document_id=:id"), params) == 1
            assert (
                await conn.scalar(
                    text("SELECT count(*) FROM pg_locks WHERE pid=pg_backend_pid() AND locktype='advisory'")
                )
                == 0
            )
    finally:
        try:
            async with engine.begin() as conn:
                await conn.execute(text("DELETE FROM documents WHERE id=:id"), params)
        finally:
            await engine.dispose()
