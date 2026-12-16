import { getErrorMessage } from "@repo/shared";
import { getToolName, isToolUIPart, type ChatTransport, type UIMessageChunk } from "ai";

import type {
  InteractionPresentationBinding,
  InteractionResponseController,
  InteractionResponseValue,
} from "../hooks/useInteractionResponseController";
import type { ChatUIMessage } from "./chat-message";
import { isPendingPageTool } from "./conversation-messages";

export type ClientToolExecutor = (name: string, input: unknown, options: { signal: AbortSignal }) => Promise<unknown>;

/** Only the renderer that submitted the request can execute its live page calls.
 * Resume streams and hydrated journal messages are also shown in other tabs. */
export class PageToolSession {
  private ownerMessageId?: string;
  private turnInput?: string;
  private handled = new Set<string>();
  private lifetime = new AbortController();

  constructor(private readonly execute: ClientToolExecutor) {}

  transport(base: ChatTransport<ChatUIMessage>): ChatTransport<ChatUIMessage> {
    return {
      resumeStreamIsReplay: base.resumeStreamIsReplay,
      reconnectToStream: (options) => base.reconnectToStream(options),
      sendMessages: async (options) => {
        this.stop();
        const latest = options.messages.at(-1);
        if ((latest?.role === "user" && latest.id !== this.turnInput) || options.trigger === "regenerate-message") {
          this.handled.clear();
          this.turnInput = latest?.id;
        }
        this.lifetime = new AbortController();
        const { signal } = this.lifetime;
        const stream = await base.sendMessages(options);
        // Only the originating POST grants ownership. A GET or detail read can
        // deliver another pending call, but cannot transfer the Turn to a new page.
        return stream.pipeThrough(
          new TransformStream<UIMessageChunk, UIMessageChunk>({
            transform: (chunk, controller) => {
              if (!signal.aborted && chunk.type === "start") this.ownerMessageId ??= chunk.messageId;
              controller.enqueue(chunk);
            },
          }),
        );
      },
    };
  }

  owns(assistantMessageId: string) {
    return assistantMessageId === this.ownerMessageId;
  }

  async respond(
    messages: readonly ChatUIMessage[],
    binding: InteractionPresentationBinding,
    controller: InteractionResponseController,
  ) {
    const { assistantMessageId, toolCallId } = binding;
    if (
      !this.owns(assistantMessageId) ||
      binding.request.kind !== "client-result" ||
      this.handled.has(toolCallId) ||
      !controller.canSubmit(binding)
    )
      return;

    // A whole attempt can park between two GET probes. Check the same SDK
    // part and current binding whether they arrived live or via journal hydration.
    const message = messages.find((candidate) => candidate.id === assistantMessageId);
    if (message?.role !== "assistant") return;
    const part = message.parts.find((candidate) => isToolUIPart(candidate) && candidate.toolCallId === toolCallId);
    if (!part || !isToolUIPart(part) || !isPendingPageTool(part)) return;

    this.handled.add(toolCallId);
    const { signal } = this.lifetime;
    let value: InteractionResponseValue;
    try {
      const name = getToolName(part);
      const agent = part.toolMetadata?.agent;
      // Reject calls from a host that has not classified act as a session-controlled write.
      if (name === "act" && (!agent || typeof agent !== "object" || !("effect" in agent) || agent.effect !== "write"))
        throw new Error("当前服务未启用页面写入审批，请更新服务后重新发起操作。");
      const data = await this.execute(name, part.input, { signal });
      value = { data: { ok: true, status: "completed", data } };
    } catch (error) {
      value = {
        data: {
          ok: false,
          status: "failed",
          error: { message: getErrorMessage(error, "页面工具执行失败") },
        },
      };
    }
    if (!signal.aborted) await controller.submit(binding, value);
  }

  stop() {
    this.ownerMessageId = undefined;
    this.lifetime.abort();
  }
}
