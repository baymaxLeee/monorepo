import assert from "node:assert/strict";
import test from "node:test";

import { CommandSessions } from "../../execution/unified-exec/command-sessions.js";
import { bashArgs, commandForPolicy, formatExecOutput } from "./shell-tools.js";

const launch = {
  callId: "call",
  attemptId: "attempt",
  command: { command: "test" },
  workspaceGeneration: "workspace",
  permissionProfile: { type: "disabled" as const },
  sandboxed: false,
  escalated: false,
};

test("Bash schema rejects model-authored sandbox escalation and retry lineage", () => {
  for (const field of ["sandbox_permissions", "additional_permissions", "retry_of", "justification"] as const) {
    assert.equal(bashArgs.safeParse({ command: "curl https://example.com", [field]: "model-value" }).success, false);
  }
  assert.deepEqual(commandForPolicy(bashArgs.parse({ command: "curl https://example.com" })), {
    command: "curl https://example.com",
  });
});

test("Bash commands do not acquire a runtime deadline", () => {
  const command = commandForPolicy(bashArgs.parse({ command: "curl https://example.com" }));
  assert.equal("timeout_ms" in command, false);
});

test("bounded output retains a UTF-8 tail, its original size and the exit status", async () => {
  const sessions = new CommandSessions();
  const result = await sessions.start({ tty: false, launch, yieldMs: 250, tokens: 3 }, async (io) => {
    io.retainOutput({ path: "/host-private/complete.log" });
    io.output("界".repeat(100) + "end");
    return { stdout: "", stderr: "", termination: { type: "exit", exitCode: 7 } };
  });
  assert.equal(result.output.exit_code, 7);
  assert.equal(result.output.original_token_count, 76);
  assert.match(result.output.output, /truncated output/);
  assert.match(result.output.output, /界end$/);
  assert.doesNotMatch(result.output.output, /�/);
  assert.match(formatExecOutput(result.output), /Process exited with code 7/);
  assert.match(
    formatExecOutput(result.output),
    /\[Full output: \/host-private\/complete\.log \(read it with Bash using byte offsets\/limits\)\]$/,
  );
});
