import { getToolName, isToolUIPart, type UIMessage } from "ai";
import { z } from "zod";

import { Marked } from "#tui";

import { field } from "../../src/core/tools/tool-result.ts";

const prefix = "browser__";

export function openedTarget(messages: UIMessage[], target: URL) {
  return messages
    .flatMap((m) => m.parts)
    .filter(isToolUIPart)
    .some(
      (part) =>
        getToolName(part) === prefix + "open_isolated" &&
        field(part.input, "url") === target.href &&
        part.state === "output-available" &&
        field(part.output, "status") === "completed",
    );
}

export function decision(name: string, input: unknown, target: URL, site: boolean, opened: boolean) {
  if (field(input, "path") !== undefined) return "deny";

  if (!name.startsWith(prefix)) return "deny";
  const action = name.slice(prefix.length);
  if (action === "open_isolated") {
    if (opened || field(input, "url") !== target.href) return "deny";
    return site ? "ask" : "allow";
  }
  if (!opened) return "deny";
  switch (action) {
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
      name === "workflow" && part.state === "output-available" && status === "completed"
        ? programSteps
            .parse(field(field(part.output, "data"), "steps"))
            .filter((step) => step.startsWith(prefix))
            .map((step) => step.slice(prefix.length))
        : [];
    return { name, state: part.state, status, steps, browserProgram: steps.length > 0 };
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
  const programs = calls.filter((call) => call.browserProgram);
  const markdown = new Marked();
  const embeddedPaths = new Set<string>();
  markdown.walkTokens(markdown.lexer(report), (token) => {
    if (token.type === "image") embeddedPaths.add(token.href.replace(/^\.\//u, ""));
  });
  const settingsCheckedInOneProgram = programs.some(({ steps }) => {
    const open = steps.indexOf("click");
    const select = steps.indexOf("select", open + 1);
    return (
      open >= 0 &&
      select > open &&
      steps
        .slice(select + 1)
        .some((name) => ["inspect_view", "snapshot", "wait_for_view", "read_elements"].includes(name))
    );
  });
  return {
    calls,
    images,
    embedded: images.length > 0 && images.every((path) => embeddedPaths.has(path)),
    report: images.length ? report.trim() : "",
    programCalls: programs.length,
    settingsCheckedInOneProgram,
  };
}
