import { tool } from "ai";

import { updatePlanArgs } from "../../protocol/generated/chat-ui.js";
import { defineAgentTool } from "../core/manifest.js";

export function createPlanningToolManifests() {
  return [
    defineAgentTool(
      "update_plan",
      tool({
        description:
          "Update the task plan with an optional explanation and the full list of steps. At most one step can be in_progress at a time. Tag each planned publication batch with deliverable: artifact for upload_artifacts, image for generate_images (one batch for all prompts), or video for generate_video. Use null for other steps. Calls after this update match unfinished steps of the same kind in order.",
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
