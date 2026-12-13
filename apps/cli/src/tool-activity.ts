import type { LocalStream } from "@repo/local-agent-runtime/bridge";

import { Box, Text, visibleWidth, truncateToWidth } from "#tui";

import { renderDiff } from "./diff";
import { fileCode, accent, bold, failure, muted, tool, warning, type ToolPalette } from "./theme";
import { clean, field, oneLine, renderTool } from "./tool-renderers";
import { VisualLinePreview } from "./visual-truncate";

type Chunk = NonNullable<LocalStream["segment"]>["chunks"][number];
export type ToolChunk = Extract<Chunk, { toolCallId: string } | { type: "tool-approval-response" }>;
export type ToolPart = Extract<
  LocalStream["sessionSnapshot"]["messages"][number]["parts"][number],
  { toolCallId: string }
>;

const toolLabels = new Map([
  ["bash", "终端命令"],
  ["read_file", "读取文件"],
  ["write_file", "写入文件"],
  ["apply_patch", "编辑文件"],
]);

export class ToolActivity extends Box {
  constructor(
    private readonly expanded: () => boolean,
    palette: ToolPalette,
  ) {
    super(1, 0);
    this.setBgFn((line) => palette.paint(this.tone, line));
    this.addChild({
      invalidate: () => {
        this.contentCache = undefined;
        this.heading.invalidate();
        this.preview?.invalidate();
        this.details?.invalidate();
      },
      render: (width) => this.renderContent(width),
    });
  }
  private expandedLabel?: string;
  private input?: unknown;
  private title?: string;
  private custom = false;
  private get tone() {
    if (this.status === "已完成") return "success";
    if (this.status.startsWith("失败") || this.status === "已拒绝" || this.status === "部分成功") return "error";
    return "pending";
  }
  private readonly heading = new Text("", 0, 0);
  private contentCache?: { width: number; expanded: boolean; lines: string[] };
  private file?: string;
  private summary = "";
  private outcome?: string;
  private command?: string;
  private label = "";
  status = "执行中";
  private name = "";
  private terminal = false;
  private details?: Text;
  private preview?: VisualLinePreview;
  private setDetail(value: string, format?: "code" | "patch", full?: string) {
    const text = clean(value).replace(/\n$/, "");
    const styled =
      format === "patch" ? renderDiff(text) : format === "code" && this.file ? fileCode(text, this.file) : text;
    this.details = new Text(full === undefined ? styled : clean(full).replace(/\n$/, ""), 0, 0);
    this.preview = new VisualLinePreview({
      text: styled,
      maxVisualLines: 5,
      keep: this.terminal ? "end" : "start",
      formatHint: (n) => muted("… 另有 " + n + " 行，Ctrl+O 展开"),
    });
  }
  private describeContent(result?: unknown, error?: string) {
    const { title, expandedTitle, body, expandedBody, summary, outcome } = renderTool(
      this.name,
      this.title,
      this.input,
      result,
    );
    this.label = title;
    this.outcome = outcome;
    this.expandedLabel = expandedTitle;
    this.summary = summary ? " · " + oneLine(summary) : "";
    const detail = (value?: string) => [error, value].filter(Boolean).join("\n");
    if (body || expandedBody || error) this.setDetail(detail(body), undefined, detail(expandedBody ?? body));
    else {
      this.preview = undefined;
      this.details = undefined;
    }
  }
  fail(message: string) {
    this.status = "失败";
    this.setDetail(message);
  }
  describe(name: string, part: ToolPart | Extract<ToolChunk, { toolName: string }>) {
    this.name = name;
    const agent = part.toolMetadata?.agent;
    const kind = field(agent, "uiKind");
    this.terminal = kind === "terminal" || name === "bash";
    const command = this.terminal && "input" in part ? field(part.input, "command") : undefined;
    const input = "input" in part ? part.input : undefined;
    this.custom = !this.terminal && !toolLabels.has(name);
    if (this.custom) {
      this.input = input;
      this.title = part.title;
      this.describeContent();
      return;
    }
    const path = field(input, "path");
    if (name === "apply_patch" && typeof input === "string") {
      this.setDetail("请求的改动\n" + input, "patch");
      const paths = [...input.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)];
      this.summary =
        (paths.length > 1 ? " · " + paths.length + " 个文件" : "") +
        "  +" +
        (input.match(/^\+/gm)?.length ?? 0) +
        " −" +
        (input.match(/^-/gm)?.length ?? 0);
      this.label = bold("编辑文件") + "  " + oneLine(paths[0]?.[1] ?? "");
      return;
    }
    if ((name === "read_file" || name === "write_file") && typeof path === "string") {
      this.file = path;
      this.label = bold(toolLabels.get(name)!) + "  " + oneLine(path);
      const content = field(input, "content");
      if (name === "write_file" && typeof content === "string") {
        this.setDetail(content, "code");
        this.summary = " · " + content.split("\n").length + " 行";
      }
      return;
    }
    this.command = typeof command === "string" ? clean(command).trim() : undefined;
    this.label = this.command
      ? bold("$ ") + oneLine(this.command)
      : bold(oneLine(part.title || toolLabels.get(name) || name));
  }

  result(output: unknown, preliminary?: boolean) {
    const status = field(output, "status");
    const data =
      status === "completed" || status === "partial"
        ? field(output, "data")
        : status === "running"
          ? field(output, "progress")
          : output;
    const code = this.terminal && field(data, "exit_code");
    const error = field(field(output, "error"), "message");
    const session = this.terminal && field(data, "session_id");
    if (this.custom)
      this.describeContent(
        status === "blocked" || status === "failed" ? undefined : data,
        typeof error === "string" ? error : undefined,
      );
    else {
      const log = this.terminal && field(data, "output");
      const detail = this.terminal
        ? log
        : this.name === "read_file"
          ? field(data, "content")
          : typeof data === "string"
            ? data
            : undefined;
      const path = this.terminal && field(field(data, "full_output"), "path");
      const notice = this.name === "read_file" && field(data, "notice");
      const start = field(data, "startLine"),
        end = field(data, "endLine"),
        total = field(data, "totalLines");
      if (
        this.name === "read_file" &&
        typeof start === "number" &&
        typeof end === "number" &&
        typeof total === "number"
      )
        this.summary = " · " + start + "–" + end + " / " + total + " 行";
      const seconds = field(data, "wall_time_seconds");
      if (this.terminal && typeof seconds === "number") this.summary = " · " + seconds.toFixed(2) + "s";
      const lines = [detail, typeof path === "string" ? "完整输出 " + path : notice].filter(
        (item): item is string => typeof item === "string" && !!item,
      );
      if (typeof error === "string") this.terminal ? lines.push(error) : lines.unshift(error);
      if (lines.length) this.setDetail(lines.join("\n"), this.name === "read_file" && !error ? "code" : undefined);
      else if (this.terminal || this.name === "read_file") {
        this.details = undefined;
        this.preview = undefined;
      }
    }
    if (preliminary || status === "running") {
      this.status = "执行中";
    } else if (status === "partial") this.status = "部分成功";
    else if (field(output, "ok") === false || field(data, "ok") === false) this.status = "失败";
    else if (typeof code === "number" && code !== 0) this.status = "失败（退出码 " + code + "）";
    else if (typeof session === "number") this.status = "进程运行中 #" + session;
    else {
      this.status = "已完成";
    }
  }

  private padded = true;
  override render(width: number) {
    const padded = width >= 4;
    if (this.padded !== padded) {
      this.padded = padded;
      this.setPaddingX(this.padded ? 1 : 0);
    }
    return super.render(width);
  }

  private renderContent(width: number) {
    const expanded = this.expanded();
    if (this.contentCache?.width === width && this.contentCache.expanded === expanded) return this.contentCache.lines;
    const paint =
      this.tone === "error" ? failure : this.tone === "success" ? muted : this.status === "执行中" ? accent : warning;
    const prefix = tool("◇") + "  ";
    const indent = width > 6 ? "   " : "";
    const bodyWidth = width - indent.length;
    const body = expanded ? this.details : this.preview;
    const bodyLines = body?.render(bodyWidth) ?? [];
    const room = Math.max(1, width - visibleWidth(prefix));
    const status = this.status === "已完成" && this.outcome ? this.outcome : this.status;
    let state = paint(status) + muted(this.summary);
    let title = expanded ? (this.command ? bold("$ ") + this.command : (this.expandedLabel ?? this.label)) : this.label;
    const clipped = visibleWidth(this.label) > room - visibleWidth(state) - 2;
    if (!expanded) {
      if ((clipped || this.command?.includes("\n")) && !this.preview?.hasHiddenLines && room - visibleWidth(state) > 24)
        state += muted("  Ctrl+O 展开");
      if (clipped) {
        const inline = room - visibleWidth(state) - 2;
        const firstWord = title.split(/\s+/, this.command ? 2 : 1).join(" ");
        title = truncateToWidth(title, inline >= visibleWidth(firstWord) ? inline : room, "…");
      }
    }
    const space = room - visibleWidth(title) - visibleWidth(state);
    const separator = space < 2 || title.includes("\n") ? "\n" : " ".repeat(space);
    this.heading.setText(prefix + title + separator + state);
    const lines = [...this.heading.render(width), ...bodyLines.map((line) => indent + line)];
    this.contentCache = { expanded, width, lines };
    return lines;
  }
}
