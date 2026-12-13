import type {
  LocalEvent,
  LocalInteractionBinding,
  LocalInteractionResponseCommand,
  LocalSessionState,
  LocalSessionSummary,
  LocalStream,
} from "@repo/local-agent-runtime/bridge";

import { answerCommand, answerQuestions, presentInteraction, questions } from "./interactions";
import { statusLine } from "./settings";
import type { Terminal } from "./terminal";

export function safeText(text: string) {
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, "");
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
    this.print({ type: "session", id }, "会话 " + id + "\n", true);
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
          this.notice("追加指令未投递 · " + (input.text || "附件") + (input.reason ? " · " + input.reason : ""));
      }
      terminal.status = statusLine(snapshot);
      terminal.running = !!this.activeTurn;
      terminal.refresh();
      if (error && error !== previous?.error) terminal.transcript.error(error);
      return;
    }
    this.print(
      { type: "state", turnId, status, error, providerId, reasoningEffort, authorizationMode, pendingInputs },
      error ? error + "\n" : "",
      true,
    );
  }
  start(segment: string | null, next = 0) {
    this.segment = segment;
    this.next = next;
    this.pending.clear();
    this.inputs.clear();
    this.ui?.terminal.transcript.finish();
    if (this.ui?.terminal.interaction) this.ui.terminal.dismiss();
    this.displayed = undefined;
  }
  attach({ sessionSnapshot: snapshot, segment }: LocalStream) {
    this.start(segment?.id ?? null, segment?.nextIndex);
    this.state(snapshot);
    this.print({ type: "workspace", workspace: snapshot.workspace }, "项目 " + snapshot.workspace + "\n", true);
    const offset = snapshot.messages.findIndex((message) => message.id === this.lastMessageId) + 1;
    for (const message of snapshot.messages.slice(offset)) {
      const text = message.parts
        .map((part) =>
          part.type === "text"
            ? part.text
            : part.type === "file"
              ? "[附件 " + (part.filename ?? part.mediaType) + "]"
              : "",
        )
        .join("");
      if (!text) continue;
      if (this.ui && message.role === "assistant") this.ui.terminal.transcript.assistant(text);
      else if (this.ui && message.role === "user") this.ui.terminal.transcript.user(text);
      else this.print({ type: "history", id: message.id, role: message.role, text }, message.role + "> " + text + "\n");
    }
    this.lastMessageId = snapshot.messages.at(-1)?.id ?? null;
    for (const chunk of segment?.chunks ?? []) this.chunk(chunk);
    for (const binding of snapshot.interactionBindings) this.binding(binding);
  }
  private binding(binding: LocalInteractionBinding) {
    const id = binding.interactionId;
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
    const { prompt, options, allowFreeform, display } = binding.request;
    const input = this.inputs.get(binding.toolCallId);
    const items = questions(input);
    const commands = options?.map((o) => "/choose " + id + " " + o.id + "  " + o.label) ?? [];
    if (items) commands.push("/answer " + id + " " + items.map((q) => q.question).join(" | "));
    else if (allowFreeform || display === "text") commands.push("/answer " + id + " 文本");
    if (!commands.length) commands.push("请在桌面端处理此交互");
    if (!this.ui)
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
    if (
      verb === "/choose"
        ? !request.options?.some((option) => option.id === answer)
        : !request.allowFreeform && request.display !== "text"
    )
      throw new Error("回答不在当前请求的选项内");
    return answerCommand(binding, verb === "/choose" ? { optionId: answer } : { text: answer });
  }
  private chunk(chunk: NonNullable<StreamEvent["chunk"]>) {
    if (chunk.type === "data-interaction-binding") this.binding(chunk.data as LocalInteractionBinding);
    else if (chunk.type === "tool-input-available") this.inputs.set(chunk.toolCallId, chunk.input);
    else if (chunk.type === "text-delta") {
      if (this.ui) this.ui.terminal.transcript.assistant(chunk.delta, chunk.id);
      else this.print(chunk, chunk.delta);
    } else if (chunk.type === "text-end") this.ui?.terminal.transcript.finish(chunk.id);
    else if (chunk.type === "tool-input-start") {
      if (this.ui) this.ui.terminal.transcript.tool(chunk.toolName);
      else this.print(chunk, "\n工具 " + chunk.toolName + "\n", true);
    } else if (chunk.type === "steering-message")
      this.print(
        chunk,
        "\n已投递 · " + chunk.parts.map((part) => (part.type === "text" ? part.text : "[附件]")).join("") + "\n",
        true,
      );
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
