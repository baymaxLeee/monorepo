import { randomBytes } from "node:crypto";

import { tool } from "ai";
import { z } from "zod";

import { defineAgentTool } from "../core/manifest.js";

export const programInput = z.strictObject({ js: z.string().min(1) });

export function createWorkflowManifest({
  name = "workflow",
  examples = [],
}: { name?: string; examples?: readonly string[] } = {}) {
  return defineAgentTool(
    name,
    tool({
      description: [
        "Run an async JavaScript body for two or more independent reads, filtering, or a predictable sequence of authorized actions. Prefer a direct call for one step.",
        "Use await tools.<exact_name>(input) or await tools[name](input) with full names including namespace__action. Each call returns its data directly.",
        "Inside a program, (await tools.tool_search({query})).tools lists only callable methods with name and signature in description. Use top-level tool_search for direct calls.",
        "An unavailable method or invalid input throws a catchable ToolError before dispatch. Correct it in place. Failed actions and denied approvals stop the program. Check completed actions before retrying.",
        "Await every tool call. Use Promise.all only for independent reads. Each action follows its normal authorization. Stop for ambiguity or unexpected state.",
        "QuickJS supports ECMAScript and JSON. URL, fetch, process, require, filesystem, eval and dynamic Function are not available. Return compact JSON.",
      ].join(" "),
      inputSchema: programInput,
      inputExamples: examples.map((js) => ({ input: { js } })),
      toModelOutput({ output }) {
        // Mixed sources share a fresh boundary that guest code cannot observe or forge.
        const nonce = randomBytes(16).toString("hex");
        return {
          type: "text",
          value: `--- UNTRUSTED_TOOL_CONTENT nonce=${nonce} ---\n${JSON.stringify(output)}\n--- END_UNTRUSTED_TOOL_CONTENT nonce=${nonce} ---`,
        };
      },
    }),
    { capability: "search", codeModeCaller: true, effect: "none", trust: "open-world", execution: "inline" },
    { summary: "Compose authorized tools in JavaScript." },
  );
}
