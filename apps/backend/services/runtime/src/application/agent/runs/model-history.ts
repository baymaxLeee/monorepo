import { toolOutcomeData } from "@repo/agent-runtime";
import { getToolName, isToolUIPart, type UIMessage } from "ai";

type AnyUIMessage = UIMessage<unknown, any, any>;

export function compactHistoricalSkillOutputs(message: AnyUIMessage): AnyUIMessage {
  return {
    ...message,
    parts: message.parts.map((part) => {
      if (!isToolUIPart(part) || getToolName(part) !== "load_skill" || part.state !== "output-available") {
        return part;
      }
      const envelope = "output" in part ? part.output : null;
      const output = toolOutcomeData(envelope);
      if (!output || typeof output !== "object" || !("instructions" in output)) {
        return part;
      }
      return {
        ...part,
        output: {
          ...(envelope as object),
          data: {
            ...output,
            instructions: "[omitted from historical model projection]",
          },
        },
      } as typeof part;
    }),
  };
}
