from dataclasses import dataclass
from typing import Protocol

from knowledge_kernel.errors import BaseError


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


class ProviderDirectory(Protocol):
    async def get_provider_by_kind(
        self, *, user_id: str, workspace_id: str, tenant_id: str, kind: str
    ) -> ProviderSnapshot: ...


class ProcessingProviders(ProviderDirectory, Protocol):
    async def get_provider(
        self, *, user_id: str, workspace_id: str, tenant_id: str, provider_id: str | None = None
    ) -> ProviderSnapshot: ...


class TextEmbeddings(Protocol):
    async def embed_texts(self, texts: list[str], *, provider: ProviderSnapshot) -> list[list[float]]: ...


class SearchModels(TextEmbeddings, Protocol):
    async def rerank(
        self, query: str, documents: list[str], *, provider: ProviderSnapshot, top_n: int
    ) -> list[tuple[int, float]]: ...


class IndexEmbeddings(TextEmbeddings, Protocol):
    def is_multimodal_embedding_model(self, model: str) -> bool: ...
    async def embed_image(self, image_url: str, *, provider: ProviderSnapshot) -> list[float]: ...


class Contextualizer(Protocol):
    async def contextualize_chunks(
        self, chunks: list[str], *, document_text: str, provider: ProviderSnapshot
    ) -> list[str | None]: ...


class Converter(Protocol):
    async def convert(
        self, *, filename: str, mime_type: str, content: bytes, provider: ProviderSnapshot | None = None
    ) -> str: ...
