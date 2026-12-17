"""FastAPI app entry."""

import asyncio
import logging
from collections.abc import AsyncIterator
from contextlib import AsyncExitStack, asynccontextmanager
from functools import partial

from api.http.routes import (
    documents,
    health,
    ingest,
)
from api.mcp.server import create_mcp
from application.document_processing import build_processing
from application.documents import WorkspaceDocuments
from application.ingest import Ingest
from application.processing_ports import Processing
from application.retrieval import retrieve
from config import get_settings
from fastapi import FastAPI
from infrastructure import contextual, embed_client
from infrastructure.ai_gateway_client import close_ai_gateway_client, get_ai_gateway_client
from infrastructure.convert import ConvertService
from infrastructure.persistence.database import close_db
from infrastructure.persistence.processing import document_lock
from infrastructure.persistence.search import SearchStore
from infrastructure.persistence.workspace_documents import ping, transaction
from infrastructure.storage_client import close_storage_client, get_storage_client
from knowledge_kernel.errors import register_exception_handlers
from knowledge_kernel.logging import RequestLoggingMiddleware, configure_logging
from knowledge_kernel.observability import configure_opentelemetry
from knowledge_kernel.openapi import operation_id_from_route_name
from knowledge_kernel.tracing import TraceIDMiddleware
from mcp.server.fastmcp import FastMCP

from bootstrap.claim_relay import run_asset_claim_relay

logger = logging.getLogger("knowledge.main")


@asynccontextmanager
async def lifespan(knowledge_mcp: FastMCP, _app: FastAPI) -> AsyncIterator[None]:
    async with AsyncExitStack() as resources:
        resources.push_async_callback(close_db)
        resources.push_async_callback(close_ai_gateway_client)
        resources.push_async_callback(close_storage_client)
        await resources.enter_async_context(knowledge_mcp.session_manager.run())
        stop = asyncio.Event()
        async with asyncio.TaskGroup() as workers:
            workers.create_task(run_asset_claim_relay(stop), name="asset-claim-relay")
            try:
                yield
            finally:
                stop.set()


def create_app() -> FastAPI:
    configure_logging("knowledge")
    configure_opentelemetry("knowledge")
    settings = get_settings()
    knowledge_mcp, knowledge_mcp_app = create_mcp(partial(retrieve, SearchStore(), get_ai_gateway_client, embed_client))
    app = FastAPI(
        title="Knowledge Service",
        version="0.1.0",
        description="Knowledge base: document parsing, indexing, and RAG",
        lifespan=partial(lifespan, knowledge_mcp),
        generate_unique_id_function=operation_id_from_route_name,
        # Swagger/OpenAPI HTTP routes are docs UI only — `gen-openapi` calls
        # app.openapi() in-process, so hiding these in prod doesn't affect codegen.
        docs_url=None if settings.is_production else "/docs",
        redoc_url=None if settings.is_production else "/redoc",
        openapi_url=None if settings.is_production else "/openapi.json",
    )
    register_exception_handlers(app)
    app.add_middleware(RequestLoggingMiddleware)
    app.add_middleware(TraceIDMiddleware)
    app.include_router(health.routes(ping))
    process = build_processing(
        Processing(
            settings=settings,
            lock=document_lock,
            storage=get_storage_client,
            providers=get_ai_gateway_client,
            embeddings=embed_client,
            context=contextual,
            converter=ConvertService(),
        )
    )
    app.include_router(ingest.routes(Ingest(settings, transaction, get_storage_client, process)))
    app.include_router(documents.routes(WorkspaceDocuments(transaction, get_storage_client, process)))
    # Keep product routes before the catch-all mount. The host lifespan owns the
    # mounted MCP session manager per the official Python SDK contract.
    app.mount("/", knowledge_mcp_app)
    return app
