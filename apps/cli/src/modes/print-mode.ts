import type { LocalSessionSummary, LocalInteractionBinding } from "@repo/runtime-local/bridge";

import { questions, interactionChoices } from "../core/interactions.ts";
import { messageText, safeText } from "../core/messages.ts";
import type { TurnNotice, SessionMode, SessionMessage, SessionChunk } from "../core/session-stream.ts";
import type { SessionView } from "../core/settings.ts";
import { writeDiagnosticsToStderr } from "./diagnostics-stderr.ts";

export class PrintMode implements SessionMode {
  constructor(readonly json: boolean) {}
  print(value: unknown, text: string, diagnostic = false) {
    if (this.json) process.stdout.write(JSON.stringify(value) + "\n");
    else (diagnostic ? process.stderr : process.stdout).write(safeText(text));
  }
  onAccepted() {
    this.notice("追加指令已接纳，等待投递");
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
  diagnostic(notice: TurnNotice) {
    if (this.json) this.print({ type: "notice", ...notice }, "");
    else writeDiagnosticsToStderr([notice]);
  }
  reportError(message: string) {
    this.notice(message);
  }
  onState(snapshot: SessionView) {
    if (!snapshot.id) return;
    const { turnId, status, error, providerId, reasoningEffort, authorizationMode, pendingInputs } = snapshot;
    this.print(
      { type: "state", turnId, status, error, providerId, reasoningEffort, authorizationMode, pendingInputs },
      "",
      true,
    );
  }
  onWorkspace(workspace: string | null) {
    this.print({ type: "workspace", workspace }, "项目 " + workspace + "\n", true);
  }
  onHistory(message: SessionMessage) {
    const text = messageText(message.parts, false);
    if (text)
      this.print({ type: "history", id: message.id, role: message.role, text }, message.role + "> " + text + "\n");
  }
  onBinding(binding: LocalInteractionBinding, input: unknown) {
    if (binding.status !== "open") return;
    const id = binding.interactionId;
    const { prompt, allowFreeform, display } = binding.request;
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
  onChunk(chunk: SessionChunk) {
    if (chunk.type === "tool-input-start") this.print(chunk, "\n工具 " + chunk.toolName + "\n", true);
    else if (chunk.type === "text-delta") this.print(chunk, chunk.delta);
    else if (chunk.type === "data-context-compaction") {
      const { state } = chunk.data as { state: string };
      this.print(chunk, state === "started" ? "正在压缩上下文\n" : "上下文压缩完成\n", true);
    } else if (chunk.type === "data-session-settings") {
      const { effectiveAt } = chunk.data as { effectiveAt: string };
      this.print(chunk, effectiveAt === "next-step" ? "配置已更新，将在下次模型调用时生效\n" : "", true);
    } else if (chunk.type === "data-model-retry") {
      const { state, attempt, maxAttempts } = chunk.data as { state: string; attempt: number; maxAttempts: number };
      this.print(chunk, state === "retrying" ? `正在重试模型请求（${attempt}/${maxAttempts}）\n` : "", true);
    } else if (chunk.type === "steering-message")
      this.print(
        chunk,
        "\n已投递 · " + chunk.parts.map((part) => (part.type === "text" ? part.text : "[附件]")).join("") + "\n",
        true,
      );
  }
  onEnd(status: SessionView["status"] | null) {
    this.print({ type: "end", status }, "\n");
  }
}
