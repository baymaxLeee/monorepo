import { getToolName, isToolUIPart, type UIMessage } from "ai";
import { z } from "zod";

import { field } from "../../src/core/tools/tool-result.ts";

const prefix = "browser__";

export function openedTarget(messages: UIMessage[], target: URL) {
  return messages
    .flatMap((m) => m.parts)
    .filter(isToolUIPart)
    .some(
      (part) =>
        getToolName(part) === prefix + "open" &&
        field(part.input, "isolated") === true &&
        field(part.input, "url") === target.href &&
        part.state === "output-available" &&
        field(part.output, "status") === "completed",
    );
}

export function decision(name: string, input: unknown, target: URL, site: boolean, opened: boolean) {
  if (!name.startsWith(prefix) || field(input, "path") !== undefined) return "deny";
  const action = name.slice(prefix.length);
  if (action === "open") {
    if (opened || field(input, "url") !== target.href || field(input, "isolated") !== true) return "deny";
    return site ? "ask" : "allow";
  }
  if (!opened) return "deny";
  switch (action) {
    case "code_mode":
    case "close":
    case "snapshot":
    case "screenshot":
    case "click":
    case "select":
    case "hover":
      return site ? "ask" : "allow";
    case "eval":
      return site ? "ask" : "deny";
    default:
      return "deny";
  }
}

const publishedImage = z.object({
  media_type: z.string().startsWith("image/"),
  workspace_path: z.string().regex(/^screenshots\/[^/\\\p{Cc}]+\.(?:png|jpe?g|webp)$/iu),
});
const programSteps = z.array(z.string());

export function collectEvidence(messages: UIMessage[]) {
  const parts = messages.findLast((message) => message.role === "assistant")?.parts ?? [];
  const calls = parts.filter(isToolUIPart).map((part) => {
    const name = getToolName(part);
    const status = field(part.output, "status");
    const steps =
      name === prefix + "code_mode" && part.state === "output-available" && status === "completed"
        ? programSteps.parse(field(field(part.output, "data"), "steps"))
        : [];
    return { name, state: part.state, status, steps };
  });
  const images: string[] = [];
  let report = "";
  for (const part of parts) {
    if (part.type === "step-start" || isToolUIPart(part)) report = "";
    if (part.type === "text") report += part.text + "\n";
    if (part.type !== "data-file" || field(part.data, "deleted") === true) continue;
    const image = publishedImage.safeParse(part.data);
    if (image.success) images.push(image.data.workspace_path);
  }
  return { calls, images, report: images.length ? report.trim() : "" };
}
