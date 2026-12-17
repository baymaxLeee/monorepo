from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from knowledge_kernel.errors import ForbiddenError, NotFoundError

from application.auth import AuthContext
from application.documents import DeletionTarget, WorkspaceDocuments

user = AuthContext("user", "name", "email", "workspace", "tenant")


def application(store, client, events):
    @asynccontextmanager
    async def transaction(actor):
        assert actor == user
        events.append("start")
        try:
            yield store
        except Exception:
            events.append("rollback")
            raise
        else:
            events.append("commit")

    return WorkspaceDocuments(transaction, lambda: client, AsyncMock())


async def test_owner_authorization_precedes_storage_signing():
    store = AsyncMock()
    store.find.return_value = None
    client = AsyncMock()
    events = []
    documents = application(store, client, events)
    with pytest.raises(NotFoundError):
        await documents.delivery(user, "document")
    client.mint_delivery.assert_not_awaited()
    store.find.return_value = SimpleNamespace(document=SimpleNamespace(asset_id="asset", source_revision_id="revision"))
    await documents.delivery(user, "document")
    client.mint_delivery.assert_awaited_once_with(asset_id="asset", revision_id="revision")
    assert events == ["start", "commit", "start", "commit"]


@pytest.mark.parametrize("missing", [True, False])
async def test_whole_batch_is_authorized_before_release(missing):
    store = AsyncMock()
    targets = [DeletionTarget("a", "user", True)]
    if not missing:
        targets.append(DeletionTarget("b", "other", True))
    store.lock.return_value = targets
    events = []
    with pytest.raises(ForbiddenError):
        await application(store, None, events).delete_many(user, ["b", "a", "a"])
    store.lock.assert_awaited_once_with(["a", "b"])
    store.release.assert_not_awaited()
    store.delete.assert_not_awaited()
    assert events == ["start", "rollback"]


async def test_bulk_releases_only_assets_once_and_single_missing_is_not_found():
    store = AsyncMock()
    store.lock.return_value = [DeletionTarget("a", "user", True), DeletionTarget("b", "user", False)]
    events = []
    documents = application(store, None, events)
    assert await documents.delete_many(user, ["b", "a", "b"]) == 2
    store.release.assert_awaited_once_with(["a"])
    store.delete.assert_awaited_once_with(["a", "b"])
    store.lock.return_value = []
    with pytest.raises(NotFoundError):
        await documents.delete(user, "b")
    assert events == ["start", "commit", "start", "rollback"]


async def test_failed_delete_rolls_back_release():
    store = AsyncMock()
    store.lock.return_value = [DeletionTarget("a", "user", True)]
    store.delete.side_effect = RuntimeError("delete failed")
    events = []
    with pytest.raises(RuntimeError):
        await application(store, None, events).delete(user, "a")
    store.release.assert_awaited_once_with(["a"])
    assert events == ["start", "rollback"]
