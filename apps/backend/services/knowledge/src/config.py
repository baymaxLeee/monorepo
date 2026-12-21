"""Service configuration."""

from functools import lru_cache
from typing import Literal
from urllib.parse import quote_plus

from pydantic import Field, computed_field, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

Environment = Literal["development", "staging", "single-vps", "production"]
_INSECURE_PASSWORDS: frozenset[str] = frozenset({"", "dev", "password", "admin", "workflow", "postgres", "knowledge"})


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

    environment: Environment = "development"
    port: int = 8010

    postgres_host: str = "localhost"
    postgres_port: int = 5432
    postgres_user: str = "knowledge"
    postgres_password: str = "knowledge"
    postgres_database: str = "knowledge"

    admin_rpc_target: str = "localhost:9001"
    ai_gateway_rpc_target: str = "localhost:9017"
    storage_rpc_target: str = "localhost:9013"
    knowledge_mcp_grant_key: str = "dev-knowledge-grant-key"
    internal_api_token: str = "dev-knowledge-internal-token"
    internal_service_tokens: dict[str, str] = Field(default_factory=lambda: {"runtime": "dev-runtime-internal-token"})
    mcp_allowed_hosts: list[str] = Field(
        default_factory=lambda: [
            "localhost",
            "localhost:*",
            "127.0.0.1",
            "127.0.0.1:*",
            "[::1]",
            "[::1]:*",
            "knowledge",
            "knowledge:*",
        ]
    )

    media_max_object_bytes: int = 512 * 1024 * 1024
    attachment_max_upload_bytes: int = 10 * 1024 * 1024
    converted_markdown_max_chars: int = Field(default=2_000_000, ge=100_000, le=10_000_000)
    attachment_vision_max_tokens: int = 1024
    ingest_max_parallel: int = Field(default=3, ge=1, le=32)
    ingest_max_files: int = Field(default=20, ge=1, le=100)
    ingest_max_batch_bytes: int = Field(default=30 * 1024 * 1024, gt=0)
    storage_claim_dispatch_interval_seconds: float = Field(default=5.0, ge=1.0, le=300.0)
    llm_timeout_seconds: float = 60.0

    embedding_dim: int = 2048
    chunk_max_tokens: int = 512
    chunk_overlap_tokens: int = 64
    contextual_retrieval_enabled: bool = True
    contextual_context_max_tokens: int = 128
    retrieval_candidate_k: int = 50
    retrieval_top_k: int = 8
    rrf_k: int = 60
    rerank_enabled: bool = True

    @computed_field  # type: ignore[prop-decorator]
    @property
    def database_url(self) -> str:
        user = quote_plus(self.postgres_user)
        password = quote_plus(self.postgres_password)
        return (
            f"postgresql+asyncpg://{user}:{password}@{self.postgres_host}:{self.postgres_port}/{self.postgres_database}"
        )

    @property
    def is_production(self) -> bool:
        return self.environment == "production"

    @property
    def runtime_caller_token(self) -> str:
        return self.internal_service_tokens["runtime"]

    @model_validator(mode="after")
    def _enforce_production_safety(self) -> Settings:
        missing: list[str] = []
        if self.ingest_max_batch_bytes < self.attachment_max_upload_bytes:
            raise ValueError("INGEST_MAX_BATCH_BYTES must be at least ATTACHMENT_MAX_UPLOAD_BYTES")
        if not self.mcp_allowed_hosts or any(not value.strip() for value in self.mcp_allowed_hosts):
            raise ValueError("MCP_ALLOWED_HOSTS must contain explicit non-empty hosts")
        runtime_token = self.internal_service_tokens.get("runtime")
        if set(self.internal_service_tokens) != {"runtime"} or not runtime_token:
            raise ValueError("INTERNAL_SERVICE_TOKENS must define exactly runtime")
        if not self.knowledge_mcp_grant_key.strip() or self.knowledge_mcp_grant_key in (
            runtime_token,
            self.internal_api_token,
        ):
            raise ValueError("KNOWLEDGE_MCP_GRANT_KEY must be a distinct resource credential")
        if self.environment != "development":
            if len(self.knowledge_mcp_grant_key) < 32 or self.knowledge_mcp_grant_key.startswith("dev-"):
                missing.append("KNOWLEDGE_MCP_GRANT_KEY")
            if self.postgres_password.strip().lower() in _INSECURE_PASSWORDS:
                missing.append("POSTGRES_PASSWORD")
            if self.postgres_host in {"localhost", "127.0.0.1"}:
                missing.append("POSTGRES_HOST")
            if len(runtime_token) < 32 or runtime_token.startswith("dev-"):
                missing.append("INTERNAL_SERVICE_TOKENS")
            if len(self.internal_api_token) < 32 or self.internal_api_token.startswith("dev-"):
                missing.append("INTERNAL_API_TOKEN")
        if missing:
            raise ValueError("deployed environment requires explicit values for: " + ", ".join(missing))
        return self


@lru_cache
def get_settings() -> Settings:
    return Settings()
