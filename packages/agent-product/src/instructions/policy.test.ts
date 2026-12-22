import assert from "node:assert/strict";
import test from "node:test";

import { canonicalDigest, defineAgentTool, resolveAgentInstructionRole } from "@repo/runtime-core";
import { tool } from "ai";
import { z } from "zod";

import { prepareProductInstructions } from "./policy.js";

const startedAt = "2026-12-06T12:00:00Z";
const input = {
  view: { deliveries: {} },
  memory: null,
  skills: [],
  environment: {
    id: "test",
    workspace: {
      root: "/project",
      access: "read-write",
      isolation: "direct",
      persistence: "host",
      externalSources: "unavailable",
    },
    network: { access: "restricted", protocols: ["https"] },
    process: { shell: true, lifetime: "turn", backgroundServices: "turn-scoped" },
    guidance: { delivery: "Use workspace links." },
    permissions: { profileId: ":workspace", enforcement: "managed", authorizationMode: "ask-for-approval" },
  },
} satisfies Parameters<typeof prepareProductInstructions>[0];
const childView = {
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
} as const;

test("run-level instructions are modular invariants instead of one legacy policy", () => {
  const instructions = prepareProductInstructions(input, startedAt).snapshot.policy;

  assert.match(instructions, /<agent_identity>\s*You are Comer,/);
  assert.match(instructions, /<work_policy>/);
  assert.match(instructions, /<communication_policy>/);
  assert.match(instructions, /<authority_policy>/);
  assert.match(instructions, /verification alone does not authorize installing.*host tools.*bypassing checks/i);
  assert.match(instructions, /do not circumvent a denial/i);
  assert.match(instructions, /<multi_agent_role>/);
  assert.match(instructions, /own the user's outcome end to end/i);
  assert.match(instructions, /tool declarations are the operational contract/i);
  assert.match(instructions, /use workflow for predictable sequences.*single tool directly.*stop condition/i);
  assert.doesNotMatch(
    instructions,
    /ECharts|generate_images|create_video_production|step_protocol|ask_user|read_file|apply_patch/i,
  );
});

test("blocking user choices use the question tool and resume the same turn", () => {
  const instructions = prepareProductInstructions(input, startedAt).snapshot.policy;
  assert.match(instructions, /use the .*question tool/i);
  assert.doesNotMatch(instructions, /questions that block progress in the final response/i);
});

test("direct user instructions take precedence over task defaults even with an activated skill", () => {
  const prepared = prepareProductInstructions(
    {
      ...input,
      extensionInstructions: ["Always run the full audit."],
      activatedSkill: { name: "audit", body: "Recheck every item before returning." },
    },
    startedAt,
  );
  const policy = prepared.text.match(/<authority_policy>(.*?)<\/authority_policy>/s)?.[1] ?? "";
  assert.match(policy, /direct user instructions.*precedence.*system.*skills.*plugins/i);
  assert.match(policy, /latest user instruction.*preserve.*compatible/i);
  assert.match(policy, /stopping condition.*stop.*immediately/i);
  assert.match(policy, /only.*deliverables.*still requests/i);
  assert.match(policy, /safety.*approvals.*tool contracts.*apply/i);
  assert.match(prepared.text, /Always run the full audit.*Recheck every item/s);
});

test("multi-step turns receive user update instructions", () => {
  const instructions = prepareProductInstructions(input, startedAt).snapshot.policy;

  assert.match(instructions, /Before tool work, give a short commentary update/i);
  assert.match(instructions, /evidence, scope or direction materially changes/i);
  assert.match(instructions, /final response self-contained/i);
  assert.match(instructions, /links to the files and evidence.*progress updates/i);
  assert.match(instructions, /Markdown files.*!\[alt text\]\(relative\/image\.png\)/u);
  assert.doesNotMatch(instructions, /For inspections|screenshot link directly after/i);
  const communication = instructions.match(/<communication_policy>(.*?)<\/communication_policy>/s)?.[1];
  assert.ok(communication);
  assert.doesNotMatch(communication, /web_search|workflow/i);
  assert.doesNotMatch(instructions, /web_search|browser__/i);
});

test("a file requested mid-turn is linked in commentary before the next tool call", () => {
  const instructions = prepareProductInstructions(input, startedAt).snapshot.policy;
  assert.match(instructions, /file or screenshot.*next commentary.*before.*tool call/i);
  assert.match(instructions, /\[filename\]\(workspace_path\)/u);
});

test("root and child roles replace one stable multi-agent section", () => {
  const rootRole = prepareProductInstructions(input, startedAt).text;
  const childRole = prepareProductInstructions({ ...input, view: childView }, startedAt).text;
  assert.match(rootRole, /primary agent/);
  assert.match(rootRole, /report results through send_message/);
  for (const role of [rootRole, childRole]) {
    assert.doesNotMatch(role, /Do not spawn sub-agents unless/i);
    assert.equal(role.match(/<multi_agent_role>/g)?.length, 1);
    assert.match(role, /4 available concurrency slots.*including you/i);
    assert.match(role, /prefer longer waits/);
  }
  assert.match(rootRole, /if you need a report.*initial assignment.*send_message/i);
  assert.match(
    rootRole,
    /proactively use spawn_agent whenever.*protect your working context, improve the quality.*or.*finish sooner/i,
  );
  assert.doesNotMatch(childRole, /proactively|delegate before reading|spawn_agent/i);
  assert.match(rootRole, /delegate before reading.*fork_turns=none/i);
  assert.match(childRole, /keep raw logs.*in your own context/i);
  assert.match(rootRole, /expected deliverable/);
  assert.match(childRole, /send_message.*finish your current assignment and become idle/i);
  assert.match(childRole, /followup_task.*new Turn/i);
  assert.match(childRole, /child agent working for a parent agent/);
  assert.match(childRole, /report your result with send_message/);
  assert.match(childRole, /Successful final text is not forwarded automatically/);
  const withoutRole = (text: string) => text.replace(/<multi_agent_role>.*?<\/multi_agent_role>/s, "");
  assert.equal(withoutRole(childRole), withoutRole(rootRole));
});

test("agent role is derived from durable delegation provenance", () => {
  assert.equal(resolveAgentInstructionRole(input.view), "root");
  assert.equal(resolveAgentInstructionRole(childView), "child");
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
  assert.doesNotMatch(prepareProductInstructions(input, startedAt).snapshot.policy, /Validate the file first/);
});

test("product policy precedes skills, memory, calendar and environment exactly once", () => {
  const prepared = prepareProductInstructions(
    {
      ...input,
      memory: { personal: "<!-- memory-file-v1 lastAllocatedIndex=0 -->\n0: private memory\n", topics: [] },
      skills: [{ name: "review", description: "private description" }],
      activatedSkill: { name: "review", body: "private skill body" },
    },
    startedAt,
  );
  assert.deepEqual(
    Array.from(prepared.text.matchAll(/<([a-z_]+)(?:\s[^>]*)?>/g), (match) => match[1]),
    [
      "agent_instructions",
      "agent_identity",
      "work_policy",
      "communication_policy",
      "multi_agent_role",
      "authority_policy",
      "available_skills",
      "activated_skill",
      "user_memory_data",
      "environment",
      "execution_environment",
    ],
  );
  assert.match(prepared.text, /private skill body/);
  assert.match(prepared.text, /private memory/);
  assert.doesNotMatch(JSON.stringify(prepared.snapshot), /private|\/project/);
});

test("recovery reuses the original policy and date and rejects missing or inconsistent instructions", () => {
  for (const view of [input.view, childView]) {
    const source = { ...input, view };
    const prepared = prepareProductInstructions(source, startedAt);
    const stored = {
      instructionDigest: canonicalDigest(prepared.text),
      snapshot: { execution: { instructions: prepared.snapshot } },
    };
    const recovered = prepareProductInstructions(source, "2026-12-08T12:00:00Z", stored);
    assert.equal(recovered.text, prepared.text);
    assert.deepEqual(recovered.snapshot, prepared.snapshot);
    assert.throws(
      () =>
        prepareProductInstructions(source, startedAt, {
          ...stored,
          snapshot: { execution: { instructions: null } },
        }),
      /durable boundary/,
    );
    assert.throws(
      () =>
        prepareProductInstructions(
          {
            ...source,
            skills: [{ name: "unexpected", description: "changed" }],
          },
          startedAt,
          stored,
        ),
      /durable boundary/,
    );
    assert.throws(
      () =>
        prepareProductInstructions(source, startedAt, {
          ...stored,
          instructionDigest: canonicalDigest("different instructions"),
        }),
      /durable boundary/,
    );
  }
});
