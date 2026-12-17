"""Storage RPC adapter."""

from __future__ import annotations

from collections.abc import AsyncIterator
from datetime import UTC
from typing import Literal, cast

import grpc
import storage.v1.storage_pb2 as storage_pb2
import storage.v1.storage_pb2_grpc as storage_pb2_grpc
from application.contracts.storage import StorageDelivery, StorageRevision, StorageUploadSession
from config import Settings, get_settings
from inner_api.transport import CallOptions, InnerApiCaller
from knowledge_kernel.tracing import propagation_headers

from infrastructure.persistence.models.asset_claim_intent import AssetClaimIntentRow


class StorageClient:
    def __init__(self, settings: Settings | None = None) -> None:
        self._settings = settings or get_settings()
        self._channel = grpc.aio.insecure_channel(self._settings.storage_rpc_target)
        self._assets = storage_pb2_grpc.AssetServiceStub(self._channel)
        self._claims = storage_pb2_grpc.ClaimServiceStub(self._channel)
        self._uploads = storage_pb2_grpc.UploadSessionServiceStub(self._channel)
        self._delivery = storage_pb2_grpc.DeliveryServiceStub(self._channel)
        self._caller = InnerApiCaller("knowledge", self._settings.internal_api_token, 30.0)

    async def aclose(self) -> None:
        await self._channel.close()

    def _options(self, timeout: float = 30.0) -> CallOptions:
        return self._caller.options(propagation_headers(), timeout)

    async def mint_delivery(self, *, asset_id: str, revision_id: str) -> StorageDelivery:
        result = await self._delivery.MintCapabilities(
            storage_pb2.MintCapabilitiesRequest(
                items=[storage_pb2.DeliveryCapabilityItem(asset_id=asset_id, revision_id=revision_id)]
            ),
            **self._options(),
        )
        if len(result.items) != 1:
            raise RuntimeError("storage returned no delivery capability")
        value = result.items[0]
        return StorageDelivery(
            asset_id=value.asset_id,
            revision_id=value.revision_id,
            url=value.url,
            expires_at=value.expires_at.ToDatetime(tzinfo=UTC),
            filename=value.filename,
            media_type=value.media_type,
            size_bytes=value.size_bytes,
        )

    async def upload_text(
        self,
        *,
        filename: str,
        media_type: str,
        content: str,
        idempotency_key: str,
    ) -> StorageRevision:
        async def requests() -> AsyncIterator[storage_pb2.UploadRequest]:
            yield storage_pb2.UploadRequest(
                metadata=storage_pb2.UploadMetadata(
                    filename=filename,
                    media_type=media_type,
                    idempotency_key=idempotency_key,
                )
            )
            raw = content.encode("utf-8")
            for offset in range(0, len(raw), 64 * 1024):
                yield storage_pb2.UploadRequest(chunk=raw[offset : offset + 64 * 1024])

        response = await self._assets.Upload(requests(), **self._options(180.0))
        value = response.result
        return StorageRevision(
            asset_id=value.asset_id,
            revision_id=value.revision_id,
            filename=value.filename,
            media_type=value.media_type,
            size_bytes=value.size_bytes,
            sha256=value.sha256,
        )

    async def describe(self, *, asset_id: str, revision_id: str) -> StorageRevision:
        result = await self._assets.DescribeRevision(
            storage_pb2.DescribeRevisionRequest(asset_id=asset_id, revision_id=revision_id),
            **self._options(),
        )
        value = result.revision
        return StorageRevision(
            asset_id=value.asset_id,
            revision_id=value.revision_id,
            filename=value.filename,
            media_type=value.media_type,
            size_bytes=value.size_bytes,
            sha256=value.sha256,
        )

    async def create_upload_session(
        self,
        *,
        intent_id: str,
        filename: str,
        media_type: str,
        size_bytes: int,
    ) -> StorageUploadSession:
        result = await self._uploads.CreateUploadSession(
            storage_pb2.CreateUploadSessionRequest(
                intent_id=intent_id,
                filename=filename,
                media_type=media_type,
                size_bytes=size_bytes,
            ),
            **self._options(),
        )
        return self._upload_session(result.session)

    async def get_upload_session(
        self,
        *,
        upload_session_id: str,
    ) -> StorageUploadSession:
        result = await self._uploads.DescribeUploadSession(
            storage_pb2.DescribeUploadSessionRequest(upload_session_id=upload_session_id),
            **self._options(),
        )
        return self._upload_session(result.session)

    async def read(self, *, asset_id: str, revision_id: str, max_bytes: int) -> bytes:
        stream = self._assets.ReadContent(
            storage_pb2.ReadContentRequest(asset_id=asset_id, revision_id=revision_id),
            **self._options(180.0),
        )
        chunks: list[bytes] = []
        size = 0
        async for response in stream:
            if response.value.HasField("metadata") and response.value.metadata.size_bytes > max_bytes:
                raise ValueError("asset exceeds consumer byte limit")
            if response.value.HasField("chunk"):
                size += len(response.value.chunk)
                if size > max_bytes:
                    raise ValueError("asset exceeds consumer byte limit")
                chunks.append(response.value.chunk)
        return b"".join(chunks)

    async def deliver_claim(self, intent: AssetClaimIntentRow) -> None:
        if intent.desired_state == "released":
            await self._mutate_claim(
                True,
                owner_type=intent.owner_type,
                owner_id=intent.owner_id,
                slot=intent.slot,
                generation=intent.generation,
            )
            return
        if intent.revision_id is None:
            raise ValueError("active asset claim revision_id is required")
        await self._prepare_claim(
            owner_type=intent.owner_type,
            owner_id=intent.owner_id,
            slot=intent.slot,
            generation=intent.generation,
            asset_id=intent.asset_id,
            revision_id=intent.revision_id,
            kind=intent.kind,
        )
        await self._mutate_claim(
            False,
            owner_type=intent.owner_type,
            owner_id=intent.owner_id,
            slot=intent.slot,
            generation=intent.generation,
        )

    async def _prepare_claim(
        self,
        *,
        owner_type: str,
        owner_id: str,
        slot: str,
        generation: int,
        asset_id: str,
        revision_id: str,
        kind: str,
    ) -> None:
        kinds = {
            "strong": storage_pb2.CLAIM_KIND_STRONG,
            "snapshot": storage_pb2.CLAIM_KIND_SNAPSHOT,
            "lease": storage_pb2.CLAIM_KIND_LEASE,
            "weak": storage_pb2.CLAIM_KIND_WEAK,
        }
        await self._claims.PrepareClaim(
            storage_pb2.PrepareClaimRequest(
                owner_type=owner_type,
                owner_id=owner_id,
                slot=slot,
                generation=generation,
                asset_id=asset_id,
                revision_id=revision_id,
                kind=kinds[kind],
            ),
            **self._options(),
        )

    async def _mutate_claim(
        self,
        release: bool,
        *,
        owner_type: str,
        owner_id: str,
        slot: str,
        generation: int,
    ) -> None:
        if release:
            await self._claims.ReleaseClaim(
                storage_pb2.ReleaseClaimRequest(
                    owner_type=owner_type,
                    owner_id=owner_id,
                    slot=slot,
                    generation=generation,
                ),
                **self._options(),
            )
        else:
            await self._claims.ActivateClaim(
                storage_pb2.ActivateClaimRequest(
                    owner_type=owner_type,
                    owner_id=owner_id,
                    slot=slot,
                    generation=generation,
                ),
                **self._options(),
            )

    @staticmethod
    def _upload_session(value: storage_pb2.UploadSession) -> StorageUploadSession:
        states: dict[int, Literal["pending", "uploading", "completed", "failed", "aborted"]] = {
            storage_pb2.UPLOAD_SESSION_STATE_PENDING: "pending",
            storage_pb2.UPLOAD_SESSION_STATE_UPLOADING: "uploading",
            storage_pb2.UPLOAD_SESSION_STATE_COMPLETED: "completed",
            storage_pb2.UPLOAD_SESSION_STATE_FAILED: "failed",
            storage_pb2.UPLOAD_SESSION_STATE_ABORTED: "aborted",
        }
        return StorageUploadSession(
            upload_session_id=value.upload_session_id,
            intent_id=value.intent_id,
            state=cast(Literal["pending", "uploading", "completed", "failed", "aborted"], states[value.state]),
            filename=value.filename,
            media_type=value.media_type,
            size_bytes=value.size_bytes,
            expires_at=value.expires_at.ToDatetime(tzinfo=UTC),
            upload_url=value.upload_url,
            asset_id=value.asset_id if value.HasField("asset_id") else None,
            revision_id=value.revision_id if value.HasField("revision_id") else None,
        )


_client: StorageClient | None = None


def get_storage_client() -> StorageClient:
    global _client
    if _client is None:
        _client = StorageClient()
    return _client


async def close_storage_client() -> None:
    global _client
    if _client is not None:
        await _client.aclose()
        _client = None
