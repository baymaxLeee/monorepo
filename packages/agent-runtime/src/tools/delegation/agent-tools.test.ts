import assert from "node:assert/strict";
import test from "node:test";

import { asSchema } from "ai";

import { isToolOutcome } from "../core/outcome.js";
import { createAgentToolManifests, type AgentToolPort, type AgentTaskSummary } from "./agent-tools.js";

interface TestContext extends Record<string, unknown> {
  sessionId: string;
}

function createPort(overrides: Partial<AgentToolPort<TestContext>> = {}) {
  const calls: Array<{ operation: string; input: unknown }> = [];
  const port = {
    async spawn(input) {
      calls.push({ operation: "spawn", input });
      return { taskId: "task-1", childSessionId: "child-session-1", name: input.taskName };
    },
    async send(input) {
      calls.push({ operation: "send", input });
      return { taskId: input.target, status: input.mode === "queue" ? "queued" : "triggered" };
    },
    async wait(input) {
      calls.push({ operation: "wait", input });
      return { status: "timeout", tasks: [] };
    },
    async interrupt(input) {
      calls.push({ operation: "interrupt", input });
      return { taskId: input.target, status: "interrupted" };
    },
    async list(input) {
      calls.push({ operation: "list", input });
      return { tasks: [] };
    },
    ...overrides,
  } satisfies AgentToolPort<TestContext>;
  return { calls, port };
}

async function execute(port: AgentToolPort<TestContext>, name: string, input: unknown, toolCallId = `call-${name}`) {
  const manifest = createAgentToolManifests({ port }).find((candidate) => candidate.name === name);
  assert.ok(manifest?.tool?.execute);
  const output = await manifest.tool.execute(input, {
    toolCallId,
    messages: [],
    context: { sessionId: "session-1" },
  });
  assert.ok(isToolOutcome(output));
  assert.equal(output.status, "completed");
  return { manifest, output };
}

void test("delegation tools expose durable lifecycle operations with provider-compatible object schemas", async () => {
  const { port } = createPort();
  const manifests = createAgentToolManifests({ port });

  assert.deepEqual(
    manifests.map(({ name }) => name),
    ["spawn_agent", "send_message", "followup_task", "wait_agent", "interrupt_agent", "list_agents"],
  );
  for (const manifest of manifests) {
    assert.equal(manifest.policy.capability, "delegation");
    assert.equal(manifest.policy.execution, "durable");
    assert.equal(manifest.policy.uiKind, "subagent");
  }
  assert.equal(
    manifests.some(({ name }) => name === "subagents"),
    false,
  );
  for (const manifest of manifests) {
    assert.equal((await asSchema(manifest.tool!.inputSchema).jsonSchema).type, "object", manifest.name);
  }
  const spawn = manifests.find(({ name }) => name === "spawn_agent")?.tool?.description ?? "";
  const send = manifests.find(({ name }) => name === "send_message")?.tool?.description ?? "";
  const followup = manifests.find(({ name }) => name === "followup_task")?.tool?.description ?? "";
  assert.equal(typeof spawn, "string");
  assert.equal(typeof send, "string");
  assert.equal(typeof followup, "string");
  if (typeof spawn !== "string" || typeof send !== "string" || typeof followup !== "string") {
    throw new TypeError("delegation tools require static model-visible descriptions");
  }
  assert.match(spawn, /receives no surrounding parent conversation/);
  assert.match(spawn, /ask the child to report.*send_message/i);
  assert.match(send, /next safe model boundary/);
  assert.match(send, /does not intentionally start a new Turn/);
  assert.match(followup, /idle child task/);
  assert.match(followup, /starts a new child Turn/);
});

void test("spawn returns the durable acceptance receipt without waiting for child completion", async () => {
  let completeChild: (() => void) | undefined;
  const childCompletion = new Promise<void>((resolve) => {
    completeChild = resolve;
  });
  const { calls, port } = createPort({
    async spawn(input) {
      calls.push({ operation: "spawn", input });
      void childCompletion;
      return { taskId: "task-background", childSessionId: "child-background", name: input.taskName };
    },
  });

  const { output } = await execute(port, "spawn_agent", {
    task_name: "evidence",
    message: "Read the relevant source and report the invariant.",
    fork_turns: "all",
  });

  assert.deepEqual(output.data, {
    taskId: "task-background",
    childSessionId: "child-background",
    name: "evidence",
  });
  assert.deepEqual(calls, [
    {
      operation: "spawn",
      input: {
        callId: "call-spawn_agent",
        taskName: "evidence",
        message: "Read the relevant source and report the invariant.",
        forkTurns: "all",
        context: { sessionId: "session-1" },
      },
    },
  ]);
  completeChild?.();
});

void test("queue steering and follow-up triggering remain distinct commands", async () => {
  const { calls, port } = createPort();

  await execute(port, "send_message", { target: "task-1", message: "Narrow the evidence." });
  await execute(port, "followup_task", { target: "task-1", message: "Now verify cleanup." });

  assert.deepEqual(
    calls.map(({ operation, input }) => ({ operation, mode: (input as { mode?: string }).mode })),
    [
      { operation: "send", mode: "queue" },
      { operation: "send", mode: "follow-up" },
    ],
  );
});

void test("wait reports activity without interrupting or settling background tasks", async () => {
  const working: AgentTaskSummary = {
    taskId: "task-1",
    name: "evidence",
    status: "working",
    childSessionId: "child-1",
  };
  const { calls, port } = createPort({
    async wait(input) {
      calls.push({ operation: "wait", input });
      return { status: "activity", tasks: [working] };
    },
  });

  const { output } = await execute(port, "wait_agent", { timeout_ms: 30_000 });

  assert.deepEqual(output.data, { status: "activity", tasks: [working] });
  assert.equal(
    calls.some(({ operation }) => operation === "interrupt"),
    false,
  );
});
