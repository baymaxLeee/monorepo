import { Subagent, SubagentContent, SubagentHeader, SubagentOutput, ToolJsonBlock } from "@repo/ai-elements";
import { getToolName, type UIMessage } from "ai";

import { useToolDisclosure } from "./useToolDisclosure";

type ToolPart = Extract<UIMessage["parts"][number], { toolCallId: string }>;

export function ChatSubagents({ part }: { part: ToolPart }) {
  const name = getToolName(part);
  const completed = part.state === "output-available" && !part.preliminary;
  const failed = part.state === "output-error" || part.state === "output-denied";
  const running = part.state === "output-available" && part.preliminary;
  const disclosure = useToolDisclosure(completed || failed);
  const status = failed ? "failed" : completed ? "completed" : running ? "running" : "pending";
  const label = { failed: "失败", completed: "已完成", running: "运行中", pending: "待执行" }[status];
  const value = part.state === "output-available" ? part.output : part.input;
  const report =
    value && typeof value === "object" && "parts" in value && Array.isArray(value.parts)
      ? value.parts
          .flatMap((item: unknown) =>
            item &&
            typeof item === "object" &&
            "text" in item &&
            typeof item.text === "string" &&
            "type" in item &&
            item.type === "text"
              ? [item.text]
              : [],
          )
          .join("\n")
      : "";
  return (
    <Subagent {...disclosure}>
      <SubagentHeader name={`${name} · ${label}`} status={status} />
      <SubagentContent>
        {part.state === "output-error" ? (
          <p role="alert">{part.errorText}</p>
        ) : report ? (
          <SubagentOutput>{report}</SubagentOutput>
        ) : (
          <ToolJsonBlock value={value} />
        )}
      </SubagentContent>
    </Subagent>
  );
}
