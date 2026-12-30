# @repo/ai-elements — upstream sources

AI Elements follows the [October 2026 shadcn/ui patterns](https://ui.shadcn.com/docs/ai-elements). These are source-owned compositions, not an installed AI Elements runtime package. Base Nova primitives are generated with the official shadcn CLI in `design-system`. The compositions below adapt the official examples and migration prompts to this workspace's public imports, theme, AI SDK parts and product callbacks.

| Official pattern         | Local module                                                        |
| ------------------------ | ------------------------------------------------------------------- |
| Chat                     | `src/Conversation/components/ChatTranscript.tsx` (TanStack Virtual) |
| Checkpoint               | `src/Conversation/components/ChatCheckpoint.tsx`                    |
| Confirmation             | `src/AiChat/confirmation.tsx`                                       |
| Context                  | `src/AiChat/context.tsx`                                            |
| File Tree                | `../editors/src/FileWorkspace/components/FileTree.tsx`              |
| Inline Citation, Sources | `src/AiChat/sources.tsx`                                            |
| Message                  | `src/AiChat/message.tsx` (Message, Bubble, Streamdown)              |
| Model Selector           | `src/Conversation/components/ChatComposerControls.tsx`              |
| Plan, Queue, Task        | `src/AiChat/workflow.tsx`                                           |
| Prompt Input             | `src/PromptInput/` (Input Group with TipTap)                        |
| Subagent                 | `src/Conversation/components/ChatDelegatedTask.tsx`                 |
| Terminal                 | `src/AiChat/terminal.tsx`                                           |
| Test Results             | `src/AiChat/test-results.tsx`                                       |
| Tool                     | `src/AiChat/tool.tsx`                                               |

Trace and Code Block come from `@repo/design-system`. The AI Elements TraceLine adds completed and cancelled session states and colors the status icon. Terminal loads through `@repo/ai-elements/terminal`. Code highlighting uses the design-system module directly. The composer remains under `/prompt-input` so its editor is loaded only when needed.

Local adaptations retain safe external URLs, tool outcome presentation, artifact previews and user-controlled disclosure. `ChatComposerControls` owns model and reasoning choices. TipTap retains attachments, mentions and slash commands while Input Group owns the composer frame. `FileTag` renders composer attachments. Message branches follow the selected history leaf and `SessionApproval` reads the source interaction controller. Subagent, checkpoint and test results remain presentation capabilities. Chat binds them to child snapshots, a server-owned conversation fork and complete TAP 13 terminal reports. Context uses Base UI Meter and a click/keyboard-accessible Popover.

MessageResponse keeps Streamdown sanitize/harden and blocks ambient external/data image requests. Authenticated file/artifact media remains separate. The host scans Streamdown/plugin distribution files for Tailwind classes and supplies Chinese control labels. PromptInput suggestions use Base UI Popover in the owner React tree; generic token status is independent of Knowledge ingest metadata. Client code imports the transport, validators and part helpers from `ai/ui`. Regression fixtures use the official [`@shadcn/helpers/ai-sdk`](https://ui.shadcn.com/docs/helpers/ai-sdk) transport with real SDK hooks, including approval denial and history hydration.

Conversation presentation still follows the current [shadcn Chat composition guide](https://ui.shadcn.com/docs/ai-elements/base/chat), while the maintained long-session viewport follows the official [TanStack Virtual chat guide](https://tanstack.com/virtual/latest/docs/framework/react/guides/chat) and [React chat example](https://tanstack.com/virtual/latest/docs/framework/react/examples/chat). `ChatTranscript` owns one dynamic-height virtualizer with stable row keys, end anchoring, append following and direct DOM positioning. Assistant parts are rows, so a single tool-heavy message cannot mount an unbounded subtree. The viewport hides its scrollbar and disables native scroll anchoring. Explicit jumps use the virtualizer's `scrollToEnd` command. Streaming text shows a block caret. Citation ranges and file links use the complete SDK text.

TanStack Query `useInfiniteQuery` owns older transcript pages and cursor lists. The transport's `AbortSignal` is the cancellation boundary; page projection is chronological and deduplicated before it reaches the virtualizer. Cloud and Local must supply adapters to this shared owner rather than introduce separate history or scrolling components.

[Tool groups](src/Conversation/components/tool-groups.ts) share one projection for streaming and history. Prose, steering and delegated tasks separate call groups. Each assistant turn owns at most one process header and one clock. The main transcript and embedded tasks share [row layout](src/Conversation/components/transcript-rows.ts) and [rendering](src/Conversation/components/ChatMessageView.tsx). Only the main transcript virtualizes those rows. A single non-interactive status marks live reasoning at the end of a reply. Reasoning text stays out of transcript rows. Reasoning files keep a separate, authorized preview. Steering and final answers remain visible when the process is collapsed. The turn header, group and individual calls have separate virtual rows. See [NOTICE](../../../../NOTICE) for adapted upstream sources. Pending questions and approvals open automatically. A failed call remains identifiable on the collapsed header. The shared tool disclosure uses Base UI Collapsible and bounded input and output previews. [Terminal](https://ui.shadcn.com/docs/ai-elements/base/terminal) mounts the virtual log and highlights ANSI output on expansion. Copy retains the full output. [Sources](https://ui.shadcn.com/docs/ai-elements/base/sources) lists each URL once. Streamdown's native [`codeBlockMaxHeight` and `tableMaxHeight`](https://streamdown.ai/docs/configuration) are set to `0` for messages, retaining horizontal scrolling for wide content.
