import assert from "node:assert/strict";
import test from "node:test";

import type { ExecutionEnvironment } from "./environment.js";
import { attachExecutionEnvironment } from "./environment.js";

const environment = {
  id: "cloud",
  location: "cloud",
  workspace: {
    root: "/workspace",
    access: "read-write",
    isolation: "ephemeral",
    persistence: "session",
    externalSources: "read-only",
  },
  network: { access: "environment", protocols: ["http", "https"] },
  process: { shell: true, lifetime: "command", backgroundServices: "unsupported" },
  deliverables: "session-file",
  permissions: { profileId: ":workspace", enforcement: "managed", authorizationMode: "ask-for-approval" },
} as const satisfies ExecutionEnvironment;

test("execution environment is inserted inside assembled instructions exactly once", () => {
  const once = attachExecutionEnvironment("<agent_instructions>\ncore\n</agent_instructions>", environment);
  const twice = attachExecutionEnvironment(once, environment);
  assert.equal((twice.match(/<execution_environment>/g) ?? []).length, 1);
  assert.match(twice, /"root":"\/workspace"/);
  assert.ok(twice.indexOf("<execution_environment>") < twice.indexOf("</agent_instructions>"));
});

test("invalid environment facts fail before a model call", () => {
  assert.throws(
    () =>
      attachExecutionEnvironment("core", {
        ...environment,
        network: { access: "disabled", protocols: ["https"] },
      }),
    /cannot advertise network protocols/,
  );
});

const local = {
  ...environment,
  location: "local",
  workspace: {
    ...environment.workspace,
    root: "/project",
    isolation: "direct",
    persistence: "host",
    externalSources: "unavailable",
  },
  deliverables: "workspace-reference",
} as const satisfies ExecutionEnvironment;

test("execution guidance describes each host’s file delivery boundary", () => {
  const rendered = attachExecutionEnvironment("core", local);
  assert.match(rendered, /write_file and apply_patch appear as openable files/u);
  assert.match(rendered, /deliverables created by shell commands, include a Markdown link/u);
  assert.match(rendered, /workspace-relative path/u);
  assert.match(attachExecutionEnvironment("core", environment), /upload_artifacts/u);
});

test("local on-request guidance follows the active policy across both approval reviewers", () => {
  const native = {
    ...local,
    permissions: { profileId: ":danger-full-access", enforcement: "disabled", authorizationMode: "full-access" },
  } as const satisfies ExecutionEnvironment;
  for (const authorizationMode of ["ask-for-approval", "risk-based-approval"] as const) {
    const rendered = attachExecutionEnvironment("core", {
      ...local,
      permissions: { ...local.permissions, authorizationMode },
    });
    assert.match(rendered, /GUI app.*--headless.*require_escalated.*justification/u);
    for (const target of [native, environment]) {
      assert.doesNotMatch(attachExecutionEnvironment(rendered, target), /require_escalated/u);
    }
  }
});
