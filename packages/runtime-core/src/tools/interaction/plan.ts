import { tool } from "ai";

import { updatePlanArgs } from "../../protocol/generated/chat-ui.js";
import { defineAgentTool } from "../core/manifest.js";

export function createPlanningToolManifests() {
  return [
    defineAgentTool(
      "update_plan",
      tool({
        description:
          "Update the task plan with an optional explanation and the full list of steps. At most one step can be in_progress at a time. Set deliverable to artifact, image or video for each planned publication batch. Use one step per batch, including an image batch with multiple prompts. Use null for other steps. Calls after this update match unfinished steps of the same kind in order.",
        inputSchema: updatePlanArgs,
        outputSchema: updatePlanArgs,
        execute: (args) => args,
        toModelOutput: () => ({ type: "text", value: "Plan updated" }),
      }),
      {
        capability: "planning",
        effect: "none",
        trust: "closed",
        execution: "inline",
        uiKind: "todo-list",
      },
      { summary: "Update the current task plan." },
    ),
  ];
}
