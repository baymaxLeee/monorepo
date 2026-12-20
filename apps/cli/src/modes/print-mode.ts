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
    this.notice("Instructions queued for delivery.");
  }
  session(id: string) {
    this.print({ type: "session", id }, "Session " + id + "\n", true);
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
    this.print({ type: "workspace", workspace }, "Workspace " + workspace + "\n", true);
  }
  onHistory(message: SessionMessage) {
    const text = messageText(message.parts, false);
    const files = message.parts.filter((part) => part.type === "data-file");
    if (text || (this.json && files.length))
      this.print(
        { type: "history", id: message.id, role: message.role, text, ...(files.length && { files }) },
        message.role + "> " + text + "\n",
      );
  }
  onBinding(binding: LocalInteractionBinding, input: unknown) {
    if (binding.status !== "open") return;
    const id = binding.interactionId;
    const { prompt, allowFreeform, display } = binding.request;
    const items = questions(input);
    const commands = interactionChoices(binding).map((o) => "/choose " + id + " " + o.id + "  " + o.label);
    if (items) commands.push("/answer " + id + " " + items.map((q) => q.question).join(" | "));
    else if (allowFreeform || display === "text") commands.push("/answer " + id + " TEXT");
    if (!commands.length) commands.push("Respond in the desktop app.");
    this.print(
      { type: "interaction", binding, questions: items },
      "\n" + prompt + "\n" + commands.join("\n") + "\n",
      true,
    );
  }
  onChunk(chunk: SessionChunk) {
    if (chunk.type === "tool-input-start") this.print(chunk, "\nTool " + chunk.toolName + "\n", true);
    else if (chunk.type === "text-delta") this.print(chunk, chunk.delta);
    else if (chunk.type === "data-file" && this.json) this.print(chunk, "");
    else if (chunk.type === "data-context-compaction") {
      const { state } = chunk.data as { state: string };
      this.print(chunk, state === "started" ? "Compacting context\n" : "Context compacted\n", true);
    } else if (chunk.type === "data-session-settings") {
      const { effectiveAt } = chunk.data as { effectiveAt: string };
      this.print(chunk, effectiveAt === "next-step" ? "Settings will apply on the next model call\n" : "", true);
    } else if (chunk.type === "data-model-retry") {
      const { state, attempt, maxAttempts } = chunk.data as { state: string; attempt: number; maxAttempts: number };
      this.print(chunk, state === "retrying" ? `Retrying model request (${attempt}/${maxAttempts})\n` : "", true);
    } else if (chunk.type === "steering-message")
      this.print(
        chunk,
        "\nDelivered · " +
          chunk.parts.map((part) => (part.type === "text" ? part.text : "[Attachment]")).join("") +
          "\n",
        true,
      );
  }
  onEnd(status: SessionView["status"] | null) {
    this.print({ type: "end", status }, "\n");
  }
}
