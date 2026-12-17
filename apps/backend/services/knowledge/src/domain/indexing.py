from dataclasses import dataclass
from datetime import datetime
from typing import Literal

IndexOutcome = Literal["indexed", "skipped", "failed"]


@dataclass(frozen=True)
class IndexResult:
    status: IndexOutcome
    indexed: int = 0
    reason: str | None = None


@dataclass(frozen=True)
class PendingChunk:
    document_id: str
    user_id: str
    workspace_id: str | None
    tenant_id: str | None
    chunk_index: int
    content: str
    contextualized_content: str | None
    embedding: list[float] | None
    token_count: int
    embed_model: str | None
    created_at: datetime
