# Cross-service and cross-stack contracts

This directory owns wire contracts between backend services and between backend
and frontend: generated OpenAPI artifacts, hand-authored Proto/events, streamed
protocol decisions, Desktop capabilities and their generators. Shared
implementations belong in declared libraries; services never share source.

## Contract rules

- Edit `openapi/admin-server.json` directly for the design-first Admin HTTP API.
  Other OpenAPI documents are exported from the producing service. Run root
  `just sync` to regenerate server and client artifacts.
- Proto is hand-authored source managed by Buf. Edit versioned packages, run Buf lint
  and format checks, then regenerate all language bindings with root
  `just gen-proto`. Consumers keep generated
  adapters at their owning infrastructure boundary unless a proven shared package
  has multiple consumers.
- New event contracts use versioned filenames under `events/` and are linked from
  the owning service specification.
- Change the producer and consumers together. Remove superseded definitions and
  bindings. Review REST changes with `just openapi-changes <base>`.

## Streaming UIMessage contract

Before adding a Chat custom `data-*` part or SSE/`onData` field, read
[`streaming/chat-uimessage-stream.md`](streaming/chat-uimessage-stream.md).

- Prefer official AI SDK `text`, `reasoning`, `tool-*`, `file`, `source-*` and
  message metadata parts. A custom part duplicating an official primitive is a bug.
- Register every custom part in the streamed contract and runtime schema under
  `streaming/chat-ui.ts`; regenerate both consumers with `just sync`.
- Do not copy native AI SDK types or introduce a parallel client merge protocol.

## Verification

For REST changes, regenerate with `just sync` and verify producer plus consumers.
For Proto, run Buf lint and format checks and affected server/client tests. For
events and streams, verify schema validation, producer mapping, consumer behavior
and failure/unknown-version handling. `just sync-check` must reject drift.
