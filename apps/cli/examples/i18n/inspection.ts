import { getToolName, isToolUIPart, type UIMessage } from "ai";
import { z } from "zod";

import { field } from "../../src/core/tools/tool-result.ts";

const prefix = "mcp__playwright__browser_";

export function openedTarget(messages: UIMessage[], target: URL) {
  return messages
    .flatMap((m) => m.parts)
    .filter(isToolUIPart)
    .some(
      (part) =>
        getToolName(part) === prefix + "tabs" &&
        field(part.input, "action") === "new" &&
        field(part.input, "url") === target.href &&
        part.state === "output-available" &&
        field(part.output, "status") === "completed",
    );
}

export function decision(name: string, input: unknown, target: URL, site: boolean, opened: boolean) {
  if (!name.startsWith(prefix) || field(input, "filename") !== undefined) return "deny";
  const action = name.slice(prefix.length);
  if (action === "tabs") {
    if (field(input, "action") === "list") return site ? "ask" : "allow";
    if (!opened && field(input, "action") === "new" && field(input, "url") === target.href)
      return site ? "ask" : "allow";
    return "deny";
  }
  if (!opened) return "deny";
  switch (action) {
    case "snapshot":
    case "take_screenshot":
    case "resize":
    case "click":
    case "select_option":
    case "hover":
      return site ? "ask" : "allow";
    case "evaluate":
      return site ? "ask" : "deny";
    default:
      return "deny";
  }
}

const screenshot = z.object({
  type: z.literal("image"),
  mimeType: z.enum(["image/png", "image/jpeg"]),
  data: z.base64().min(1),
});

export function collectEvidence(messages: UIMessage[]) {
  const parts = messages.filter((m) => m.role === "assistant").flatMap((m) => m.parts);
  const calls = parts.filter(isToolUIPart).map((part) => ({
    name: getToolName(part),
    state: part.state,
    status: field(part.output, "status"),
  }));
  const images: { file: string; bytes: Buffer }[] = [];
  let report = "";
  for (const part of parts) {
    if (part.type === "text" && images.length) report += part.text + "\n";
    if (!isToolUIPart(part) || getToolName(part) !== prefix + "take_screenshot" || part.state !== "output-available")
      continue;
    if (field(part.output, "status") !== "completed") continue;
    const content = field(field(part.output, "data"), "content");
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      const result = screenshot.safeParse(block);
      if (!result.success) continue;
      const { data, mimeType } = result.data;
      images.push({
        file: `screen-${images.length + 1}.${mimeType === "image/png" ? "png" : "jpg"}`,
        bytes: Buffer.from(data, "base64"),
      });
    }
  }
  return { calls, images, report: report.trim() };
}
