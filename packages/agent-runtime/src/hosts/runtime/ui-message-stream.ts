// The journal owns tool inputs, decisions, receipts and the Turn outcome.
import { getToolName, isToolUIPart, type UIMessage, type UIMessageChunk } from "ai";

import {
  openSessionCommitPublisher,
  type DeliverSessionLine,
} from "../../execution/session-events/session-publisher.js";
import type { StoredRuntimeSession } from "../../execution/session/session.js";
import { normalizeAssistantStepFinishReason } from "../../harness/finish-reason.js";
import {
  callTurn,
  isTurnFollowUp,
  isVisibleAgentMessage,
  openingDelivery,
} from "../../protocol/session-projection/selectors.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";
import type { RuntimeSessionSettings, RuntimeSessionProjection, RuntimeSessionCommit } from "../fenced/storage.js";
import {
  assistantMetadata,
  companionParts,
  projectCallInteractionBinding,
  projectRuntimeUserParts,
  projectSessionInteractionBindings,
  projectSessionUIMessages,
  toolPart,
  turnCompanions,
  visibleDeliveryId,
  type SessionUIMessageProjectionOptions,
} from "./ui-message.js";

/** Seed a newly attached Turn segment from its durable assistant prefix after process recovery. */
export function* replaySessionAssistant(
  view: SessionView,
  sessionId: string,
  message: UIMessage,
): Generator<UIMessageChunk> {
  yield { type: "start", messageId: message.id, messageMetadata: message.metadata };
  yield* replayParts(view, message);
  for (const binding of projectSessionInteractionBindings(sessionId, view)) {
    if (binding.assistantMessageId === message.id)
      yield { type: "data-interaction-binding", data: binding, transient: true };
  }
}

function* replayParts(view: SessionView, message: UIMessage): Generator<UIMessageChunk> {
  for (const [index, part] of message.parts.entries()) {
    if (part.type === "text" || part.type === "reasoning") {
      const id = part.type === "reasoning" && part.id ? part.id : `${message.id}:${index}`;
      yield { type: `${part.type}-start`, id, providerMetadata: part.providerMetadata };
      yield { type: `${part.type}-delta`, id, delta: part.text };
      yield { type: `${part.type}-end`, id };
    } else if (isToolUIPart(part)) {
      const toolCallId = part.toolCallId;
      const invalid = view.calls[toolCallId]?.inputError;
      yield {
        ...(invalid
          ? { type: "tool-input-error" as const, errorText: invalid.message }
          : { type: "tool-input-available" as const }),
        toolCallId,
        toolName: getToolName(part),
        input: part.input,
        providerMetadata: part.callProviderMetadata,
        title: part.title,
        toolMetadata: part.toolMetadata,
        providerExecuted: part.providerExecuted,
        dynamic: part.type === "dynamic-tool",
      };
      if (invalid) continue;
      if (part.approval) {
        yield {
          type: "tool-approval-request",
          toolCallId,
          approvalId: part.approval.id,
          reason: part.approval.requestReason,
        };
        if (part.approval.approved !== undefined)
          yield {
            type: "tool-approval-response",
            approvalId: part.approval.id,
            approved: part.approval.approved,
            reason: part.approval.reason,
          };
      }
      if (part.state === "output-available")
        yield {
          type: "tool-output-available",
          toolCallId,
          output: part.output,
          preliminary: part.preliminary,
          providerMetadata: part.resultProviderMetadata,
        };
      if (part.state === "output-error")
        yield {
          type: "tool-output-error",
          toolCallId,
          errorText: part.errorText,
          providerMetadata: part.resultProviderMetadata,
        };
      if (part.state === "output-denied") yield { type: "tool-output-denied", toolCallId };
    } else if (part.type === "step-start") {
      yield { type: "start-step" };
    } else {
      yield part;
    }
  }
}

/** The admission commit precedes stream attachment on both hosts. Publish the committed title to the initial subscriber. */
export function sessionTitleChunk(view: SessionView, turnId: string) {
  const title = view.session.title;
  return title?.turnId === turnId
    ? { type: "data-conversation-title" as const, data: { title: title.text }, transient: true as const }
    : undefined;
}

export function* committedSessionChunks(
  line: RuntimeSessionCommit["line"],
  view: SessionView,
  sessionId: string,
  turnId: string,
  options: SessionUIMessageProjectionOptions = {},
): Generator<UIMessageChunk> {
  let companions: ReturnType<typeof turnCompanions> | undefined;
  const events = line.facts;
  // Remove withdrawn prompts and superseded client calls from the live SDK step.
  const rebuild = events.some((event) => {
    if (event.type === "call.settled" && event.data.outcome === "abandoned") {
      const call = view.calls[event.data.callId];
      return call && callTurn(view, call) === turnId;
    }
    if (event.type !== "interaction.settled" || event.data.outcome === "accepted" || event.data.outcome === "declined")
      return false;
    const interaction = view.interactions[event.data.interactionId];
    return (
      interaction?.request.kind === "approval" &&
      projectCallInteractionBinding(sessionId, view, interaction)?.assistantMessageId === turnId
    );
  });
  for (const event of events) {
    if (event.type === "session.title-set") {
      const chunk = sessionTitleChunk(view, turnId);
      if (chunk) yield chunk;
      continue;
    }
    if (rebuild && event.type !== "interaction.settled" && event.type !== "interaction.opened") continue;
    if (event.type === "delivery.consumed") {
      const { deliveryId, parts } = event.data;
      const source = view.deliveries[deliveryId]?.source;
      const opensTurn = openingDelivery(view, event.data.turnId)?.deliveryId === deliveryId;
      if (
        event.data.turnId === turnId &&
        parts.length &&
        !opensTurn &&
        (isTurnFollowUp(source, turnId) || isVisibleAgentMessage(source))
      ) {
        yield {
          type: "steering-message",
          id: visibleDeliveryId({ deliveryId, source }),
          parts: projectRuntimeUserParts(parts, options) as Extract<
            UIMessageChunk,
            { type: "steering-message" }
          >["parts"],
        };
      }
      continue;
    }
    if (event.type === "task.started") {
      const call = view.calls[event.data.startedBy.callId];
      if (call && callTurn(view, call) === turnId) {
        const part = toolPart(view, call);
        if (isToolUIPart(part) && part.state === "output-available" && part.preliminary)
          yield { type: "tool-output-available", toolCallId: call.callId, output: part.output, preliminary: true };
      }
      continue;
    }
    if (event.type === "interaction.opened" || event.type === "interaction.settled") {
      const interaction = view.interactions[event.data.interactionId];
      if (!interaction) continue;
      const binding = projectCallInteractionBinding(sessionId, view, interaction);
      if (binding?.assistantMessageId === turnId) {
        yield { type: "data-interaction-binding", data: binding, transient: true } as UIMessageChunk;
      }
      if (rebuild || interaction.request.kind !== "approval" || !("callId" in interaction.subject)) continue;
      const call = view.calls[interaction.subject.callId];
      if (!call || callTurn(view, call) !== turnId) continue;
      if (event.type === "interaction.opened") {
        yield {
          type: "tool-approval-request",
          toolCallId: call.callId,
          approvalId: interaction.interactionId,
          reason: interaction.request.prompt,
        };
      } else if (interaction.outcome === "accepted" || interaction.outcome === "declined") {
        yield {
          type: "tool-approval-response",
          approvalId: interaction.interactionId,
          approved: interaction.outcome === "accepted",
          reason: interaction.reason,
        };
      }
      continue;
    }
    if (event.type !== "call.requested" && event.type !== "call.settled" && event.type !== "call.started") continue;
    const call = view.calls[event.data.callId];
    if (!call || callTurn(view, call) !== turnId) continue;
    const part = toolPart(view, call);
    if (!isToolUIPart(part)) continue;
    if (event.type === "call.requested") {
      yield {
        ...(call.inputError
          ? { type: "tool-input-error" as const, errorText: call.inputError.message }
          : { type: "tool-input-available" as const }),
        toolCallId: call.callId,
        toolName: call.capability.name,
        input: part.input,
        toolMetadata: part.toolMetadata,
        title: part.title,
        providerMetadata: part.callProviderMetadata,
        providerExecuted: part.providerExecuted,
      };
    } else if (event.type === "call.started") {
      if (
        call.taskId &&
        view.tasks[call.taskId]?.startedBy.callId !== call.callId &&
        part.state === "output-available" &&
        part.preliminary
      )
        yield { type: "tool-output-available", toolCallId: call.callId, output: part.output, preliminary: true };
    } else {
      if (call.inputError) continue;
      if (part.state === "output-available")
        yield {
          type: "tool-output-available",
          toolCallId: call.callId,
          output: part.output,
          providerMetadata: part.resultProviderMetadata,
        };
      if (part.state === "output-error")
        yield {
          type: "tool-output-error",
          toolCallId: call.callId,
          errorText: part.errorText,
          providerMetadata: part.resultProviderMetadata,
        };
      if (part.state === "output-denied") yield { type: "tool-output-denied", toolCallId: call.callId };
      if (companionParts(call, options).length === 0) continue;
      companions ??= turnCompanions(view, turnId, options);
      for (const companion of companions.get(call.callId) ?? []) {
        if (
          companion.type === "source-url" ||
          companion.type === "source-document" ||
          companion.type.startsWith("data-")
        )
          yield companion as UIMessageChunk;
      }
    }
  }
  if (rebuild) {
    const message = projectSessionUIMessages(view, options).find((m) => m.id === turnId);
    if (!message) throw new Error("Superseded request has no owning assistant message");
    yield { type: "reset-step" };
    let from = message.parts.length;
    while (from > 0 && message.parts[from - 1]?.type !== "step-start") from--;
    yield* replayParts(view, { ...message, parts: message.parts.slice(from) });
  }
}

export interface SessionUIStreamOptions extends SessionUIMessageProjectionOptions {
  readonly sessionId: string;
  readonly turnId: string;
  readonly initialModel?: { providerId: string; model: string };
  /** One Desktop IPC subscription can outlive a parked physical attempt. */
  readonly keepOpenWhileWaiting?: boolean;
  write(chunk: UIMessageChunk): void;
  publicError?(error: unknown): string;
}

/** One subscription to one logical assistant. Both hosts resume a verified
 * journal prefix before consuming any live chunks. A waiting IPC subscription
 * keeps its last published cursor across physical owners. */
export class SessionUIStream {
  static settingsChunk(
    settings: Pick<RuntimeSessionSettings, "providerId" | "authorizationMode"> & {
      readonly reasoningEffort: string;
      readonly revision: number | bigint;
    },
    effectiveAt: "next-step" | "current-step",
  ) {
    const { providerId, reasoningEffort, authorizationMode, revision } = settings;
    return {
      type: "data-session-settings",
      transient: true,
      data: { providerId, reasoningEffort, authorizationMode, settingsRevision: revision.toString(), effectiveAt },
    } as const satisfies UIMessageChunk;
  }

  #cursor?: RuntimeSessionProjection<SessionView>;
  constructor(private readonly options: SessionUIStreamOptions) {}
  get cursor() {
    return this.#cursor;
  }

  follow(
    session: StoredRuntimeSession,
    initial: RuntimeSessionProjection<SessionView>,
    turnId: string,
    signal?: AbortSignal,
    onCommit?: DeliverSessionLine,
  ) {
    return openSessionCommitPublisher({
      session,
      initial: this.attach(initial, turnId),
      turnId,
      signal,
      deliver: (line, view) => {
        this.deliver(line, view);
        return onCommit?.(line, view);
      },
    });
  }

  attach(initial: RuntimeSessionProjection<SessionView>, turnId: string) {
    const { options } = this;
    if (initial.sessionId !== options.sessionId || turnId !== options.turnId || !initial.view.turns[turnId])
      throw new Error("Session stream has no matching Turn");
    if (this.#cursor) {
      if (this.#cursor.position > initial.position) throw new Error("Session stream moved behind its published cursor");
      return this.#cursor;
    }
    const { view } = initial;
    const message = projectSessionUIMessages(view, options).find(
      (part) => part.id === turnId && part.role === "assistant",
    );
    if (!message) throw new Error("Session stream Turn is outside the selected conversation");
    for (const chunk of replaySessionAssistant(view, initial.sessionId, { ...message, metadata: this.#metadata(view) }))
      this.write(chunk);
    const title = sessionTitleChunk(view, turnId);
    if (title) this.write(title);
    this.#cursor = initial;
    return initial;
  }

  readonly write = (chunk: UIMessageChunk) => this.options.write(chunk);

  readonly deliver = (line: RuntimeSessionCommit["line"], view: SessionView) => {
    const { sessionId, turnId } = this.options;
    if (this.#cursor?.position !== view.position - 1) throw new Error("Non-contiguous session stream");
    for (const chunk of committedSessionChunks(line, view, sessionId, turnId, this.options)) this.write(chunk);
    this.#cursor = { sessionId, position: view.position, view };
  };

  #metadata(view: SessionView) {
    const { turnId, initialModel } = this.options;
    const turn = view.turns[turnId]!;
    return (
      assistantMetadata(view, turnId, this.options) ??
      (initialModel && {
        runId: turnId,
        ...initialModel,
        responseId: null,
        parentResponseId: null,
        historyRevision: turn.introducedAt,
        status: turn.status === "running" ? "streaming" : turn.outcome,
      })
    );
  }

  finish(status: "failed" | "cancelled" | "waiting" | "completed" | "interrupted") {
    if (status === "interrupted" || (status === "waiting" && this.options.keepOpenWhileWaiting)) return;
    const { turnId, publicError } = this.options;
    const { view } = this.#cursor!;
    const turn = view.turns[turnId]!;
    const messageMetadata = this.#metadata(view);
    const last = Object.values(view.modelRuns)
      .filter((r) => "turnId" in r.owner && r.owner.turnId === turnId)
      .sort((a, b) => b.introducedAt - a.introducedAt)[0];
    const finishReason =
      turn.outcome === "failed"
        ? "error"
        : turn.outcome === "cancelled"
          ? "interrupted"
          : status === "waiting"
            ? "tool-calls"
            : normalizeAssistantStepFinishReason(last?.finishReason ?? "stop");
    if (turn.outcome === "failed") {
      if (messageMetadata) this.write({ type: "message-metadata", messageMetadata });
      this.write({ type: "error", errorText: publicError?.(turn.error) ?? "Turn failed." });
    } else if (turn.outcome === "cancelled") {
      this.write({ type: "abort", reason: "cancelled" });
    }
    this.write({ type: "finish", finishReason, messageMetadata });
  }
}
