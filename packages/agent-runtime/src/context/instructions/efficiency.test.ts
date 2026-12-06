import assert from "node:assert/strict";
import test from "node:test";

import { tool } from "ai";
import { z } from "zod";

import { defineAgentTool } from "../../tools/core/manifest.js";
import { assembleInstructions } from "./assembler.js";
import { resolveAgentInstructionRole } from "./multi-agent.js";
import { buildInstructionPlan } from "./plan.js";

test("run-level instructions are modular invariants instead of one legacy policy", () => {
  const instructions = assembleInstructions({ memories: [] });

  assert.match(instructions, /<agent_identity>/);
  assert.match(instructions, /<work_policy>/);
  assert.match(instructions, /<communication_policy>/);
  assert.match(instructions, /<authority_policy>/);
  assert.match(instructions, /<multi_agent_role>/);
  assert.match(instructions, /own the user's outcome end to end/i);
  assert.match(instructions, /tool declarations are the operational contract/i);
  assert.doesNotMatch(
    instructions,
    /ECharts|generate_images|create_video_production|step_protocol|ask_user|read_file|apply_patch/i,
  );
});

test("multi-step turns receive user update instructions", () => {
  const instructions = assembleInstructions({ memories: [] });

  assert.match(instructions, /Before tool work, give a short commentary update/i);
  assert.match(instructions, /evidence, scope or direction materially changes/i);
  assert.match(instructions, /final response self-contained/i);
  assert.doesNotMatch(instructions, /web_search|code_mode/i);
});

test("root and child roles replace one stable multi-agent section", () => {
  const root = buildInstructionPlan({ input: { memories: [], agentRole: "root" } });
  const child = buildInstructionPlan({ input: { memories: [], agentRole: "child" } });
  const rootRole = root.sections.find(({ id }) => id === "multi-agent-role");
  const childRole = child.sections.find(({ id }) => id === "multi-agent-role");

  assert.match(rootRole?.content ?? "", /primary agent/);
  assert.match(rootRole?.content ?? "", /task_result/);
  assert.match(childRole?.content ?? "", /child agent working for a parent agent/);
  assert.match(childRole?.content ?? "", /final response is delivered to the parent/);
  assert.deepEqual(child.diff(root), { added: [], replaced: [childRole!], removed: [] });
});

test("agent role is derived from durable delegation provenance", () => {
  assert.equal(resolveAgentInstructionRole({ deliveries: {} }), "root");
  assert.equal(
    resolveAgentInstructionRole({
      deliveries: {
        assignment: {
          deliveryId: "assignment",
          introducedAt: 1,
          introducedIndex: 0,
          startedAt: "2026-12-06T00:00:00.000Z",
          status: "admitted",
          principal: { type: "agent", id: "parent" },
          source: { channel: "delegation", onBehalfOf: { type: "user", id: "user" } },
        },
      },
    }),
    "child",
  );
});

test("tool-specific prerequisites and constraints ship with the tool declaration", () => {
  const manifest = defineAgentTool(
    "publish",
    tool({ description: "Publish a finished file.", inputSchema: z.object({}) }),
    { capability: "files", effect: "add", trust: "closed", execution: "inline" },
    {
      summary: "Publish output.",
      prerequisites: ["Validate the file first."],
      constraints: ["Publish only requested deliverables."],
    },
  );

  const description = manifest.tool?.description;
  assert.equal(typeof description, "string");
  if (typeof description !== "string") {
    throw new TypeError("expected a static tool description");
  }
  assert.match(description, /Prerequisite: Validate the file first/);
  assert.match(description, /Constraint: Publish only requested deliverables/);
  assert.doesNotMatch(assembleInstructions({ memories: [] }), /Validate the file first/);
});

test("instruction plans keep stable policy before replaceable world-state sections", () => {
  const first = buildInstructionPlan({
    modelInstructions: "Model baseline",
    input: { memories: [], now: new Date("2026-11-28T00:00:00Z") },
    contributions: { skills: [{ name: "research", description: "Search sources" }] },
  });
  const second = buildInstructionPlan({
    modelInstructions: "Model baseline",
    input: { memories: [], now: new Date("2026-11-29T00:00:00Z") },
    contributions: { skills: [{ name: "research", description: "Search sources" }] },
  });
  assert.deepEqual(
    first.sections.slice(0, 6).map(({ id }) => id),
    ["model", "identity", "work-policy", "communication-policy", "authority-policy", "multi-agent-role"],
  );
  assert.deepEqual(second.diff(first), {
    added: [],
    replaced: [second.sections.find(({ id }) => id === "temporal-environment")!],
    removed: [],
  });
  assert.equal(first.digest(), first.digest());
  assert.notEqual(first.digest(), second.digest());
});
