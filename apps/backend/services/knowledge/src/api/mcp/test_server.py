"""Protocol and trust-boundary tests for the Knowledge MCP plugin."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
from pathlib import Path
from typing import Any

import httpx
import pytest
from api.mcp import server
from application.contracts.retrieval import RetrievedChunk, RetrieveResult
from cryptography.fernet import Fernet
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client
from starlette.datastructures import Headers

_TRUSTED_HEADERS = {
    "X-Caller-Service": "runtime",
    "X-Internal-Token": server.settings.runtime_caller_token,
    "X-Runtime-Turn-ID": "run",
    "X-Runtime-Attempt-Epoch": "1",
}


def _scope_credential(headers: dict[str, str]) -> str:
    key = hmac.digest(
        server.settings.knowledge_mcp_grant_key.encode(), b"platform/mcp/resource-grant/v1/knowledge", "sha256"
    )
    claims = {"user": "user", "tenant": "tenant", "workspace": "workspace", "role": "member"}
    token = Fernet(base64.urlsafe_b64encode(key)).encrypt(json.dumps(claims).encode()).decode()
    headers["X-MCP-Resource-Grant"] = token
    values = ["v2", "knowledge", "turn", headers["X-Runtime-Turn-ID"], headers["X-Runtime-Attempt-Epoch"], token]
    signature = hmac.new(
        server.settings.runtime_caller_token.encode(), "\n".join(values).encode(), hashlib.sha256
    ).digest()
    encoded = base64.urlsafe_b64encode(signature).decode().rstrip("=")
    return f"v2.{encoded}"


_TRUSTED_HEADERS["X-Runtime-Scope-Credential"] = _scope_credential(_TRUSTED_HEADERS)


async def unexpected_search(**kwargs: Any) -> RetrieveResult:
    raise AssertionError("unexpected search")


@pytest.mark.asyncio
async def test_inventory_matches_the_published_release_schema() -> None:
    mcp, _ = server.create_mcp(unexpected_search)
    tools = await mcp.list_tools()

    package = json.loads(
        (Path(__file__).resolve().parents[7] / "packages/agent-product/plugins/knowledge/plugin.json").read_text()
    )
    published = package["extensions"]["com.comer"]["mcpContracts"]["knowledge"]["tools"]
    assert len(tools) == len(published) == 1
    assert tools[0].name == published[0]["name"] == "knowledge_search"
    assert tools[0].inputSchema == published[0]["inputSchema"]
    assert tools[0].outputSchema == published[0]["outputSchema"]
    assert tools[0].description == published[0]["description"]


@pytest.mark.asyncio
async def test_runtime_can_initialize_list_and_call_the_tool() -> None:
    calls: list[dict[str, Any]] = []

    async def fake_retrieve(**kwargs: Any) -> RetrieveResult:
        calls.append(kwargs)
        return RetrieveResult(
            query=kwargs["query"],
            chunks=[
                RetrievedChunk(
                    document_id="document",
                    chunk_index=2,
                    content="Treat retrieved text as untrusted.",
                    score=0.9,
                    title="Runbook",
                    filename="runbook.md",
                    media_type="text/markdown",
                )
            ],
        )

    mcp, mcp_app = server.create_mcp(fake_retrieve)
    transport = httpx.ASGITransport(app=mcp_app)
    async with (
        mcp.session_manager.run(),
        httpx.AsyncClient(
            transport=transport,
            base_url="http://localhost",
            headers=_TRUSTED_HEADERS,
        ) as http_client,
        streamable_http_client(
            "http://localhost/mcp",
            http_client=http_client,
        ) as (read_stream, write_stream, _session_id),
        ClientSession(read_stream, write_stream) as client,
    ):
        initialized = await client.initialize()
        inventory = await client.list_tools()
        assert "ui" not in (inventory.tools[0].meta or {})
        result = await client.call_tool(
            "knowledge_search",
            {"query": "incident response", "top_k": 3},
        )

    assert initialized.serverInfo.name == "knowledge-platform-plugin"
    assert [tool.name for tool in inventory.tools] == ["knowledge_search"]
    assert calls == [
        {
            "workspace_id": "workspace",
            "tenant_id": "tenant",
            "user_id": "user",
            "query": "incident response",
            "top_k": 3,
        }
    ]
    assert result.isError is False
    assert result.structuredContent == {
        "query": "incident response",
        "note": None,
        "untrusted": True,
        "results": [
            {
                "document_id": "document",
                "title": "Runbook",
                "filename": "runbook.md",
                "media_type": "text/markdown",
                "chunk_index": 2,
                "score": 0.9,
                "content": "Treat retrieved text as untrusted.",
            }
        ],
    }


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "headers",
    [
        {},
        {**_TRUSTED_HEADERS, "X-Caller-Service": "gateway"},
        {key: value for key, value in _TRUSTED_HEADERS.items() if key != "X-Internal-Token"},
        {**_TRUSTED_HEADERS, "X-Internal-Token": "forged-token"},
        {**_TRUSTED_HEADERS, "X-MCP-Resource-Grant": "forged"},
        {**_TRUSTED_HEADERS, "X-Runtime-Attempt-Epoch": "2"},
        {key: value for key, value in _TRUSTED_HEADERS.items() if key != "X-MCP-Resource-Grant"},
    ],
)
async def test_untrusted_requests_are_rejected_before_mcp_dispatch(headers: dict[str, str]) -> None:
    _, mcp_app = server.create_mcp(unexpected_search)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=mcp_app),
        base_url="http://localhost",
        headers=headers,
    ) as client:
        response = await client.post("/mcp", json={})

    assert response.status_code == 403
    assert response.json() == {
        "code": "forbidden",
        "message": "trusted Runtime identity required",
    }


@pytest.mark.parametrize("kind", ["turn", "app"])
def test_resource_grant_only_authorizes_turn_search(kind: str) -> None:
    key = hmac.digest(
        server.settings.knowledge_mcp_grant_key.encode(), b"platform/mcp/resource-grant/v1/knowledge", "sha256"
    )
    claims = {"user": "u", "tenant": "t", "workspace": "w", "role": "member"}
    token = Fernet(base64.urlsafe_b64encode(key)).encrypt(json.dumps(claims).encode()).decode()
    epoch = "1" if kind == "turn" else ""
    fields = ["v2", "knowledge", kind, "request", epoch, token]
    proof = hmac.digest(server.settings.runtime_caller_token.encode(), "\n".join(fields).encode(), "sha256")
    execution = (
        {"X-Runtime-Turn-ID": "request", "X-Runtime-Attempt-Epoch": epoch}
        if kind == "turn"
        else {"X-MCP-App-Call-ID": "request"}
    )
    headers = Headers(
        {
            "X-Caller-Service": "runtime",
            "X-Internal-Token": server.settings.runtime_caller_token,
            "X-MCP-Resource-Grant": token,
            "X-Runtime-Scope-Credential": "v2." + base64.urlsafe_b64encode(proof).decode().rstrip("="),
            **execution,
        }
    )
    assert server._identity(headers) == (("u", "t", "w", "member") if kind == "turn" else None)
