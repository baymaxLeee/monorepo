from collections.abc import Callable
from contextlib import AbstractAsyncContextManager
from dataclasses import dataclass
from typing import Any, Protocol

from domain.indexing import PendingChunk

from application.contracts.document import Document
from application.model_ports import Contextualizer, Converter, IndexEmbeddings, ProcessingProviders


class ProcessingSettings(Protocol):
    chunk_max_tokens: int
    chunk_overlap_tokens: int
    contextual_retrieval_enabled: bool
    embedding_dim: int
    attachment_max_upload_bytes: int
    llm_timeout_seconds: float


class AssetReader(Protocol):
    async def read(self, *, asset_id: str, revision_id: str, max_bytes: int) -> bytes: ...


class ProcessingStore(Protocol):
    async def load(self, document_id: str) -> Document | None: ...
    async def converted_cache(self, doc: Document) -> str | None: ...
    async def set_ingest_status(self, doc: Document, status: str, error: str | None = None) -> None: ...
    async def apply_conversion(self, doc: Document, values: dict[str, Any]) -> bool: ...
    async def set_index_status(self, document_id: str, status: str, error: str | None = None) -> None: ...
    async def replace_chunks(self, document_id: str, rows: list[PendingChunk]) -> None: ...


type ProcessingTransaction = Callable[[], AbstractAsyncContextManager[ProcessingStore]]


@dataclass(frozen=True)
class Processing:
    settings: ProcessingSettings
    lock: Callable[[str, str], AbstractAsyncContextManager[ProcessingTransaction]]
    storage: Callable[[], AssetReader]
    providers: Callable[[], ProcessingProviders]
    embeddings: IndexEmbeddings
    context: Contextualizer
    converter: Converter
