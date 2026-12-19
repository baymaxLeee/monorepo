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

const screenshot = z.string().regex(/^data:image\/(png|jpeg|webp);base64,/u);
const programSteps = z.array(z.string());

export function collectEvidence(messages: UIMessage[]) {
  const parts = messages.filter((m) => m.role === "assistant").flatMap((m) => m.parts);
  const calls = parts.filter(isToolUIPart).map((part) => {
    const name = getToolName(part);
    const status = field(part.output, "status");
    const steps =
      name === prefix + "code_mode" && part.state === "output-available" && status === "completed"
        ? programSteps.parse(field(field(part.output, "data"), "steps"))
        : [];
    return { name, state: part.state, status, steps };
  });
  const images: { file: string; bytes: Buffer }[] = [];
  let report = "";
  for (const part of parts) {
    if (part.type === "text" && images.length) report += part.text + "\n";
    if (!isToolUIPart(part) || getToolName(part) !== prefix + "screenshot" || part.state !== "output-available")
      continue;
    if (field(part.output, "status") !== "completed") continue;
    const url = screenshot.safeParse(field(field(part.output, "data"), "imageDataUrl"));
    if (!url.success) continue;
    const [type, encoded] = url.data.split(",");
    const data = z.base64().min(1).safeParse(encoded);
    if (!data.success) continue;
    const extension = type === "data:image/png;base64" ? "png" : type === "data:image/webp;base64" ? "webp" : "jpg";
    images.push({ file: `screen-${images.length + 1}.${extension}`, bytes: Buffer.from(data.data, "base64") });
  }
  return { calls, images, report: report.trim() };
}
