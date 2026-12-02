import {
  continuedSkillName,
  mergeClientContinuation as mergeCommittedClientContinuation,
  toolOutcomeData,
} from "@repo/agent-runtime";
import { getToolName, isToolUIPart, type UIMessage } from "ai";

import { RequestError } from "../../errors.js";

type AnyUIMessage = UIMessage<unknown, any, any>;

export interface ContinuedSkillReference {
  name: string;
}

export function mergeClientContinuation(
  persisted: AnyUIMessage,
  client: AnyUIMessage,
  options: { allowUiAgentTools?: boolean } = {},
): AnyUIMessage {
  try {
    return mergeCommittedClientContinuation(persisted, client, options);
  } catch (error) {
    throw new RequestError(error instanceof Error ? error.message : String(error));
  }
}

export function continuedSkillReference(message: AnyUIMessage): ContinuedSkillReference | null {
  try {
    const name = continuedSkillName(message);
    return name ? { name } : null;
  } catch (error) {
    throw new RequestError(error instanceof Error ? error.message : String(error));
  }
}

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
