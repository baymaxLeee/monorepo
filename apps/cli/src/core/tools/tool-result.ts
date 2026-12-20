import type { SessionMessage, SessionChunk } from "../session-stream.ts";
import { clean, type ToolResult } from "./render-utils.ts";

export type ToolChunk = Extract<SessionChunk, { toolCallId: string } | { type: "tool-approval-response" }>;
export type ToolPart = Extract<SessionMessage["parts"][number], { toolCallId: string }>;
export function field(value: unknown, key: string): unknown {
  return value && typeof value === "object" && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

export function text(value: unknown, key: string) {
  const item = field(value, key);
  return typeof item === "string" ? item : "";
}

// Both history and live calls use the public tool output, including progress and partial failures.
export function toolResult(output: unknown, renderer: string): ToolResult {
  const terminal = renderer === "bash";
  const status = field(output, "status");
  const data =
    status === "completed" || status === "partial"
      ? field(output, "data")
      : status === "running"
        ? field(output, "progress")
        : output;
  const failure = text(field(output, "error"), "message");
  const exitCode = terminal ? field(data, "exit_code") : undefined;
  const nonzero = typeof exitCode === "number" && exitCode !== 0;
  const isError =
    nonzero ||
    status === "failed" ||
    status === "partial" ||
    status === "blocked" ||
    field(output, "ok") === false ||
    field(data, "ok") === false;
  const seconds = terminal ? field(data, "wall_time_seconds") : undefined;
  const session = terminal ? field(data, "session_id") : undefined;
  const fullOutputPath = terminal ? text(field(data, "full_output"), "path") : "";
  let body: string;
  const completed = field(data, "progress");
  const files = field(data, "files");
  if (
    (renderer === "browser__code_mode" || renderer === "desktop__sequence") &&
    status === "running" &&
    typeof completed === "number" &&
    Number.isSafeInteger(completed) &&
    completed >= 0 &&
    text(data, "message")
  )
    body = `第 ${completed + 1} 步 · ${text(data, "message")}`;
  else if (Array.isArray(files) && files.length && files.every((file) => text(file, "workspace_path")))
    body = files.map((file) => text(file, "workspace_path")).join("\n");
  else if (terminal && typeof field(data, "output") === "string") body = text(data, "output");
  else if (renderer === "browser__snapshot" && field(data, "kind") === "unchanged") body = "页面无变化";
  else if (renderer === "browser__snapshot" && field(data, "kind") === "delta")
    body = text(data, "snapshot") || "页面结构已更新";
  else if (renderer === "browser__snapshot" && typeof field(data, "snapshot") === "string")
    body = text(data, "snapshot");
  else if (renderer === "read_file" && typeof field(data, "content") === "string")
    body = [text(data, "content"), text(data, "notice")].filter(Boolean).join("\n");
  else if (typeof data === "string") body = data;
  else body = failure && data === output ? "" : (JSON.stringify(data, null, 2) ?? "");
  return {
    text: clean(
      [
        body,
        failure,
        nonzero && `Command exited with code ${exitCode}`,
        typeof session === "number" && `Process running with session ID ${session}`,
      ]
        .filter(Boolean)
        .join("\n"),
    ),
    isError,
    durationMs: typeof seconds === "number" ? seconds * 1000 : undefined,
    fullOutputPath: fullOutputPath ? clean(fullOutputPath) : undefined,
  };
}
