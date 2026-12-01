# @repo/ai-elements — upstream sources

AI Elements follows the [October 2026 shadcn/ui patterns](https://ui.shadcn.com/docs/ai-elements). These are source-owned compositions, not an installed AI Elements runtime package. Base Nova primitives are generated with the official shadcn CLI in `design-system`. The compositions below adapt the official examples and migration prompts to this workspace's public imports, theme, AI SDK parts and product callbacks.

| Official pattern         | Local module                                                   |
| ------------------------ | -------------------------------------------------------------- |
| Chain of Thought         | `src/AiChat/chain-of-thought.tsx`                              |
| Chat                     | `src/Conversation/components/ChatTranscript.tsx` (TanStack Virtual) |
| Checkpoint               | `src/AiChat/checkpoint.tsx`                                    |
| Confirmation             | `src/AiChat/confirmation.tsx`                                  |
| Context                  | `src/AiChat/context.tsx`                                       |
| File Tree                | `src/AiChat/file-tree.tsx`                                     |
| Inline Citation, Sources | `src/AiChat/sources.tsx`                                       |
| Message                  | `src/AiChat/message.tsx` (Message, Bubble, Streamdown)         |
| Model Selector           | `src/AiChat/model-picker.tsx`; searchable `model-selector.tsx` |
| Plan, Queue, Task        | `src/AiChat/workflow.tsx`                                      |
| Prompt Input             | `src/PromptInput/` (Input Group with TipTap)                   |
| Reasoning                | `src/AiChat/reasoning.tsx`                                     |
| Stack Trace              | `src/AiChat/stack-trace.tsx`                                   |
| Subagent                 | `src/AiChat/subagent.tsx`                                      |
| Suggestion               | `src/AiChat/suggestion.tsx`                                    |
| Terminal                 | `src/AiChat/terminal.tsx`                                      |
| Test Results             | `src/AiChat/test-results.tsx`                                  |
| Tool                     | `src/AiChat/tool.tsx`                                          |

Trace and Code Block come from `@repo/design-system`. The AI Elements TraceLine adds completed and cancelled session states and colors the status icon. Terminal and highlighted code use `@repo/ai-elements/terminal` and `/code-block` subpaths. The composer remains under `/prompt-input` so its editor is loaded only when needed.

Local adaptations retain safe external URLs, tool outcome presentation, artifact previews and user-controlled disclosure. `ModelPicker` provides the official radio-menu pattern for small model or reasoning-option lists. TipTap retains attachments, mentions and slash commands while Input Group owns the composer frame. `artifact.tsx` and `attachments.tsx` retain the existing source-owned APIs. Subagent, checkpoint and test results remain presentation capabilities. The Chat consumer binds them to actual delegated file progress, a server-owned conversation fork, and complete TAP 13 terminal reports; no parallel runtime or test runner is introduced. Context uses Base UI Meter and a click/keyboard-accessible Popover.

MessageResponse keeps Streamdown sanitize/harden and blocks ambient external/data image requests. Authenticated file/artifact media remains separate. The host scans Streamdown/plugin distribution files for Tailwind classes and supplies Chinese control labels. PromptInput suggestions use Base UI Popover in the owner React tree; generic token status is independent of Knowledge ingest metadata. Regression fixtures use the official [`@shadcn/helpers/ai-sdk`](https://ui.shadcn.com/docs/helpers/ai-sdk) transport with real SDK hooks, including approval denial and history hydration.

Conversation presentation still follows the current [shadcn Chat composition guide](https://ui.shadcn.com/docs/ai-elements/base/chat), while the maintained long-session viewport follows the official [TanStack Virtual chat guide](https://tanstack.com/virtual/latest/docs/framework/react/guides/chat) and [React chat example](https://tanstack.com/virtual/latest/docs/framework/react/examples/chat). `ChatTranscript` owns one dynamic-height virtualizer with stable row keys, end anchoring, append following and direct DOM positioning. Assistant parts are rows, so a single tool-heavy message cannot mount an unbounded subtree. The viewport hides its scrollbar and disables native scroll anchoring. Explicit jumps use the virtualizer's `scrollToEnd` command. Reasoning follows the [shadcn Trace disclosure pattern](https://ui.shadcn.com/docs/ai-elements/base/reasoning): expanded reasoning grows in the conversation viewport, without its own height limit or scroll button.

TanStack Query `useInfiniteQuery` owns older transcript pages and cursor lists. The transport's `AbortSignal` is the cancellation boundary; page projection is chronological and deduplicated before it reaches the virtualizer. Cloud and Local must supply adapters to this shared owner rather than introduce separate history or scrolling components.

Tool details use [shadcn Trace disclosure](https://ui.shadcn.com/docs/ai-elements/base/tool). [Terminal](https://ui.shadcn.com/docs/ai-elements/base/terminal) and [Sources](https://ui.shadcn.com/docs/ai-elements/base/sources) follow the Base Rhea demos using shared Base Nova primitives. Terminal opens when running output arrives, honors manual disclosure, and caps the output panel at `max-h-64`. Sources starts expanded and lists each URL once. Our conversation defaults ordinary tools to collapsed summaries; approvals, questions and errors remain visible. Outside Terminal, expanding details grows the shared viewport instead of creating another bounded output scroller. Streamdown's native [`codeBlockMaxHeight` and `tableMaxHeight`](https://streamdown.ai/docs/configuration) are set to `0` for messages, retaining horizontal scrolling for wide content.
