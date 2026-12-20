import type { LocalSessionSnapshot } from "@repo/runtime-local/bridge";
import { parsePartialJson } from "ai";

import { Container, getCapabilities, hyperlink, Image, Spacer, type TuiMouseEvent } from "#tui";

import { messageText, safeText } from "../../core/messages.ts";
import type { SessionChunk } from "../../core/session-stream.ts";
import { SETTINGS_DEFAULTS, type TerminalSettings } from "../../core/settings-defaults.ts";
import { clean } from "../../core/tools/render-utils.ts";
import { getToolRenderer } from "../../core/tools/renderers/index.ts";
import { field, toolResult, type ToolChunk, type ToolPart } from "../../core/tools/tool-result.ts";
import { AssistantMessageComponent } from "./components/assistant-message.ts";
import { CustomMessageComponent } from "./components/custom-message.ts";
import { isExpandable } from "./components/expandable-text.ts";
import { createMermaidMarkdownTransformer } from "./components/mermaid.ts";
import { ThemedText } from "./components/themed-text.ts";
import { ToolExecutionComponent } from "./components/tool-execution.ts";
import { turnSummary, TurnView } from "./components/turn-view.ts";
import { UserMessageComponent } from "./components/user-message.ts";
import { accent, colorEnabled, theme, muted } from "./theme/theme.ts";

type Part = LocalSessionSnapshot["messages"][number]["parts"][number];
type Source = Extract<Part, { type: "source-url" | "source-document" }>;
interface PendingTool {
  view: ToolExecutionComponent;
  renderer: string;
  partial?: { text: string; encoding: "json" | "text"; scheduled: boolean };
}
type AssistantContent = Extract<Part, { type: "text" | "reasoning" }>;
type LiveBlock = { part: AssistantContent; content: AssistantContent[]; view: AssistantMessageComponent };

export class Transcript extends Container {
  private streamingMessage?: LiveBlock;
  private readonly live = new Map<string, LiveBlock>();
  private readonly thoughts = new Map<string, LiveBlock>();
  private readonly calls = new Map<string, PendingTool>();
  private readonly approvals = new Map<string, string>();
  expanded = false;
  private current?: TurnView;
  private replyBeforeStep = "";
  onExpand?: (event: TuiMouseEvent) => void;
  private hoveredHeader?: ThemedText;
  readonly hoverHeader = (row?: ThemedText) => {
    if (row === this.hoveredHeader) return;
    this.hoveredHeader?.setCustomBgFn();
    this.hoveredHeader = row;
    // With no terminal palette the system theme leaves panel backgrounds transparent.
    row?.setCustomBgFn((text) =>
      theme.getBgAnsi("selectedBg") === "\x1b[49m" ? theme.inverse(text) : theme.bg("selectedBg", text),
    );
    this.refresh();
  };

  private turn() {
    if (!this.current) {
      this.current = new TurnView(this.expanded, this.fullscreen, this.onExpand, this.hoverHeader);
      this.addChild(this.current);
    }
    return this.current;
  }

  onChunk(chunk: SessionChunk) {
    if (chunk.type === "start-step") this.step();
    else if (chunk.type === "reset-step") this.resetStep();
    else if (chunk.type === "data-file") this.file(chunk.id, chunk.data);
    else if (chunk.type === "source-url" || chunk.type === "source-document") this.source(chunk);
    else if (chunk.type === "file") this.attachment(chunk.url, messageText([chunk]), chunk.mediaType);
    else if ("toolCallId" in chunk || chunk.type === "tool-approval-response") {
      this.tool(chunk);
    } else if (chunk.type === "reasoning-delta") this.thinking(chunk.delta, chunk.id);
    else if (chunk.type === "reasoning-end") this.endThinking(chunk.id);
    else if (chunk.type === "text-delta") this.assistant(chunk.delta, chunk.id);
    else if (chunk.type === "text-end") this.finish(chunk.id);
  }

  step() {
    this.streamingMessage = undefined;
    this.replyBeforeStep = this.lastReply;
    this.current?.boundary(true);
    this.reply = "";
  }

  resetStep() {
    this.streamingMessage = undefined;
    const removed = this.current?.resetStep();
    if (removed) {
      for (const blocks of [this.live, this.thoughts]) {
        for (const [id, block] of blocks) if (removed.has(block.view)) blocks.delete(id);
      }
      for (const [id, call] of this.calls)
        if (removed.has(call.view)) {
          call.partial = undefined;
          this.calls.delete(id);
        }
      for (const [id, call] of this.approvals) if (!this.calls.has(call)) this.approvals.delete(id);
    }
    this.reply = "";
    this.lastReply = this.replyBeforeStep;
    this.refresh();
  }

  file(id: string | undefined, data: unknown) {
    if (!data || typeof data !== "object" || !("workspace_path" in data) || typeof data.workspace_path !== "string")
      return;
    const path = safeText(data.workspace_path).replace(/\s+/gu, " ").trim();
    if (!path) return;
    this.turn().publication(
      id ?? path,
      field(data, "deleted") === true ? new Container() : new ThemedText(() => accent("File  ") + path, 1, 0),
    );
  }

  override clear() {
    this.cancelExpansion();
    this.hoverHeader();
    this.current = undefined;
    this.clearLive();
    this.replyBeforeStep = this.lastReply = "";
    super.clear();
  }

  private readonly markdownTransformers;
  get showThinking() {
    return !this.settings.hideThinkingBlock;
  }
  private reply = "";
  lastReply = "";
  constructor(
    private readonly refresh: () => void,
    private readonly fullscreen: () => boolean = () => false,
    private readonly cwd: () => string = process.cwd,
    private readonly settings: TerminalSettings = { ...SETTINGS_DEFAULTS },
  ) {
    super();
    this.markdownTransformers = [
      createMermaidMarkdownTransformer({
        getMode: () => this.settings.mermaidRenderingMode,
        get theme() {
          return colorEnabled ? theme : undefined;
        },
      }),
    ];
  }

  setOutputPad(padding: 0 | 1) {
    this.settings.outputPad = padding;
    for (const child of this.children) {
      if (child instanceof UserMessageComponent || child instanceof TurnView) child.setOutputPad(padding);
    }
    this.refresh();
  }

  toggleThinking() {
    this.settings.hideThinkingBlock = this.showThinking;
    for (const child of this.children) if (child instanceof TurnView) child.setHideThinkingBlock(!this.showThinking);
    this.refresh();
  }
  private block(type: "text" | "reasoning", delta: string, id?: string) {
    const text = safeText(delta);
    if (!text) return;
    const blocks = type === "text" ? this.live : this.thoughts;
    let current = id === undefined ? undefined : blocks.get(id);
    if (!current) {
      // Let the assistant component render consecutive parts of a single kind together.
      // Answers and reasoning stay separate so a folded turn can show only its final answer.
      const part: AssistantContent = { type, text: "" };
      if (this.streamingMessage?.part.type === type) {
        const { view, content } = this.streamingMessage;
        content.push(part);
        current = { part, view, content };
      } else {
        const view = new AssistantMessageComponent(
          undefined,
          !this.showThinking,
          undefined,
          undefined,
          this.settings.outputPad,
          this.markdownTransformers,
        );
        this.turn().addText(view, type === "reasoning");
        current = { part, view, content: [part] };
      }
      this.streamingMessage = current;
      if (id !== undefined) blocks.set(id, current);
    }
    current.part.text += text;
    current.part.state = id === undefined ? "done" : "streaming";
    current.view.updateContent(current.content, id !== undefined);
    if (type === "text") {
      this.reply += text;
      this.lastReply = this.reply;
    }
    this.refresh();
  }
  thinking(text: string, id?: string) {
    this.block("reasoning", text, id);
  }
  endThinking(id: string) {
    this.endBlock(this.thoughts, id);
  }
  private endBlock(blocks: Map<string, LiveBlock>, id: string, refresh = true) {
    const block = blocks.get(id);
    if (!block) return;
    blocks.delete(id);
    block.part.state = "done";
    if (block.content.some((part) => part.state === "streaming")) return;
    block.view.updateContent(block.content, false);
    if (refresh) this.refresh();
  }
  assistant(text: string, id?: string) {
    this.block("text", text, id);
  }

  notice(text: string) {
    const message = safeText(text).trim();
    if (message) this.addChild(new ThemedText(() => muted(message), 1, 0));
    this.refresh();
  }
  private expansion?: NodeJS.Immediate;
  cancelExpansion() {
    if (this.expansion) clearImmediate(this.expansion);
    this.expansion = undefined;
  }
  toggleTools(followingWidth?: number) {
    this.cancelExpansion();
    this.hoverHeader();
    this.expanded = !this.expanded;
    if (!this.expanded || !followingWidth) {
      for (const child of this.children) if (isExpandable(child)) child.setExpanded(this.expanded);
      this.refresh();
      return;
    }

    // While following the tail, render the latest turns first. Yield between
    // frames for typing, cancellation and stream delivery during cold highlighting.
    let index = this.children.length;
    const expand = () => {
      this.expansion = undefined;
      const deadline = performance.now() + 16;
      while (index > 0) {
        const child = this.children[--index];
        if (!child || !isExpandable(child)) continue;
        child.setExpanded(true);
        child.render(followingWidth);
        if (index && performance.now() >= deadline) {
          this.expansion = setImmediate(expand);
          break;
        }
      }
      this.refresh();
    };
    expand();
  }

  private call(id: string, name: string, part: ToolPart | Extract<ToolChunk, { toolName: string }>) {
    let call = this.calls.get(id);
    if (!call) {
      this.reply = "";
      const renderer = field(part.toolMetadata?.agent, "uiKind") === "terminal" ? "bash" : name;
      const view = new ToolExecutionComponent(
        part.title || name,
        undefined,
        getToolRenderer(renderer),
        { requestRender: this.refresh },
        this.cwd(),
        this.settings.outputPad,
      );
      this.streamingMessage = undefined;
      this.turn().addProcess(view);
      call = { view, renderer };
      this.calls.set(id, call);
    }
    if (part.type === "tool-input-start" && !("state" in part)) {
      call.partial = { text: "", encoding: part.inputEncoding ?? "json", scheduled: false };
    } else if ("input" in part) {
      call.partial = undefined;
      call.view.updateArgs(part.input);
      if (!("state" in part) || part.state !== "input-streaming") call.view.setArgsComplete();
    }
    return call;
  }

  private updatePartialInput(call: PendingTool, delta: string) {
    const partial = call.partial;
    if (!partial) return;
    partial.text += delta;
    if (partial.encoding === "text") {
      call.view.updateArgs(partial.text);
      return;
    }
    if (partial.scheduled) return;
    partial.scheduled = true;
    // Parse a burst once. A canonical input, reset or replacement wins over a late parse.
    setImmediate(async () => {
      if (call.partial !== partial) return;
      partial.scheduled = false;
      const input = partial.text;
      const { value } = await parsePartialJson(input);
      if (call.partial === partial && partial.text === input && value !== undefined) call.view.updateArgs(value);
    });
  }
  private result(call: PendingTool, output: unknown, preliminary?: boolean) {
    call.partial = undefined;
    call.view.updateResult(toolResult(output, call.renderer), preliminary || field(output, "status") === "running");
  }
  private fail(call: PendingTool, message: string) {
    call.partial = undefined;
    call.view.updateResult({ text: clean(message), isError: true });
  }
  tool(chunk: ToolChunk) {
    const id = chunk.type === "tool-approval-response" ? this.approvals.get(chunk.approvalId) : chunk.toolCallId;
    if (!id) return;
    const call = "toolName" in chunk ? this.call(id, chunk.toolName, chunk) : this.calls.get(id);
    if (!call) return;
    switch (chunk.type) {
      case "tool-input-delta":
        this.updatePartialInput(call, chunk.inputTextDelta);
        break;
      case "tool-output-available":
        this.result(call, chunk.output, chunk.preliminary);
        break;
      case "tool-input-error":
      case "tool-output-error":
        this.fail(call, chunk.errorText);
        break;
      case "tool-output-denied":
        this.fail(call, "Tool execution denied");
        break;
      case "tool-approval-request":
        this.approvals.set(chunk.approvalId, id);
        break;
      case "tool-approval-response":
        this.approvals.delete(chunk.approvalId);
        if (!chunk.approved) this.fail(call, "Tool execution denied");
        break;
    }
    this.refresh();
  }
  private savedTool(part: ToolPart) {
    const call = this.call(part.toolCallId, part.type === "dynamic-tool" ? part.toolName : part.type.slice(5), part);
    if (part.state === "output-available") this.result(call, part.output, part.preliminary);
    else if (part.state === "output-error") this.fail(call, part.errorText);
    else if (part.state === "output-denied" || (part.state === "approval-responded" && !part.approval.approved))
      this.fail(call, "Tool execution denied");
    else if (part.state === "approval-requested") this.approvals.set(part.approval.id, part.toolCallId);
  }
  supplement(text: string) {
    this.reply = "";
    this.streamingMessage = undefined;
    this.turn().addProcess(
      new CustomMessageComponent({ customType: "Steering", content: safeText(text) }, this.settings.outputPad),
    );
    this.refresh();
  }
  user(text: string) {
    if (this.children.length) this.addChild(new Spacer(1));
    this.addChild(
      new UserMessageComponent(safeText(text), undefined, this.settings.outputPad, this.markdownTransformers),
    );
    this.refresh();
  }

  history({ parts, metadata }: LocalSessionSnapshot["messages"][number]) {
    for (const part of parts) {
      if (part.type === "text") this.assistant(part.text);
      else if (part.type === "reasoning") this.thinking(part.text);
      else if (part.type === "steering-message") this.supplement(messageText(part.parts));
      else if ("toolCallId" in part) this.savedTool(part);
      else if (part.type === "step-start") this.step();
      else if (part.type === "data-file") this.file(part.id, part.data);
      else if (part.type === "source-url" || part.type === "source-document") this.source(part);
      else if (part.type === "file") this.attachment(part.url, messageText([part]), part.mediaType);
    }
    this.complete(metadata);
  }

  source(part: Source) {
    const details = part.type === "source-url" ? part.url : (part.filename ?? part.mediaType);
    const title = safeText(part.title ?? "");
    const target = safeText(details).replace(/\s+/g, " ");
    const label = title && title !== target ? title + " · " + target : target;
    const text =
      part.type === "source-url" && /^https?:\/\//i.test(target) && getCapabilities().hyperlinks
        ? hyperlink(label, target)
        : label;
    this.streamingMessage = undefined;
    this.turn().file("source:" + part.sourceId, new ThemedText(() => accent("Source  ") + text, 1, 0));
    this.refresh();
  }

  attachment(url: string, label: string, mediaType: string) {
    const item = new Container();
    item.addChild(new ThemedText(() => muted(safeText(label)), 1, 0));
    const prefix = "data:" + mediaType + ";base64,";
    if (/^image\/(?:png|jpeg|gif|webp)$/.test(mediaType) && url.startsWith(prefix)) {
      const data = url.slice(prefix.length);
      if (/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
        let image: Image | undefined;
        let widthCells: number | undefined;
        item.addChild({
          invalidate: () => image?.invalidate(),
          render: (width) => {
            if (!this.settings.showImages) return [];
            if (!image || widthCells !== this.settings.imageWidthCells) {
              widthCells = this.settings.imageWidthCells;
              image = new Image(
                data,
                mediaType,
                { fallbackColor: muted },
                { maxWidthCells: widthCells, imageId: image?.getImageId() },
              );
            }
            return image.render(width);
          },
        });
      }
    }
    this.streamingMessage = undefined;
    this.turn().file(url, item);
    this.refresh();
  }
  private clearLive() {
    this.streamingMessage = undefined;
    this.reply = "";
    for (const blocks of [this.live, this.thoughts]) {
      for (const id of blocks.keys()) this.endBlock(blocks, id, false);
    }
    for (const call of this.calls.values()) call.partial = undefined;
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
    if (id !== undefined) return this.endBlock(this.live, id);
    this.current = undefined;
    this.replyBeforeStep = this.lastReply;
    this.clearLive();
    this.refresh();
  }
}
