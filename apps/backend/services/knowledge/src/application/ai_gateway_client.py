"""Typed AI Gateway client for short-lived provider capabilities."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from typing import Any

import ai_gateway.v1.ai_gateway_pb2 as ai_gateway_pb2
import ai_gateway.v1.ai_gateway_pb2_grpc as ai_gateway_pb2_grpc
import common.v1.context_pb2 as context_pb2
import grpc
from bootstrap.config import Settings, get_settings
from cachetools import TTLCache
from inner_api.transport import CallOptions, InnerApiCaller
from knowledge_kernel.errors import BaseError
from knowledge_kernel.tracing import propagation_headers


class ProviderNotConfiguredError(BaseError):
    status_code = 412
    code = "provider_not_configured"


class AIGatewayUnavailableError(BaseError):
    status_code = 502
    code = "ai_gateway_unavailable"


@dataclass(frozen=True)
class ProviderSnapshot:
    id: str
    user_id: str
    model: str
    base_url: str
    access_token: str
    is_default: bool
    is_enabled: bool
    supports_image_input: bool = False


_KINDS = {
    "chat": ai_gateway_pb2.PROVIDER_KIND_CHAT,
    "image": ai_gateway_pb2.PROVIDER_KIND_IMAGE,
    "video": ai_gateway_pb2.PROVIDER_KIND_VIDEO,
    "embedding": ai_gateway_pb2.PROVIDER_KIND_EMBEDDING,
    "rerank": ai_gateway_pb2.PROVIDER_KIND_RERANK,
}


class AIGatewayClient:
    def __init__(self, settings: Settings | None = None) -> None:
        self._settings = settings or get_settings()
        self._channel = grpc.aio.insecure_channel(self._settings.ai_gateway_rpc_target)
        self._client = ai_gateway_pb2_grpc.CapabilityServiceStub(self._channel)
        self._caller = InnerApiCaller("knowledge", self._settings.internal_api_token)
        self._cache: TTLCache[tuple[str, ...], ProviderSnapshot] = TTLCache(maxsize=512, ttl=300.0)
        self._cache_lock = asyncio.Lock()

    async def aclose(self) -> None:
        await self._channel.close()

    async def get_provider(
        self, *, user_id: str, workspace_id: str, tenant_id: str, provider_id: str | None = None
    ) -> ProviderSnapshot:
        return await self._get(
            user_id=user_id,
            workspace_id=workspace_id,
            tenant_id=tenant_id,
            provider_id=provider_id,
            kind="chat" if provider_id is None else None,
        )

    async def get_provider_by_kind(
        self, *, user_id: str, workspace_id: str, tenant_id: str, kind: str
    ) -> ProviderSnapshot:
        if kind not in _KINDS:
            raise ProviderNotConfiguredError(f"unsupported provider kind: {kind}")
        return await self._get(
            user_id=user_id, workspace_id=workspace_id, tenant_id=tenant_id, provider_id=None, kind=kind
        )

    async def _get(
        self,
        *,
        user_id: str,
        workspace_id: str,
        tenant_id: str,
        provider_id: str | None,
        kind: str | None,
    ) -> ProviderSnapshot:
        if not user_id:
            raise ProviderNotConfiguredError("provider capability requires user attribution")
        cache_key = (user_id, tenant_id, workspace_id, provider_id or "", kind or "")
        if (cached := self._cache.get(cache_key)) is not None:
            return cached
        async with self._cache_lock:
            if (cached := self._cache.get(cache_key)) is not None:
                return cached
            request = ai_gateway_pb2.IssueProviderCapabilityRequest(
                actor=context_pb2.ActorContext(user_id=user_id, tenant_id=tenant_id, workspace_id=workspace_id),
                product_key="knowledge",
            )
            if provider_id:
                request.provider_id = provider_id
            elif kind:
                request.kind = _KINDS[kind]
            response = await self._request(self._client.IssueProviderCapability(request, **self._call_options()))
            snapshot = self._snapshot(response.provider, user_id)
            self._cache[cache_key] = snapshot
            return snapshot

    async def _request(self, request: Any) -> Any:
        try:
            return await request
        except grpc.aio.AioRpcError as exc:
            if exc.code() is grpc.StatusCode.NOT_FOUND:
                raise ProviderNotConfiguredError("no model provider configured") from exc
            raise AIGatewayUnavailableError(f"AI Gateway RPC failed: {exc.code().name}") from exc

    def _call_options(self) -> CallOptions:
        return self._caller.options(propagation_headers())

    @staticmethod
    def _snapshot(data: ai_gateway_pb2.ProviderCapability, user_id: str) -> ProviderSnapshot:
        return ProviderSnapshot(
            id=data.id,
            user_id=user_id,
            model=data.model,
            base_url=data.gateway_base_url,
            access_token=data.access_token,
            is_default=data.is_default,
            is_enabled=data.is_enabled,
            supports_image_input=data.supports_image_input,
        )


_client: AIGatewayClient | None = None


def get_ai_gateway_client() -> AIGatewayClient:
    global _client
    if _client is None:
        _client = AIGatewayClient()
    return _client


async def close_ai_gateway_client() -> None:
    global _client
    if _client is not None:
        await _client.aclose()
        _client = None
