# Desktop contracts

`bridge.ts` defines the versioned, capability-only preload interface. `just sync`
generates the Electron and `@repo/runtime/desktop` consumers. Chat consumes these
capabilities from Electron's new-conversation editor, project groups in the shared Chat sidebar,
and the local-thread controller. The editor selects local/cloud execution and a natively
granted project. The sidebar groups local threads by workspace and links to the
shared Chat session surface. Page code never receives Node, IPC channels, arbitrary HTTP access, a provider secret or an
MCP endpoint/header/grant, or an arbitrary directory grant. The renderer can reuse projects from trusted local
thread history. Adding a project invokes native directory selection and records a
one-shot grant; local thread creation consumes that selected grant and never opens
the directory picker as a side effect of sending.

The native plugin picker installs a user-selected package into the authenticated scope. Listing and import return only a plugin ID and display name. Local thread creation marks personal activations with `origin: "local"`. Only platform activations cross the inference relay's plugin resolver.

Messages and chunks use official AI SDK `UIMessage` / `UIMessageChunk`. Bridge v10 accepts the same ordered text and inline image parts for new messages and active-Turn steering. For ordinary attachments the renderer passes
a selected `File` to `referenceFile`. The host returns a workspace-relative path for a
project file, or stores the selected bytes under a thread-private directory and returns
its read-only path. The journal records the path. Removing the thread deletes its copies.
Main and utility-process admission validate incoming payloads.
The native transport does not use cloud conversation APIs. It adds the registered transient
`data-model-retry`, `data-context-compaction` and `data-context-usage` parts for current-Turn runtime status; the parts never enter message history or model context. The recent list carries only ID, title, workspace and update time, with a descending timestamp/ID cursor. The journal serves 40 recent sessions or 5 per project. Project names are queried separately. Opening a thread starts at its selected leaf with up to 40 messages and a 1 MiB serialized-body target; an indivisible larger message occupies one page. The parent of the oldest item is the inclusive cursor. A stream segment starts from its original message page. Bridge v12 subscribes before taking a snapshot. The segment contains coalesced native chunks, the latest runtime indicators and the index of the next live event. Chat uses that index to join replay to the live stream even when many live deltas map to one replay chunk. A null chunk ends only the
subscription. send and Runtime Interaction settlement return the admitted segment ID after the listener is installed. Terminal segments are released. Stop is a separate command. Reload never re-executes tools; after
process loss the SQLite journal marks incomplete work interrupted.

If the Electron utility process exits unexpectedly, the trusted host starts one
replacement, reopens the same scoped journal, and emits `runtime-ready` after
recovery. The interrupted IPC call is rejected and is never replayed; consumers
reload authoritative thread state before accepting another action. A replacement
that also exits fails closed and requires an application restart.

`inference.ts` is the authoritative runtime validator for the separate
LanguageModelV4 inference relay. Desktop and Chat compile identical generated
validators. The native endpoints are IAM-scoped Chat `/local-inference/config`,
`/local-inference/plugins/resolve` and `/local-inference/stream`. Plugin resolve
accepts only activation IDs/bindings and returns a trusted Turn snapshot to the
utility process through Electron main; it never crosses preload. The stream is
NDJSON of official AI SDK provider parts; it is **not** a UIMessage stream. The
relay establishes the response with one synthetic `stream-start` before waiting
for provider headers, suppresses any duplicate provider start, and emits `ping`
about every 15 seconds while provider progress is silent. Runtime owns record framing and heartbeat emission. Each UTF-8 NDJSON record including its newline can occupy up to 8 MiB; cumulative stream length does not terminate a Turn. The local shared Runtime model-step adapter
converts this provider stream into the native UIMessage stream; the relay never owns Turn, Call or Interaction state.
Provider and MCP credentials remain outside the renderer.

Input allows native text/reasoning, inline files, function tool definitions,
function tool results and bounded generation options. It rejects arbitrary
provider options, remote file URLs, hosted tools and remote response references.
Output strips provider metadata, raw chunks and unrestricted diagnostic errors. Cancellation
aborts the upstream request, including provider startup and late streams. Public gateway calls use
a 60-second default; this stream has no total-duration timeout and retains the provider's
operation-specific 120-second response-header limit. The relay maps only bounded transient reasons (`dns`, `timeout`,
`connection_reset`, `incomplete_stream`, `provider_unavailable`) to a retryable error. The local
shared Runtime model-step adapter may retry the current sample up to five times before semantic output.
It uses bounded exponential backoff and requests a fresh accounting reservation with each new request ID.
Quota rejections are terminal and carry a safe user-facing message. Completed model steps, tool calls and side effects are
never replayed. Protocol errors and non-transient HTTP failures fail immediately. The relay stores
only request ID, scope, model, token reservation/charge and deadline.

REST descriptions are generated by Chat's OpenAPI exporter; the native provider
and UI stream part types remain SDK-owned rather than copied into OpenAPI.

See [execution modes ADR](../../docs/ADR/sandbox-execution-modes.md) and
[plugin lifecycle ADR](../../docs/ADR/agent-plugins.md), plus the
[desktop operation / release TODO](../../apps/frontend/apps/desktop/README.md).
