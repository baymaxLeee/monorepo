import type {
  LocalEvent,
  LocalInteractionBinding,
  LocalInteractionResponseCommand,
  LocalSessionState,
  LocalSessionSummary,
  LocalStream,
  LocalUserMessagePart,
} from "@repo/local-agent-runtime/bridge";

import { imageLabel } from "./composer";
import { answerCommand, answerQuestions, interactionChoices, presentInteraction, questions } from "./interactions";
import type { Terminal } from "./terminal";

export function safeText(text: string) {
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, "");
}

type Part = LocalStream["sessionSnapshot"]["messages"][number]["parts"][number] | LocalUserMessagePart;

export function messageText(parts: readonly Part[], interactive = true) {
  let images = 0;
  return parts
    .map((part) => {
      if (part.type === "text") return part.text;
      if (interactive && part.type === "file" && part.mediaType.startsWith("image/")) return imageLabel(++images);
      if (part.type === "file") return "[附件 " + (part.filename ?? part.mediaType) + "]";
      return "";
    })
    .join("");
}

type StreamEvent = Extract<LocalEvent, { type: "stream" }>;
type UI = { terminal: Terminal; respond: (command: LocalInteractionResponseCommand) => void };

export class Output {
  private segment: string | null = null;
  private lastMessageId: string | null = null;
  private next = 0;
  private readonly pending = new Map<string, LocalInteractionBinding>();
  private readonly inputs = new Map<string, unknown>();
  private displayed?: LocalInteractionBinding;
  snapshot?: LocalSessionState;
  get turnId() {
    return this.snapshot?.turnId ?? null;
  }
  get activeTurn() {
    return this.status === "running" || this.status === "waiting" ? this.turnId : null;
  }
  get status() {
    return this.snapshot?.status ?? null;
  }
  get error() {
    return this.snapshot?.error ?? null;
  }
  constructor(
    private readonly json: boolean,
    private readonly ui?: UI,
  ) {}
  private print(value: unknown, text: string, diagnostic = false) {
    if (this.json) process.stdout.write(JSON.stringify(value) + "\n");
    else if (this.ui) this.ui.terminal.transcript.notice(text);
    else (diagnostic ? process.stderr : process.stdout).write(safeText(text));
  }
  session(id: string) {
    if (!this.ui) this.print({ type: "session", id }, "会话 " + id + "\n", true);
  }
  summary(item: LocalSessionSummary) {
    this.print({ type: "summary", item }, [item.id, item.title, item.workspace].join("\t") + "\n");
  }
  notice(message: string) {
    this.print({ type: "notice", message }, message + "\n", true);
  }
  reportError(message: string) {
    if (this.ui) this.ui.terminal.transcript.error(message);
    else this.notice(message);
  }
  state(snapshot: LocalSessionState) {
    const previous = this.snapshot;
    this.snapshot = snapshot;
    const { turnId, status, error, providerId, reasoningEffort, authorizationMode, pendingInputs } = snapshot;
    if (this.ui) {
      const { terminal } = this.ui;
      for (const input of pendingInputs) {
        if (
          input.state === "not_delivered" &&
          !previous?.pendingInputs.some((item) => item.id === input.id && item.state === input.state)
        )
          this.notice(
            "补充未送达 · " +
              (input.parts ? messageText(input.parts) : input.text) +
              (input.reason ? " · " + input.reason : ""),
          );
      }
      terminal.update(snapshot);
      if (error && error !== previous?.error) {
        if (status === "cancelled") terminal.transcript.notice(error);
        else terminal.transcript.error(error);
      }
      return;
    }
    this.print(
      { type: "state", turnId, status, error, providerId, reasoningEffort, authorizationMode, pendingInputs },
      error ? error + "\n" : "",
      true,
    );
  }
  private resetInteractions() {
    this.pending.clear();
    if (this.ui?.terminal.interaction) this.ui.terminal.dismiss();
    this.displayed = undefined;
  }
  refresh(snapshot: LocalStream["sessionSnapshot"]) {
    this.state(snapshot);
    this.resetInteractions();
    for (const binding of snapshot.interactionBindings) this.binding(binding);
  }
  start(segment: string | null, next = 0) {
    this.ui?.terminal.turnStart();
    this.segment = segment;
    this.next = next;
    this.resetInteractions();
    this.inputs.clear();
    this.ui?.terminal.transcript.finish();
  }
  attach({ sessionSnapshot: snapshot, segment }: LocalStream) {
    this.start(segment?.id ?? null, segment?.nextIndex);
    this.state(snapshot);
    if (!this.ui)
      this.print({ type: "workspace", workspace: snapshot.workspace }, "项目 " + snapshot.workspace + "\n", true);
    const offset = snapshot.messages.findIndex((message) => message.id === this.lastMessageId) + 1;
    for (const message of snapshot.messages.slice(offset)) {
      if (this.ui && message.role === "assistant") {
        this.ui.terminal.transcript.history(message);
        continue;
      }
      const text = messageText(message.parts, Boolean(this.ui));
      if (!text) continue;
      if (this.ui && message.role === "user") this.ui.terminal.transcript.user(text);
      else this.print({ type: "history", id: message.id, role: message.role, text }, message.role + "> " + text + "\n");
    }
    this.lastMessageId = snapshot.messages.at(-1)?.id ?? null;
    for (const chunk of segment?.chunks ?? []) this.chunk(chunk);
    for (const binding of snapshot.interactionBindings) this.binding(binding);
  }
  private binding(binding: LocalInteractionBinding) {
    const id = binding.interactionId;
    this.ui?.terminal.transcript.interaction(binding);
    if (binding.status !== "open") {
      this.pending.delete(id);
      if (this.displayed?.interactionId === id) {
        if (this.ui?.terminal.interaction === id) this.ui.terminal.dismiss();
        this.displayed = undefined;
        this.notice("交互已处理");
      }
      return;
    }
    if (this.pending.get(id)?.subjectRevision === binding.subjectRevision) return;
    this.pending.set(id, binding);
    if (this.ui) return;
    const { prompt, allowFreeform, display } = binding.request;
    const input = this.inputs.get(binding.toolCallId);
    const items = questions(input);
    const commands = interactionChoices(binding).map((o) => "/choose " + id + " " + o.id + "  " + o.label);
    if (items) commands.push("/answer " + id + " " + items.map((q) => q.question).join(" | "));
    else if (allowFreeform || display === "text") commands.push("/answer " + id + " 文本");
    if (!commands.length) commands.push("请在桌面端处理此交互");
    this.print(
      { type: "interaction", binding, questions: items },
      "\n" + prompt + "\n" + commands.join("\n") + "\n",
      true,
    );
  }
  present(force = false) {
    if (!this.ui || this.ui.terminal.busy) return;
    const binding = this.pending.values().next().value;
    if (!binding) {
      if (force) this.notice("没有待处理的请求");
      return;
    }
    if (!force && binding === this.displayed) return;
    if (binding.request.kind === "question" && !this.inputs.has(binding.toolCallId) && !force) return;
    this.displayed = binding;
    if (presentInteraction(this.ui.terminal, binding, this.inputs.get(binding.toolCallId), this.ui.respond))
      this.ui.terminal.interaction = binding.interactionId;
    else this.notice(binding.request.prompt + " · 请在桌面端处理");
  }
  response(text: string): LocalInteractionResponseCommand {
    const [verb, id, ...args] = text.split(/\s+/);
    const binding = this.pending.get(id!);
    if (!binding || !args.length) throw new Error("请指定当前待处理的交互和回答");
    const { request } = binding;
    const answer = args.join(" ");
    if (verb === "/answer" && request.kind === "question")
      return answerQuestions(binding, this.inputs.get(binding.toolCallId), answer.split(/\s+\|\s+/));
    if (verb === "/choose") {
      const choice = interactionChoices(binding).find((item) => item.id === answer);
      if (!choice) throw new Error("回答不在当前请求的选项内");
      return answerCommand(binding, choice.value);
    }
    if (!request.allowFreeform && request.display !== "text") throw new Error("回答不在当前请求的选项内");
    return answerCommand(binding, { text: answer });
  }
  private chunk(chunk: NonNullable<StreamEvent["chunk"]>) {
    if (chunk.type === "start") this.ui?.terminal.turnStart(chunk.messageMetadata);
    else if (chunk.type === "data-interaction-binding") this.binding(chunk.data as LocalInteractionBinding);
    else if (chunk.type === "start-step") this.ui?.terminal.transcript.step();
    else if (chunk.type === "reset-step") this.ui?.terminal.transcript.resetStep();
    else if (chunk.type === "finish") {
      this.ui?.terminal.turnStart();
      this.ui?.terminal.transcript.complete(chunk.messageMetadata);
    } else if (chunk.type === "data-file") this.ui?.terminal.transcript.file(chunk.id, chunk.data);
    else if (chunk.type === "file") this.ui?.terminal.transcript.attachment(chunk.url, messageText([chunk]));
    else if ("toolCallId" in chunk || chunk.type === "tool-approval-response") {
      if (chunk.type === "tool-input-available") this.inputs.set(chunk.toolCallId, chunk.input);
      if (this.ui) {
        const { transcript } = this.ui.terminal;
        transcript.tool(chunk);
        if (chunk.type === "tool-input-available") {
          for (const binding of this.pending.values())
            if (binding.toolCallId === chunk.toolCallId) transcript.interaction(binding);
        }
      } else if (chunk.type === "tool-input-start") this.print(chunk, "\n工具 " + chunk.toolName + "\n", true);
    } else if (chunk.type === "reasoning-delta") this.ui?.terminal.transcript.thinking(chunk.delta, chunk.id);
    else if (chunk.type === "reasoning-end") this.ui?.terminal.transcript.endThinking(chunk.id);
    else if (chunk.type === "text-delta") {
      if (this.ui) this.ui.terminal.transcript.assistant(chunk.delta, chunk.id);
      else this.print(chunk, chunk.delta);
    } else if (chunk.type === "text-end") this.ui?.terminal.transcript.finish(chunk.id);
    else if (chunk.type === "steering-message") {
      if (this.ui) this.ui.terminal.delivered(chunk.id, messageText(chunk.parts));
      else
        this.print(
          chunk,
          "\n已投递 · " + chunk.parts.map((part) => (part.type === "text" ? part.text : "[附件]")).join("") + "\n",
          true,
        );
    }
  }
  receive(event: StreamEvent) {
    if (event.segmentId !== this.segment || event.index < this.next) return false;
    if (event.index !== this.next) throw new Error("本地消息流不连续，请使用 resume 重新打开会话");
    if (event.chunk === null) {
      if (this.turnId) this.lastMessageId = this.turnId;
      this.start(null);
      this.print({ type: "end", status: this.status }, "\n");
      return true;
    }
    this.next++;
    this.chunk(event.chunk);
    return false;
  }
}
