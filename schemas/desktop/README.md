# Local App Server and Electron contracts

[app-server.ts](app-server.ts) declares the private local connection protocol. Each connection starts with initialize, including protocol version, origin, bearer and expiry. The server verifies IAM membership before opening a partition. Authorize can renew the same identity. Disconnect releases this connection. Clients never send database paths or worker lifecycle commands.

Requests carry a UUID, a method and optional parameters. Responses correlate by UUID and carry either a result or an error. Notifications carry one LocalEvent. The Unix stream uses UTF-8 JSON records terminated by LF. An unterminated record at EOF cannot execute. Attachment bytes use base64 on this hop only. Product versions may differ. Increment `localProtocol` for incompatible method or payload changes. A mismatch rejects the new connection before IAM verification or partition access and leaves the running owner in place. Neither the client nor the server replays an unconfirmed mutation.

[bridge.ts](bridge.ts) owns shared session commands and event types plus the capability-only Electron preload interface. The renderer can use an approved directory picker, request a file reference, confirm removal or issue previews without gaining a raw local transport. The CLI uses the local client directly. Run `just sync` to generate bindings in `packages/runtime-local/contracts` and `@repo/shared/desktop`.

The local worker provides [bundled plugins](../../docs/ADR/agent-plugins.md) on every new turn. Clients can neither install plugins nor supply activations. The worker freezes the release set for recovery and only contacts the browser service on a tool call.

Messages use AI SDK UIMessage and UIMessageChunk. Register the listener before requesting a snapshot or sending a message. The segment holds coalesced chunks, transient status and nextIndex. Ignore earlier indices in the same segment. Recover a gap by taking a fresh snapshot. A null chunk closes this segment. A session-changed notification invites other viewers to attach to a new segment or reload history. Remove invalidates the session on other clients.

Stop requires the session ID and expectedTurnId. The worker rechecks it after admission completes. Interaction responses include the authorized root session, source session, interaction ID, subject revision, idempotency key and explicit answer. The source journal settles and wakes the operation. A session list page contains at most 50 rows, ordered by update time and ID.

The App Server owns worker replacement. Interrupted calls fail. A runtime-ready event tells connected clients to reload state after a worker reopens its partition. Losing the server connection requires a new handshake.

## Model transport

[inference.ts](inference.ts) owns the public model configuration and byte limits. `InferenceConfig` carries the public model binding, capabilities and reasoning settings. The shared runtime prepares system instructions once per Turn and refreshes the execution environment when settings change. The App Server fetches the binding from AI Gateway and supplies the quoted digest in `If-Match` on the stateless Responses request. The SDK runs in the partition worker. The host attaches platform credentials and reads the SSE transport on demand. Cancellation closes the upstream reader. Authentication and provider credentials never cross preload.

The serialized request limit is 28,027,563 UTF-8 bytes including encoded images, history, JSON and tools. The host measures the final body. AI Gateway also checks bodies without Content-Length and bounds SSE event data at 8 MiB. [Model events](../../docs/ADR/sandbox-execution-modes.md#本地推理与-provider-凭据), connection frames and UI messages have distinct consumers.

The local feedback methods read or mutate the partition database. Search and generation use Tools. The trusted host uploads selected references to the signed Storage destination.

A local size rejection or HTTP 413 maps to `model_request_too_large` with `reason: "context"`. It never retriggers an identical network request. Before semantic output, a main model step can recover once by compacting and projecting again. A failed approval review denies the pending action.

Input allows native text/reasoning, inline files, function tool definitions, function tool results and bounded generation options. It rejects arbitrary provider options, remote file URLs, hosted tools and remote response references. Output strips provider metadata, raw chunks and unrestricted diagnostic errors. Cancellation aborts the upstream request, including provider startup and late streams. Public gateway calls use a 60-second default; this stream has no total-duration timeout and retains the provider's operation-specific 120-second response-header limit. The relay maps only bounded transient reasons (`dns`, `timeout`, `connection_reset`, `incomplete_stream`, `provider_unavailable`) to a retryable error. The local shared Runtime model-step adapter may retry the current sample up to five times before semantic output. It uses bounded exponential backoff and requests a fresh accounting reservation with each new request ID. The relay sends quota refusals as terminal model errors with `reason: "quota"`, a specific code from [the inference schema](inference.ts), and a safe message. An explicit non-retryable provider rejection retains the HTTP status when available. The shared Runtime projects the committed outcome into [assistant metadata](../streaming/chat-uimessage-stream.md#1b-message-metadata-messagemetadata-message-level-not-a-part). Completed model steps, tool calls and side effects are never replayed. Protocol errors and non-transient HTTP failures fail immediately. The relay stores only request ID, scope, model, token reservation/charge and deadline.

REST descriptions are generated by Chat's OpenAPI exporter; the native provider and UI stream part types remain SDK-owned rather than copied into OpenAPI.

See [execution modes ADR](../../docs/ADR/sandbox-execution-modes.md) and [plugin lifecycle ADR](../../docs/ADR/agent-plugins.md), plus the [desktop operation / release TODO](../../apps/desktop/README.md).
