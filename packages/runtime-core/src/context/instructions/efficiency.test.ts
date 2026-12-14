import assert from "node:assert/strict";
import test from "node:test";

import { tool } from "ai";
import { z } from "zod";

import { canonicalDigest } from "../../protocol/canonical.js";
import { defineAgentTool } from "../../tools/core/manifest.js";
import { assembleInstructions } from "./assembler.js";
import { resolveAgentInstructionRole } from "./multi-agent.js";
import { buildInstructionPlan } from "./plan.js";
import { prepareTurnInstructions } from "./turn.js";

test("run-level instructions are modular invariants instead of one legacy policy", () => {
  const instructions = assembleInstructions({ memories: [] });

  assert.match(instructions, /<agent_identity>\s*You are Comer,/);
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

test("blocking user choices use the question tool and resume the same turn", () => {
  const instructions = assembleInstructions({ memories: [] });
  assert.match(instructions, /use the .*question tool/i);
  assert.doesNotMatch(instructions, /questions that block progress in the final response/i);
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
  assert.match(rootRole?.content ?? "", /report results through send_message/);
  for (const plan of [root, child]) {
    assert.doesNotMatch(plan.sections.map((section) => section.content).join("\n"), /Do not spawn sub-agents unless/i);
  }
  for (const role of [rootRole, childRole]) {
    assert.match(role?.content ?? "", /4 available concurrency slots.*including you/i);
    assert.match(role?.content ?? "", /prefer longer waits/);
  }
  assert.match(rootRole?.content ?? "", /if you need a report.*initial assignment.*send_message/i);
  assert.match(
    rootRole?.content ?? "",
    /proactively use spawn_agent whenever.*protect your working context, improve the quality.*or.*finish sooner/i,
  );
  assert.doesNotMatch(childRole?.content ?? "", /proactively|delegate before reading|spawn_agent/i);
  assert.match(rootRole?.content ?? "", /delegate before reading.*fork_turns=none/i);
  assert.match(childRole?.content ?? "", /keep raw logs.*in your own context/i);
  assert.match(rootRole?.content ?? "", /expected deliverable/);
  assert.match(childRole?.content ?? "", /send_message.*finish your current assignment and become idle/i);
  assert.match(childRole?.content ?? "", /followup_task.*new Turn/i);
  assert.match(childRole?.content ?? "", /child agent working for a parent agent/);
  assert.match(childRole?.content ?? "", /report your result with send_message/);
  assert.match(childRole?.content ?? "", /Successful final text is not forwarded automatically/);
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

test("recovery uses only the durable instruction snapshot and rejects missing snapshots or provider drift", () => {
  const startedAt = "2026-12-06T12:00:00Z";
  for (const role of ["root", "child"] as const) {
    const input = { input: { memories: [], agentRole: role } };
    const prepared = prepareTurnInstructions(input, startedAt);
    const stored = {
      instructionDigest: canonicalDigest(prepared.text),
      snapshot: { execution: { instructions: prepared.snapshot } },
    };
    assert.deepEqual(prepareTurnInstructions(input, startedAt, stored), prepared);
    assert.throws(
      () =>
        prepareTurnInstructions(input, startedAt, {
          instructionDigest:
            role === "root"
              ? "6094ea7b562bd64019e42c792744377e8ab0b2110b20e5e62a8b4c73caa60204"
              : "b4834648e93ea36950417d6163aa68c53614878a9242b48a6ce67479a46181cf",
          snapshot: { execution: { instructions: null } },
        }),
      /durable boundary/,
    );
    assert.throws(() =>
      prepareTurnInstructions({ ...input, modelInstructions: "different provider" }, startedAt, stored),
    );
  }
});

test("only product policy and calendar facts enter the instruction recovery snapshot", () => {
  const input = {
    input: { memories: [], activatedSkill: { name: "review", body: "private skill body" } },
    modelInstructions: "private provider instructions",
  };
  const prepared = prepareTurnInstructions(input, "2026-12-06T12:00:00Z");
  assert.match(prepared.text, /private skill body/);
  assert.match(prepared.text, /private provider instructions/);
  assert.doesNotMatch(JSON.stringify(prepared.snapshot), /private/);
});
