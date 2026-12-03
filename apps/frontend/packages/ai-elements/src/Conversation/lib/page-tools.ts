import { getErrorMessage } from "@repo/shared";
import type { ChatTransport, UIMessageChunk } from "ai";

import type {
  InteractionPresentationBinding,
  InteractionResponseController,
  InteractionResponseValue,
} from "../hooks/useInteractionResponseController";
import type { ChatUIMessage } from "./chat-message";

export type ClientToolExecutor = (name: string, input: unknown, options: { signal: AbortSignal }) => Promise<unknown>;
export type PreparePageContext = () => { text: string; acknowledge(): void } | undefined;

/** Only the renderer that submitted the request can execute its live page calls.
 * Resume streams and hydrated journal messages are also shown in other tabs. */
export class PageToolSession {
  private admitted = new Set<string>();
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
        return stream.pipeThrough(
          new TransformStream<UIMessageChunk, UIMessageChunk>({
            transform: (chunk, controller) => {
              if (!signal.aborted && chunk.type === "tool-input-available" && !chunk.providerExecuted) {
                const policy = chunk.toolMetadata?.agent;
                if (
                  policy &&
                  typeof policy === "object" &&
                  "execution" in policy &&
                  "uiKind" in policy &&
                  policy.execution === "client" &&
                  policy.uiKind === "agent-ui"
                ) {
                  this.admitted.add(chunk.toolCallId);
                }
              }
              controller.enqueue(chunk);
            },
          }),
        );
      },
    };
  }

  async respond(
    call: { toolCallId: string; toolName: string; input: unknown },
    binding: InteractionPresentationBinding,
    controller: InteractionResponseController,
  ) {
    if (
      binding.toolCallId !== call.toolCallId ||
      !controller.canSubmit(binding) ||
      !this.admitted.delete(call.toolCallId) ||
      this.handled.has(call.toolCallId)
    )
      return;
    this.handled.add(call.toolCallId);
    const { signal } = this.lifetime;
    let value: InteractionResponseValue;
    try {
      const data = await this.execute(call.toolName, call.input, { signal });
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
    this.lifetime.abort();
    this.admitted.clear();
  }
}
