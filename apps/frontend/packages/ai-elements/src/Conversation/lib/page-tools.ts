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
  private ownerMessageId?: string;
  private turnInput?: string;
  private handled = new Set<string>();
  private lifetime = new AbortController();

  constructor(private readonly execute: ClientToolExecutor) {}

  transport(base: ChatTransport<ChatUIMessage>): ChatTransport<ChatUIMessage> {
    return {
      resumeStreamIsReplay: base.resumeStreamIsReplay,
      reconnectToStream: async (options) => {
        const { signal } = this.lifetime;
        const stream = await base.reconnectToStream(options);
        return stream && this.observe(stream, signal, false);
      },
      sendMessages: async (options) => {
        this.stop();
        const latest = options.messages.at(-1);
        if ((latest?.role === "user" && latest.id !== this.turnInput) || options.trigger === "regenerate-message") {
          this.handled.clear();
          this.turnInput = latest?.id;
        }
        this.lifetime = new AbortController();
        const { signal } = this.lifetime;
        return this.observe(await base.sendMessages(options), signal, true);
      },
    };
  }

  // A client result can end the POST stream. Only its original page can
  // receive further calls on the same Turn's next physical attempt.
  private observe(stream: ReadableStream<UIMessageChunk>, signal: AbortSignal, submitted: boolean) {
    let messageId: string | undefined;
    return stream.pipeThrough(
      new TransformStream<UIMessageChunk, UIMessageChunk>({
        transform: (chunk, controller) => {
          if (!signal.aborted && chunk.type === "start") {
            messageId = chunk.messageId;
            if (submitted) this.ownerMessageId ??= messageId;
          }
          if (
            !signal.aborted &&
            messageId &&
            messageId === this.ownerMessageId &&
            chunk.type === "tool-input-available" &&
            !chunk.providerExecuted &&
            !this.handled.has(chunk.toolCallId)
          ) {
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
  }

  async respond(
    call: { toolCallId: string; toolName: string; input: unknown },
    binding: InteractionPresentationBinding,
    controller: InteractionResponseController,
  ) {
    if (
      binding.request.kind !== "client-result" ||
      binding.assistantMessageId !== this.ownerMessageId ||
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
    this.ownerMessageId = undefined;
    this.lifetime.abort();
    this.admitted.clear();
  }
}
