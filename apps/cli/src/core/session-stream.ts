import type {
  LocalEvent,
  LocalUserMessagePart,
  LocalInteractionBinding,
  LocalInteractionResponseCommand,
  LocalStream,
} from "@repo/runtime-local/bridge";

import { answerCommand, answerQuestions, interactionChoices } from "./interactions.ts";
import type { SessionView } from "./settings.ts";

type StreamEvent = Extract<LocalEvent, { type: "stream" }>;
export type SessionChunk = NonNullable<StreamEvent["chunk"]>;
export type SessionMessage = LocalStream["sessionSnapshot"]["messages"][number];

export type TurnNotice = { level: "warning" | "error"; message: string; code: string };

function turnNotice(metadata: unknown): TurnNotice | undefined {
  const notice = (metadata as { notice?: TurnNotice } | undefined)?.notice;
  if (!notice || (notice.level !== "warning" && notice.level !== "error")) return;
  const { level, message, code } = notice;
  return typeof message === "string" && typeof code === "string" ? { level, message, code } : undefined;
}

// Both modes receive the same native snapshot and stream parts. Only the
// stream cursor owns ordering and the lifecycle of actionable requests.
export interface SessionMode {
  session?(id: string): void;
  onState(snapshot: SessionView, previous?: SessionView): void;
  onHistory(message: SessionMessage): void;
  resetHistory?(): void;
  onChunk(chunk: SessionChunk): void;
  onBinding?(binding: LocalInteractionBinding, input: unknown): void;
  onWorkspace?(workspace: string | null): void;
  onSegmentStart?(): void;
  onEnd?(status: SessionView["status"] | null): void;
  onAccepted?(): void;
  onUser?(parts: LocalUserMessagePart[]): void;
  notice(message: string): void;
  diagnostic(notice: TurnNotice): void;
  reportError(message: string): void;
  readonly busy?: boolean;
  dismissInteraction?(id: string): void;
  presentInteraction?(binding: LocalInteractionBinding, input: unknown): void;
}

export class SessionStream {
  private segment: string | null = null;
  private lastMessageId: string | null = null;
  private next = 0;
  private readonly pending = new Map<string, LocalInteractionBinding>();
  private readonly inputs = new Map<string, unknown>();
  private readonly stepCalls = new Set<string>();
  private displayed?: LocalInteractionBinding;
  snapshot?: SessionView;
  get turnId() {
    return this.snapshot?.turnId ?? null;
  }
  get activeTurn() {
    return this.status === "running" || this.status === "waiting" ? this.turnId : null;
  }
  get status() {
    return this.snapshot?.status ?? null;
  }
  private hasNotice = false;
  private streamError?: string;
  constructor(readonly mode: SessionMode) {}
  notice(message: string) {
    this.mode.notice(message);
  }
  reportError(message: string) {
    this.mode.reportError(message);
  }
  state(snapshot: SessionView) {
    const previous = this.snapshot;
    this.snapshot = snapshot;
    this.mode.onState(snapshot, previous);
  }
  private resetInteractions() {
    this.pending.clear();
    if (this.displayed) this.mode.dismissInteraction?.(this.displayed.interactionId);
    this.displayed = undefined;
  }
  refresh(snapshot: LocalStream["sessionSnapshot"]) {
    this.state(snapshot);
    this.resetInteractions();
    for (const binding of snapshot.interactionBindings) this.binding(binding);
  }
  start(segment: string | null, next = 0) {
    this.hasNotice = false;
    this.streamError = undefined;
    this.mode.onSegmentStart?.();
    this.segment = segment;
    this.next = next;
    this.resetInteractions();
    this.inputs.clear();
    this.stepCalls.clear();
  }
  attach({ sessionSnapshot: snapshot, segment }: LocalStream) {
    // The host returns a compacted projection, not an append-only chunk list.
    // Replace the visible branch if we still have a live projection or if
    // its previous tail no longer exists in the new history page.
    let offset = snapshot.messages.findIndex((message) => message.id === this.lastMessageId) + 1;
    if (this.mode.resetHistory && (this.segment !== null || (this.lastMessageId !== null && offset === 0))) {
      this.mode.resetHistory();
      offset = 0;
    }
    this.start(segment?.id ?? null, segment?.nextIndex);
    this.state(snapshot);
    this.mode.onWorkspace?.(snapshot.workspace);
    for (const message of snapshot.messages.slice(offset)) {
      this.mode.onHistory(message);
      const notice = message.role === "assistant" && turnNotice(message.metadata);
      if (notice) this.mode.diagnostic(notice);
    }
    this.lastMessageId = snapshot.messages.at(-1)?.id ?? null;
    for (const chunk of segment?.chunks ?? []) this.chunk(chunk);
    for (const binding of snapshot.interactionBindings) this.binding(binding);
  }
  private binding(binding: LocalInteractionBinding) {
    const id = binding.interactionId;
    if (binding.status !== "open") {
      this.mode.onBinding?.(binding, this.inputs.get(binding.toolCallId));
      this.pending.delete(id);
      if (this.displayed?.interactionId === id) {
        this.mode.dismissInteraction?.(id);
        this.displayed = undefined;
      }
      return;
    }
    if (this.pending.get(id)?.subjectRevision === binding.subjectRevision) return;
    this.pending.set(id, binding);
    this.mode.onBinding?.(binding, this.inputs.get(binding.toolCallId));
  }
  present(force = false) {
    if (!this.mode.presentInteraction || this.mode.busy) return;
    const binding = this.pending.values().next().value;
    if (!binding) {
      if (force) this.notice("No pending requests.");
      return;
    }
    if (!force && binding === this.displayed) return;
    if (binding.request.kind === "question" && !this.inputs.has(binding.toolCallId) && !force) return;
    this.displayed = binding;
    this.mode.presentInteraction(binding, this.inputs.get(binding.toolCallId));
  }
  response(text: string): LocalInteractionResponseCommand {
    const [verb, id, ...args] = text.split(/\s+/);
    const binding = this.pending.get(id!);
    if (!binding || !args.length) throw new Error("Specify the pending request and your answer.");
    const { request } = binding;
    const answer = args.join(" ");
    if (verb === "/answer" && request.kind === "question")
      return answerQuestions(binding, this.inputs.get(binding.toolCallId), answer.split(/\s+\|\s+/));
    if (verb === "/choose") {
      const choice = interactionChoices(binding).find((item) => item.id === answer);
      if (!choice) throw new Error("Choose one of the options for this request.");
      return answerCommand(binding, choice.value);
    }
    if (!request.allowFreeform && request.display !== "text")
      throw new Error("Choose one of the options for this request.");
    return answerCommand(binding, { text: answer });
  }
  private chunk(chunk: SessionChunk) {
    if (chunk.type === "start-step") this.stepCalls.clear();
    if (chunk.type === "reset-step") {
      for (const id of this.stepCalls) this.inputs.delete(id);
      for (const [id, binding] of this.pending) {
        if (!this.stepCalls.has(binding.toolCallId)) continue;
        this.pending.delete(id);
        if (this.displayed?.interactionId === id) {
          this.mode.dismissInteraction?.(id);
          this.displayed = undefined;
        }
      }
      this.stepCalls.clear();
    }
    if (chunk.type === "tool-input-start" || chunk.type === "tool-input-available")
      this.stepCalls.add(chunk.toolCallId);
    if (chunk.type === "data-interaction-binding") {
      this.binding(chunk.data as LocalInteractionBinding);
      return;
    }
    if (chunk.type === "tool-input-available") this.inputs.set(chunk.toolCallId, chunk.input);
    // The public diagnosis belongs to finish. A native error can precede it
    // and the session snapshot can repeat it after settlement.
    if (chunk.type === "error") this.streamError = chunk.errorText;
    this.mode.onChunk(chunk);
    if (chunk.type === "finish") {
      const notice = turnNotice(chunk.messageMetadata);
      this.hasNotice = !!notice;
      if (notice) this.mode.diagnostic(notice);
    }
    if (chunk.type === "tool-input-available" && this.mode.presentInteraction) {
      for (const binding of this.pending.values())
        if (binding.toolCallId === chunk.toolCallId) this.mode.onBinding?.(binding, chunk.input);
    }
  }
  receive(event: StreamEvent) {
    if (event.segmentId !== this.segment || event.index < this.next) return false;
    if (event.index !== this.next) throw new Error("Missing session events. Use comer resume to reconnect.");
    if (event.chunk === null) {
      if (this.turnId) this.lastMessageId = this.turnId;
      const status = this.hasNotice || this.streamError ? "error" : this.status;
      if (!this.hasNotice) {
        const error = this.streamError ?? this.snapshot?.error;
        if (status === "cancelled" && error) this.notice(error);
        else if (error) this.reportError(error);
        else if (status === "error" || status === "interrupted")
          this.notice("The task did not finish successfully. Check the session for details.");
      }
      this.start(null);
      this.mode.onEnd?.(status);
      return { status };
    }
    this.next++;
    this.chunk(event.chunk);
    return false;
  }
}
