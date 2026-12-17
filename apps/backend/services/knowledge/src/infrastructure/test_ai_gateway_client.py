from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

import ai_gateway.v1.ai_gateway_pb2 as ai_gateway_pb2
import ai_gateway.v1.ai_gateway_pb2_grpc as ai_gateway_pb2_grpc
import grpc
import pytest
from application.model_ports import ProviderNotConfiguredError
from config import Settings

from infrastructure.ai_gateway_client import AIGatewayClient


class CapabilityService(ai_gateway_pb2_grpc.CapabilityServiceServicer):
    def __init__(self, *, missing: bool = False) -> None:
        self.missing = missing
        self.metadata: dict[str, str] = {}

    async def IssueProviderCapability(self, request, context):  # type: ignore[no-untyped-def]
        self.metadata = dict(context.invocation_metadata())
        if self.missing:
            await context.abort(grpc.StatusCode.NOT_FOUND, "provider not found")
        return ai_gateway_pb2.IssueProviderCapabilityResponse(
            provider=ai_gateway_pb2.ProviderCapability(
                id=request.provider_id,
                model="vision-model",
                provider_kind=ai_gateway_pb2.PROVIDER_KIND_CHAT,
                gateway_base_url="http://ai-gateway:8017/v1",
                access_token="grant",
                context_window=128000,
                max_output_tokens=4096,
                supports_image_input=True,
                is_default=True,
                is_enabled=True,
            )
        )

    async def ListProviderCapabilities(self, request, context):  # type: ignore[no-untyped-def]
        await context.abort(grpc.StatusCode.UNIMPLEMENTED, "not used by this test")

    async def ResolveToolGrant(self, request, context):  # type: ignore[no-untyped-def]
        await context.abort(grpc.StatusCode.PERMISSION_DENIED, "tool grants are private to Tools")

    async def ListProviderCatalog(self, request, context):  # type: ignore[no-untyped-def]
        await context.abort(grpc.StatusCode.UNIMPLEMENTED, "not used by this test")


@asynccontextmanager
async def client_for(service: CapabilityService) -> AsyncIterator[AIGatewayClient]:
    server = grpc.aio.server()
    ai_gateway_pb2_grpc.add_CapabilityServiceServicer_to_server(service, server)
    port = server.add_insecure_port("127.0.0.1:0")
    await server.start()
    client = AIGatewayClient(Settings(ai_gateway_rpc_target=f"127.0.0.1:{port}"))
    try:
        yield client
    finally:
        await client.aclose()
        await server.stop(None)


@pytest.mark.asyncio
async def test_get_provider_uses_typed_rpc_and_maps_snapshot() -> None:
    service = CapabilityService()
    async with client_for(service) as client:
        provider = await client.get_provider(
            user_id="user-1", workspace_id="workspace-1", tenant_id="tenant-1", provider_id="provider-1"
        )
    assert provider.id == "provider-1"
    assert provider.access_token == "grant"
    assert provider.supports_image_input is True
    assert service.metadata["x-caller-service"] == "knowledge"


@pytest.mark.asyncio
async def test_missing_provider_preserves_domain_error() -> None:
    async with client_for(CapabilityService(missing=True)) as client:
        with pytest.raises(ProviderNotConfiguredError):
            await client.get_provider(
                user_id="user-1", workspace_id="workspace-1", tenant_id="tenant-1", provider_id="missing"
            )
