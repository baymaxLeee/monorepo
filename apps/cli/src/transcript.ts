import type { LocalSessionSnapshot, LocalInteractionBinding } from "@repo/local-agent-runtime/bridge";

import { Container, Markdown, Spacer, Text } from "#tui";

import { diagrams } from "./mermaid";
import { messageText, safeText } from "./output";
import { accent, assistant, failure, markdownTheme, muted, ToolPalette } from "./theme";
import { ToolActivity, type ToolChunk, type ToolPart } from "./tool-activity";
import { turnSummary, TurnView } from "./turn-view";

export class Transcript extends Container {
  readonly toolPalette = new ToolPalette();
  private readonly live = new Map<string, { source: string; view: Markdown }>();
  private readonly calls = new Map<string, ToolActivity>();
  private readonly approvals = new Map<string, string>();
  private expanded = false;
  private current?: TurnView;
  onExpand?: (width: number) => void;

  private turn() {
    if (!this.current) {
      if (this.children.length) this.addChild(new Spacer());
      this.current = new TurnView(this.expanded, () => this.showThinking, this.fullscreen, this.onExpand);
      this.addChild(this.current);
    }
    return this.current;
  }

  step() {
    this.current?.boundary(true);
    this.reply = "";
  }

  resetStep() {
    this.current?.resetStep();
    this.clearLive();
    this.refresh();
  }

  file(id: string | undefined, data: unknown) {
    if (!data || typeof data !== "object" || !("workspace_path" in data) || typeof data.workspace_path !== "string")
      return;
    const path = safeText(data.workspace_path).replace(/\s+/gu, " ").trim();
    if (!path) return;
    this.turn().file(id ?? path, accent("  文件  ") + path);
    this.refresh();
  }

  private showThinking = false;
  private readonly thoughts = new Map<string, { source: string; body: Text }>();
  private reply = "";
  lastReply = "";
  toggleThinking() {
    this.showThinking = !this.showThinking;
    this.refresh();
  }
  thinking(text: string, id?: string) {
    const delta = safeText(text);
    if (!delta) return;
    const live = id === undefined ? undefined : this.thoughts.get(id);
    if (live) {
      live.source += delta;
      live.body.setText(muted(live.source));
    } else {
      const row = this.turn().row("thinking");
      row.addChild(new Text(muted("◇ 思考  Ctrl+T"), 0, 0));
      const body = new Text(muted(delta), 1, 0);
      if (id !== undefined) this.thoughts.set(id, { body, source: delta });
      row.addChild({ invalidate: () => body.invalidate(), render: (w) => (this.showThinking ? body.render(w) : []) });
    }
    this.refresh();
  }
  endThinking(id: string) {
    this.thoughts.delete(id);
  }
  constructor(
    private readonly refresh: () => void,
    private readonly fullscreen: () => boolean = () => false,
  ) {
    super();
  }

  private row(text: string, target: Container = this, body?: Markdown, prompt = false) {
    if (prompt && this.children.length) target.addChild(new Spacer());
    const label = new Text(text, 0, 0);
    if (body || prompt) {
      target.addChild({
        invalidate: () => label.invalidate(),
        render: (w) => label.render(w).map((line, i) => (i || !this.fullscreen() ? line : "\x1b]133;A\x07" + line)),
      });
    } else target.addChild(label);
    if (body) target.addChild(body);
    this.refresh();
  }

  notice(text: string) {
    const message = safeText(text).trim();
    if (message) this.row(muted("  " + message));
  }

  error(text: string) {
    this.row(failure("! " + safeText(text)));
  }

  toggleTools() {
    this.expanded = !this.expanded;
    for (const child of this.children) if (child instanceof TurnView) child.setExpanded(this.expanded);
    this.refresh();
  }

  private call(id: string) {
    const existing = this.calls.get(id);
    if (existing) return existing;
    this.reply = "";
    const turn = this.turn();
    turn.boundary();
    const row = turn.row("process");
    const call = new ToolActivity(() => row.expanded, this.toolPalette);
    row.addTool(call, this.onExpand);
    this.calls.set(id, call);
    return call;
  }

  interaction({ toolCallId, request, status }: LocalInteractionBinding) {
    const call = this.calls.get(toolCallId);
    if (!call) return;
    const waiting = request.kind === "question" ? "待回答" : request.kind === "permission-grant" ? "待授权" : undefined;
    if (!waiting) return;
    if (status === "open" && call.status === "执行中") call.status = waiting;
    else if (status !== "open" && call.status === waiting) call.status = "执行中";
    else return;
    call.invalidate();
    this.refresh();
  }

  tool(chunk: ToolChunk) {
    if (chunk.type === "tool-input-delta") return;
    const id = chunk.type === "tool-approval-response" ? this.approvals.get(chunk.approvalId) : chunk.toolCallId;
    if (!id) return;
    const call = "toolName" in chunk ? this.call(id) : this.calls.get(id);
    if (!call) return;
    if ("toolName" in chunk) call.describe(chunk.toolName, chunk);
    if (chunk.type === "tool-output-available") call.result(chunk.output, chunk.preliminary);
    else if (chunk.type === "tool-input-error" || chunk.type === "tool-output-error") call.fail(chunk.errorText);
    else if (chunk.type === "tool-output-denied") call.status = "已拒绝";
    else if (chunk.type === "tool-approval-request") {
      this.approvals.set(chunk.approvalId, id);
      call.status = "待审批";
    } else if (chunk.type === "tool-approval-response") {
      this.approvals.delete(chunk.approvalId);
      call.status = chunk.approved ? "已授权" : "已拒绝";
    }
    call.invalidate();
    this.refresh();
  }

  private savedTool(part: ToolPart) {
    const call = this.call(part.toolCallId);
    call.describe(part.type === "dynamic-tool" ? part.toolName : part.type.slice(5), part);
    if (part.state === "output-available") call.result(part.output, part.preliminary);
    else if (part.state === "output-error") call.fail(part.errorText);
    else if (part.state === "output-denied") call.status = "已拒绝";
    else if (part.state === "approval-requested") call.status = "待审批";
    else if (part.state === "approval-responded") call.status = part.approval.approved ? "已授权" : "已拒绝";
    call.invalidate();
  }

  supplement(text: string) {
    this.reply = "";
    this.turn().boundary();
    this.row(accent("› 补充") + "  " + safeText(text), this.turn().row("process"));
  }

  user(text: string) {
    this.row(accent("› 你") + "  " + safeText(text), this, undefined, true);
  }

  history({ parts, metadata }: LocalSessionSnapshot["messages"][number]) {
    for (const part of parts) {
      if (part.type === "text") this.assistant(part.text);
      else if (part.type === "reasoning") this.thinking(part.text);
      else if (part.type === "steering-message") this.supplement(messageText(part.parts));
      else if ("toolCallId" in part) this.savedTool(part);
      else if (part.type === "step-start") this.step();
      else if (part.type === "data-file") this.file(part.id, part.data);
      else if (part.type === "file") this.attachment(part.url, messageText([part]));
    }
    this.complete(metadata);
  }

  attachment(url: string, label: string) {
    this.turn().file(url, muted("  " + safeText(label)));
    this.refresh();
  }

  // Keep one Markdown component per open text part. Previously rendered blocks
  // keep their layout while a split span, fence or table is still changing.
  assistant(text: string, id?: string) {
    const delta = safeText(text);
    if (!delta) return;
    this.reply += delta;
    this.lastReply = this.reply;
    const live = id === undefined ? undefined : this.live.get(id);
    if (live) {
      live.source += delta;
      live.view.setText(live.source);
      this.refresh();
      return;
    }
    const view: Markdown = new Markdown(delta, 1, 0, markdownTheme, undefined, {
      transform: (source, width) =>
        id !== undefined && this.live.get(id)?.view === view ? source : diagrams(source, width),
    });
    if (id !== undefined) this.live.set(id, { source: delta, view });
    this.row(assistant("● Baymax"), this.turn().row("text"), view);
  }

  private clearLive() {
    for (const part of this.live.values()) part.view.invalidate();
    this.reply = "";
    this.thoughts.clear();
    this.live.clear();
    this.calls.clear();
    this.approvals.clear();
  }

  complete(metadata: unknown) {
    const summary = turnSummary(metadata);
    if (summary && (this.current || summary.time || summary.status !== "completed")) this.turn().finish(summary);
    if (summary?.status === "completed" && this.reply) this.lastReply = this.reply;
    this.finish();
  }

  finish(id?: string) {
    if (id === undefined) {
      this.current = undefined;
      this.clearLive();
    } else {
      this.live.get(id)?.view.invalidate();
      this.live.delete(id);
    }
    this.refresh();
  }
}
