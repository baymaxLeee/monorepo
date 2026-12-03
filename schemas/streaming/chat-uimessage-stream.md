# Chat UIMessage stream contract (Runtime through Chat BFF ↔ Chat frontend)

Status: current implemented contract.

The chat SSE stream is a **cross-stack wire contract**, exactly like `openapi/` and `proto/` — so it lives here. It is the Vercel AI SDK **UI Message Stream** carried over SSE from Runtime through the Chat BFF to `apps/frontend/packages/ai-elements` (consumer, via `useChat`). Chat authorizes the product conversation and maps it to a Runtime Session; it does not become a second stream or execution owner.

The golden rule for this contract: **reuse official AI SDK parts first. Only invent a `data-*` part for data the official protocol has no part for.** A custom part that duplicates an official one is a bug (see the file-token precedent below), not a feature.

> Sources of truth (re-verify, do not trust memory — AGENTS.md "industry practice" rule): the bundled v7 docs at `node_modules/ai/docs/04-ai-sdk-ui/20-streaming-data.mdx`, `.../25-message-metadata.mdx`, `.../50-stream-protocol.mdx`, and the `UIMessagePart` union in `node_modules/ai/dist/index.d.ts`.

---

## 1. Official protocol — the catalog you MUST check before inventing anything

The AI SDK gives three distinct, first-class mechanisms. Most "I need to send X alongside the reply" needs are already covered by one of them.

### 1a. Official `UIMessagePart` types (persisted in `message.parts`)

| Part type          | Use it for                                             |
| ------------------ | ------------------------------------------------------ |
| `text`             | assistant/user text                                    |
| `reasoning`        | model reasoning / thinking                             |
| `tool-<name>`      | a typed tool call + its input/output (static tools)    |
| `dynamic-tool`     | a tool whose name isn't known at compile time          |
| `file`             | a file/document reference or attachment (URL-based)    |
| `reasoning-file`   | a provider reasoning attachment, disclosed separately  |
| `source-url`       | a cited web source (RAG) — emit via `sendSources:true` |
| `source-document`  | a cited document source (RAG)                          |
| `step-start`       | multi-step boundary marker                             |
| `steering-message` | 运行中加入下一 step/任务的用户补充（experimental）     |
| `data-<name>`      | **app-specific** dynamic data (the escape hatch)       |

### 1b. Message metadata (`message.metadata`, message-level, not a part)

For information _about the message as a whole_ — timestamps, model id, token usage, finish reason. Sent via the `messageMetadata` callback of `toUIMessageStream`; read via `message.metadata`. **Do NOT model these as `data-*` parts.**

The assistant message metadata contract is:

| Field | Meaning |
| --- | --- |
| `runId` | Local durable Agent run identifier. |
| `providerId`, `model` | Model of the captured step. The final assistant metadata identifies the last model used in the Turn. Text providers use the single Responses protocol. |
| `responseId`, `parentResponseId` | Provider response lineage. Null before the first response is accepted. |
| `status` | `streaming`, `completed`, `failed`, or `cancelled`. |
| `startedAt`, `completedAt` | ISO timestamps for the logical Turn. The terminal response and history project the same pair from the Turn lifecycle. Running and waiting replies omit the pair. Detached forks retain a snapshot. |
| `durationMs` | Elapsed milliseconds for the logical Turn, including waits. The runtime records this once at termination. History and forks return the recorded value, and the UI formats it directly. When a measuring process is unavailable, the runtime uses the persisted start and completion timestamps. |
| `finishReason` | AI SDK unified finish reason when available. |
| `usage` | Input/output/cache/reasoning/total token counters. |
| `historyRevision` | Conversation journal revision claimed by this logical operation. |
| `fork` | Persisted branch-history provenance `{conversationId, messageId}`. Copied history replaces old execution metadata with this field; it is not streamed as a new run and never resumes the source provider chain. |

Metadata streams through the official `messageMetadata` callback and is restored alongside `parts` from the journal. It is observability and rendering/recovery metadata, not the source of conversation or execution semantics; `parts` remain replayable when a provider chain expires or the selected provider/model changes.

### 1c. `data-*` parts (the escape hatch) — two flavors

- **Persistent** `data-<name>` (optionally with a stable `id`): added to `message.parts`, survives reload. Writing the **same `id`** again _reconciles_ (updates in place) — this is the official mechanism for progressive/live updates (progress bars, collaborative artifacts).
- **Transient** `data-<name>` (`transient: true`): sent over the wire but **not** added to history. Only observable via `useChat({ onData })`. The official mechanism for ephemeral UI signals (status, notifications).

---

## 2. Reuse-first decision rule (avoid redundancy)

Before adding any new streamed field, walk this ladder and stop at the first hit:

1. Is it **text / reasoning / a tool call / a file / a cited source / a steering supplement**? → use the official part (`text`/`reasoning`/`tool-*`/`file`/`source-*`/`steering-message`). **Never** wrap these in a custom `data-*` part.
2. Is it **message-level info** (timestamp, model, tokens, finish reason)? → use **message metadata**, not a `data-*` part.
3. Is it **app-specific dynamic data with no official part**? → use a `data-*` part. Then decide persistence:
   - Needs to survive reload / be seen by the model next turn → **persistent** (add to `ChatUIDataTypes`, render from `message.parts`).
   - Pure ephemeral UI signal → **transient**, consumed only via `onData`.
   - Progressive updates to one logical thing → **reuse one `id`** (reconcile), don't append N parts.

### Precedent: the file-token redundancy (do not repeat)

An earlier iteration embedded a **custom file token** in message text to reference an attached document. That duplicated the official `file` part and was removed in favor of `file` parts (the conversation content URL identifies the document by its path). Lesson: a custom encoding that an official part already expresses is redundant — delete it.

---

## 3. Our custom `data-*` registry (audited — all justified, none redundant)

There is **one** stream — the main chat stream:

- **Main chat stream** — `POST .../stream`, typed as `ChatUIMessage = UIMessage<ChatMessageMetadata, ChatUIDataTypes>` (`apps/frontend/packages/ai-elements/src/Conversation/lib/chat-message.ts`).

The browser receives media results on the main stream. Runtime observes the durable worker task internally. The media Workflow returns only a short-lived Ark download URL plus filename and MIME; it does not download or persist generated output. The host consumes that internal URL exactly once: Cloud writes it into the active sandbox and invokes the same artifact publication machinery used by `upload_artifacts`, while Desktop writes it atomically into the local workspace. The URL never enters the model journal or UI stream. Shared projection then turns each terminal generated-media file, plus each explicitly uploaded ordinary Cloud artifact, into persistent `data-file`. Desktop still has no upload tool; its ordinary completed deliverables use Markdown workspace-relative paths, while generated media uses the same file tag and local ArtifactPanel as Cloud. There is no delegated-file stream, implicit turn-change scan, or model-authored HTML marker.

| `data-*` type | Stream | Persistence | Reconciled by id | Direction | Producer | Consumer | Why not an official part |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `data-conversation-title` | main | transient | no | server → client | Runtime `agent/runs/run.ts` (`writer.write`, first turn); Chat BFF observes the same frame and conditionally persists product metadata | `useConversationChat.ts` `onData` → header + sidebar | No official "conversation title" part; title is conversation-level, not message-level, so metadata is wrong too. Transient + `onData` is the documented pattern. |
| `data-model-retry` | main | transient | no | runtime → client | Shared `createModelStreamRetryPolicy`; Cloud `agent/runs/run.ts` and Electron `runtime/session-manager.ts` publish retrying/recovered/failed plus the bounded reason enum `dns | timeout | connection_reset | incomplete_stream | provider_unavailable` for the current model step or automatic compaction call | Cloud `useConversationChat.ts` and local `pages/local/LocalSession.tsx` `onData` → inline reconnect status | No official UIMessage part represents provider reconnect progress. The status is turn-local, must not enter model/history context, and is therefore transient. The reason is deliberately diagnostic but contains no provider message, host, URL or request id. |
| `data-context-compaction` | main | transient | no | runtime → client | Shared history projector and step compactor publish `started/completed` with `history | step`; Cloud buffers events produced before its writer is attached, Desktop publishes them directly | Cloud `useConversationChat.ts` and local `pages/local/LocalSession.tsx` `onData` → inline compaction status | Compaction is a potentially slow runtime operation, not assistant content or message metadata. The lifecycle must be visible without entering the journal or future model context. |
| `data-context-usage` | main | transient | no | runtime → client | Cloud `agent/runs/cloud-kernel-host.ts` and Electron `runtime/desktop-kernel-host.ts` publish an estimated snapshot immediately before each ModelRun and a provider-confirmed snapshot when that ModelRun ends | Cloud `useConversationChat.ts` and local `pages/local/LocalSession.tsx` `onData` → composer context meter | Official message metadata records terminal usage for one assistant message. This value describes the active next-model context and must update at ModelRun boundaries during a multi-run Turn; it is therefore transient and is not emitted per text delta. |
| `data-session-settings` | main | transient | no | runtime → client | A committed Session model binding or authorization-mode update publishes the complete selected `providerId`, `reasoningEffort` and `authorizationMode` with `effectiveAt: next-step`; each model-step capture publishes the complete settings it actually selected with `effectiveAt: current-step` | Cloud `useConversationChat.ts` and local `pages/local/LocalSession.tsx` `onData` → update cached controls and show the shared runtime-status line above the composer, then remove that line only when a matching `settingsRevision` and snapshot prove the new settings were consumed. The model and authorization controls never render this lifecycle notice; concurrent context compaction is shown as a second line in the same status region. | No official part represents mutable Session configuration or its capture acknowledgement. Both phases are transient control-plane state, not assistant content or message metadata. The authoritative detail/Session snapshot handles initial load and reconnect; the revision prevents an older step acknowledgement from clearing a newer A→B→A update. |
| `data-skill-activation` | main | persistent | no | **client → server** (+ persisted) | `pages/Chat.tsx` (`submit`, added to the user message when a `/` skill is active) | `agent/context/file-parts.ts` (`activatedSkillNameFromParts` → server injects `<activated_skill>` body for that turn) + `components/ChatMessageView.tsx` (renders a skill badge) | No official "invoke this skill" part. The L2 body never rides the part — only the skill `name`. Persisted so history/continuation show which skill drove the turn; the projector's `convertDataPart` returns `undefined` for it, so older turns are dropped from model context and the body is injected server-side only for the turn its message triggers. |
| `data-file` | main | persistent | no | runtime → client (+ persisted) | Shared `fileDataChunks` projects terminal `generate_images`, `generate_video`, and Cloud `upload_artifacts` results; Cloud applies it in `agent/streams/native-parts.ts`, Desktop in `runtime/session-manager.ts` | `ChatMessagePart` → inline `ChatFileTag` → Cloud or local ArtifactPanel | Generated media is durably published exactly once by its host adapter from the Workflow's internal Ark URL, so its tool result is the publication boundary and cannot require a second upload call. Cloud artifact publication commits a Session file/Storage revision while retaining internal occurrence provenance. Ordinary Desktop workspace files still use Markdown links. The public display contract exposes stable `file_id` plus display metadata and optional `workspace_path`; `data-file.id` is that `file_id`, never an occurrence/revision/hash/URL identity. |

### Verdict on redundancy

- **None of these duplicate an official part.** Each carries app-specific data the protocol has no part for, using the official mechanism correctly (transient+`onData`; persisted reference part).
- We already use official parts everywhere one exists: `text`, `reasoning`, `tool-*`, `file`, and `source-*` (`sendSources: true`). Do not wrap any of these in `data-*`.
- Known non-redundant overlaps to leave alone:
  - A user attachment is a native `file` part with a stable URL of the form `/api/chat-server/conversations/:id/files/:fileId/content`. The file belongs to the originating conversation.
  - Media generation uses official tool outputs. The Workflow's Ark URL is a host-private handoff and is replaced by the durable file result before tool completion. Both `generate_images` and `generate_video` return the same `files[]` result used by every artifact-producing tool. Each file carries the complete public file display contract without a media kind discriminator, and the stream projects it once to `data-file`; media tool parts never render a second preview card. See the [media tool implementation](../../apps/backend/services/runtime/src/application/agent/tools/builtins/media.ts).
  - Tool definitions carry `toolMetadata.agent` with capability, effect, execution, source, trust, and `uiKind`. AI SDK propagates this metadata onto official tool parts; projection and derived progress select presentation behavior from metadata while product workflow identity remains the official tool name. The transcript shows ordinary calls in order. `todo-list` calls are represented by one current checklist attached inside the composer surface above the editor, separated by the composer's divider instead of being duplicated in transcript rows. The checklist is scoped to the latest assistant UIMessage, which is the stable container for one logical Turn across tool continuations and steering. Within that Turn the latest successful non-empty snapshot wins; a successor that is still streaming or fails leaves that snapshot visible, while an empty successful snapshot clears it. A newly admitted Turn clears the previous checklist when its assistant message starts, even if the new Turn never calls `update_plan`. A user message waiting for admission does not clear the current checklist. Deliverable-derived progress is scoped to the assistant message that owns the snapshot so a later unrelated turn cannot complete an older task. Todo approvals and failures remain actionable or diagnosable in the transcript. All calls remain in the persisted UIMessage parts. `subagent` denotes one official tool part containing one to three child Runtime Turns and their nested UIMessage progress. Every file-producing terminal result uses `uiKind: artifact`, returns `files[]`, and projects each durable file to `data-file`; the UI renders those ordered data parts while each tool remains an ordinary observable call rather than a specialized preview card. Persisted fork tool parts add `agent.historical: true`; external task approvals remain in the original conversation. Unfinished/preliminary results become native `output-error`, never a replay request.
  - `update_plan` takes an optional explanation and a complete `plan` array. Each item contains `step` and `status`. The UI renders the latest usable snapshot for the current logical Turn in the composer header. The model receives the text `Plan updated`.
  - Persisted `tool-update_plan` UIMessage output is also the model-side truth source while it remains in retained history. The context projector never reconstructs or dynamically injects Todo business state (docs/ADR/agent-runtime.md).
  - On explicit user cancellation, unfinished official tool parts are persisted as `output-error`; no cancellation `data-*` part is added. Non-completed `update_plan` items become `cancelled`, which is a terminal persisted todo status. Navigation-only disconnects do not perform this transition. See docs/ADR/agent-runtime.md.

---

Runtime schemas for application metadata and registered `data-*` parts live in [chat-ui.ts](chat-ui.ts). `just sync` generates backend and frontend modules; `just sync-check` rejects drift. Native parts remain owned by AI SDK. Hydration validates native parts and these extensions; an absent metadata field is valid for ordinary user messages, while present run/fork metadata must match its schema.

## 4. Request, replay, and journal invariants

`POST /conversations/{conversationId}/stream` carries one logical operation. In addition to the SDK message it requires:

| Field | Contract |
| --- | --- |
| `trigger` | `submit-message` or `regenerate-message`. Interaction settlement is a separate structured operation, not a third message trigger. |
| `messageId` | Explicit edit/regenerate target when the SDK operation supplies one. It is not inferred from the last array element. |
| `expected_revision` | Last hydrated conversation history revision. A stale value is a conflict, never an implicit merge. |
| `request_id` | Stable logical-operation id. `(conversation_id, request_id)` binds to a canonical fingerprint of the full operation, target, message and run context; exact retries replay the same run, any changed reuse is rejected. |

The browser cannot start a history mutation until hydration and UIMessage schema validation have established `expected_revision`. History selection and explicit request replay are each single-flight operations; a selection response applies only if the SDK message snapshot is unchanged. Chat maps the URL of a user-originated `file` to the authorized Runtime Session before journaling. Runtime verifies the attachment belongs to that Session and rebuilds the part with its registered metadata. User parts cannot supply `providerReference`. The journal retains the stable file URL. During model projection, ordinary files become read-only workspace paths and vision models receive supported images from the registered Storage revision at a maximum dimension of 1536 pixels.

Model, reasoning effort and execution policy can be updated while streaming or waiting for a tool. The next model step in the same Turn captures the latest committed session settings. Changing a setting does not submit input. Desktop reads the active Session's process-local settings; Cloud consumes a transactionally published, versioned process-local snapshot and reconciles active Sessions once at attempt start or listener reconnect. The normal step boundary performs no persistence, Redis or product-service read. Runtime renews a changed provider through the internal `POST /internal/sessions/{sessionId}/providers/{providerId}` Chat endpoint. It authenticates as the Runtime workload using `X-Caller-Service` and `X-Internal-Token`. Chat resolves the ready conversation owner and returns the authorized provider capability used by the existing stream request, with `Cache-Control: no-store`. Credentials stay on the service boundary. Each semantic settings change also emits one complete transient `data-session-settings` snapshot with `effectiveAt: next-step` on an already-active stream. After Runtime atomically captures settings for a model request, it emits the complete captured snapshot with `effectiveAt: current-step`. Both frames carry the captured settings version as `settingsRevision`; Cloud uses the authoritative Session revision and Desktop uses a process-local monotonic revision owned by its Session mutation path. The client clears a pending notice only when both revision and values match, so a capture of older settings cannot acknowledge a newer update, including A→B→A. Both frames come from the single active SSE producer and are broadcast in order to every live subscriber; no initiating tab or user owns the acknowledgement. Cloud discards stale/duplicate notifications before stream publication. A newly attached or reconnected client reads the authoritative conversation/Session snapshot instead of replaying transient configuration events; it receives only later live lifecycle frames.

This behavior is verified against local Codex source at `1145028ae4`, not inferred from its UI. `turn/settings/update` returns `Applied` after `step_activation.rs::apply_turn_settings` has revalidated the original active task and atomically replaced its `ArcSwap` next-step snapshot. `session/mod.rs::capture_step_context_inner` reads that snapshot under the active-turn/state lock order; `core/src/session/step_activation_tests.rs` proves a capture spanning publication keeps the complete old snapshot and the following capture gets the complete new one, while `core/tests/suite/step_settings.rs` and `app-server/tests/suite/v2/turn_settings_update.rs` verify the same Turn's real provider requests change from A to B and that the next Turn returns to its own defaults. Codex does not emit a turn-step capture notification. Its separate `ThreadSettingsApplied` → `ThreadSettingsUpdatedNotification` path updates durable Thread defaults and the TUI's cached controls (`app-server/src/bespoke_event_handling.rs`, `tui/src/app/thread_routing.rs`); it is not evidence that an active Turn consumed them. This repository intentionally adds the matching `current-step` transient acknowledgement at its shared `captureStep` boundary because the browser UI exposes a pending notice that Codex TUI does not. Both phases use typed AI SDK `data-*` parts because browser/Desktop consumers already share the UIMessage SSE rather than Codex app-server JSON-RPC. The bundled AI SDK guidance keeps these notifications `{ transient: true }`, consumed through `onData`, and absent from `message.parts`.

The response is the official UIMessage SSE protocol. The outer composition owns the only public message `start`/`finish`. Nested model conversion retains its SDK finish internally to capture `finishReason`; the composition suppresses that inner finish before merging content. Files are published per new chunk in order, never by scanning the assembled continuation for already published files. Both hosts use the shared SDK stream conversion with native provider sources enabled. Completed search results, fetched pages (final URL), and authorized document search results generate native `source-*` parts in the same stream before persistence. The original tool output remains intact. Model `file` and `reasoning-file` parts must be published to an authorized conversation resource before the finish can be committed. A successful generated-media result is projected once per durable file to ordered `data-file` parts in both hosts. The shared Agent loop receives the published file references and can continue dependent work. Cloud `upload_artifacts` remains a separate batch tool only for ordinary workspace deliverables that do not already own a live Session file path. The current assistant stream reconciles repeated `file_id` chunks for replay safety, not as a duplicate-publication workflow. These references are not duplicated as native `file` parts or specialized media cards. Desktop still has no upload tool; ordinary workspace deliverables use `./` workspace-relative Markdown hrefs, while generated media already has a durable tool publication boundary. Chat opens either representation only through the local workspace opener; external URLs keep the ordinary hardened Markdown path.

客户端工具结果与人工审批响应都作为同一种 Runtime `InteractionResponse` 提交。等待点可以结束当前物理 execution attempt 和 stream，但不得创建新的逻辑 Turn：Cloud 与 Desktop 都保留原 `turnId`，仅在更换物理 owner 时增加 attempt epoch。客户端命令只提交 `interactionId`、`subjectRevision`、稳定 `idempotencyKey` 和结构化 `value`；`responseId`、`deliveryId`、responder、digest、subject 与 approval binding 由 Runtime 生成或验证。assistant message ID 与 `toolCallId` 只允许作为 UI 显示绑定，不能成为提交 authority，页面控制器也不得提交整条 assistant message、绕过 Runtime Interaction 另发私有审批 IPC，或把 SDK continuation 当作执行权威。接纳后由 Runtime 投影相应的官方 UIMessage tool/approval 状态并恢复同一 Turn。旧订阅在人工等待期间不承担恢复权威，持久化 journal/segment 才承担订阅间隙与进程重启恢复。

Chat writes the standard SSE comment `: ping` after about 15 seconds of silence at an event boundary. A partial upstream event is forwarded immediately, and heartbeat insertion resumes after its terminating blank line. Runtime owns NDJSON heartbeat records; Chat forwards those bytes as received. The comment is transport liveness only: AI SDK consumers ignore it, it never enters UIMessage history, and any real upstream frame resets the idle timer. Gateway removes the ordinary total write deadline for this route; edge proxies keep the shared 60-second idle timeout, so a healthy heartbeat stream may run for any total duration without a deployment-specific timeout exception.

`GET /conversations/{conversationId}/stream` resumes the locally active Turn. Runtime atomically returns a materialized replay from `start` and subscribes the response to the same producer's live tail. The projection coalesces text/reasoning/tool-input deltas, retains current tool and persistent data state, and excludes transient notifications; it is not a cumulative encoded SSE log. Its merge rules remain equivalent to AI SDK consumption: message metadata recursively merges objects, arrays/primitives replace, and text/reasoning deltas retain the latest non-null provider metadata. Initial replay is pull-driven; the live queue retains incoming chunks in order up to the Node object-stream high-water mark. A subscriber exceeding that budget is disconnected without affecting the Run or other subscribers.

A successful POST for a newly admitted logical Turn carries the internal `x-agent-run-started-at` timestamp. Chat consumes it to advance the conversation’s activity time and removes it from the public response. Subscriptions and Interaction settlement/resume do not advance this timestamp.

When no local hub exists, `204` is not an ambiguous cache miss. A running or cancelling Turn returns `x-agent-run-state: active-detached` plus `x-agent-run-id`, and the client retries only lightweight GET `/stream`; `x-agent-run-state: idle` causes one PostgreSQL completed-step/terminal hydration. An exact duplicate POST subscribes to the existing local hub, or returns `409 active_run_detached` with the same headers when the active Run is not attached to this process. A duplicate whose Turn is waiting for input or has finished returns `409 run_settled` for journal hydration. Redis capacity, eviction, or availability never aborts a Turn. Explicit Stop uses the cancel endpoint and the run AbortSignal. After stopping the local reader, the client re-reads authoritative `active_run_id` before cancellation so a claimed POST whose response headers were not observed is still cancelled.

PostgreSQL is the semantic source of truth. Each completed model step updates the same materialized assistant item; the finalizer atomically commits tool terminal state, assistant UIMessage, run status/token usage, selected history leaf and lease removal. Terminal/missing runs and expired leases are reclaimed instead of blocking history selection or deletion; an expired active run becomes `interrupted`. Selected pointer and message graph reads use one ordered database transaction so consumers never observe a new pointer with an old graph. Stream chunks, subscribers and cache state are never recovery authority.

运行中的用户输入走独立的非流式 admission/status API，但最终语义仍回到同一条 UIMessage stream。POST `/inputs` 必须携带 route 一致的 `expected_run_id`、稳定 `client_message_id`、有序的 `parts`（原生 `text` / `file`）和 `follow-up|next-turn` mode；不接受旧的单一 `text` 兼容载荷。相同 id 的重试必须匹配原有顺序、文字和附件引用。普通 composer 固定使用 `follow-up`，使补充或纠偏优先进入同一 Turn 的下一次模型决策；`next-turn` 只表达“当前任务终答后再做下一项”。显式 cancel 是独立 API，任一输入 mode 都不得暗中取消当前工具或整轮。Runtime 在共享核心 `deliveries` 保存 admitted、consumed 与 settled facts；`SessionKernel.next()` 在每个 action boundary 根据最新投影唯一决定该 delivery 是 join 当前 Turn、启动后续 Turn，还是被拒绝。定向请求若撞上已关闭的决策边界，立即返回 `409 agent_run_input_boundary_closed`；客户端保留同一草稿和 `client_message_id`，待权威 run 状态推进后重试。服务端不得用短间隔轮询把 HTTP 请求挂到边界重开或 lease 过期，也不得在该请求内暗中创建另一个 Turn。等待期间持久保留已确认尚未投递的输入，恢复时重新进入同一 Kernel。只有当前 attempt owner 可以消费 delivery 并向下一 ModelRun 投影官方 `steering-message` part；`not_delivered` 保留给用户判断，客户端不得自动创建下一 Turn 或盲目重发。状态集合只有 `accepted | delivered | not_delivered`，分别直接投影 durable admitted、consumed 和 refused facts；不存在无事实来源的中间状态。GET 单项状态用于实时对账，run 级列表用于刷新后的 pending 恢复。

`follow-up` 的产品语义是“加入当前 Turn 的下一次 ModelRun”，不是调用 AI SDK 自动 loop 的 `steer()`；当前采样 response 及其已经生成的工具调用保持完整，Kernel 在 action boundary 消费 delivery 后才把最新 user message 投影进下一次单步采样。普通 follow-up 不取消工具、不截断 sampling、不伪造 `execution-denied`，也不使用 Turn AbortSignal；显式 cancel 才会中断整轮。`next-turn` 的产品语义是“当前 Turn 终结后由 Kernel 启动后续 Turn”，不是 SDK `queue()` 拥有的私有队列。

Shared Session Kernel 将已消费 delivery 投影为 AI SDK 官方 steering message，把正文作为最新普通 `role:user` 消息传入，不复制进 system instruction，也不增加第二套 response gate 或工具副作用策略。模型在下一次 ModelRun 决定如何吸收补充并继续原任务。客户端在 input admission 成功后立即把补充渲染为 composer 上方的临时用户行；它位于虚拟化 transcript viewport 外，不随 text delta 参与滚动校正。临时用户行独占自己的稳定区域；session settings 与 context compaction 共用 composer 左上方的状态区，三者并发时全部保留，正文 SSE 增量不得重建这些区域。官方 `steering-message` 到达后按稳定 id 去重并进入 transcript，`not_delivered` 收入当前轮次正文末尾可展开的投递记录。新轮次只展示本轮补充。

## 5. Checklist when adding a streamed field (paste into your PR reasoning)

- [ ] Walked the §2 ladder; confirmed no official part/metadata already covers it.
- [ ] Chose transient vs persistent deliberately (reload + model-visibility test).
- [ ] Progressive updates reuse one `id` instead of appending parts.
- [ ] Added the type to `ChatUIDataTypes` (persistent) or documented it as transient-only (`onData`).
- [ ] Added a row to the §3 registry table above.
- [ ] Producer and consumer file paths recorded.
