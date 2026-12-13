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
  const desktop = attachExecutionEnvironment("core", local);
  const cloud = attachExecutionEnvironment("core", environment);
  for (const rendered of [desktop, cloud]) {
    assert.match(rendered, /Markdown link/u);
    assert.match(rendered, /workspace_path/u);
    assert.match(rendered, /generated media is already published/iu);
    assert.doesNotMatch(rendered, /data-file|file:\/\/|sandbox:/u);
  }
  assert.match(desktop, /write_file.*apply_patch/u);
  assert.match(desktop, /\[.*?\]\(\.\/[^)]+\)/u);
  assert.doesNotMatch(desktop, /upload_artifacts/u);
  assert.match(cloud, /upload_artifacts/u);
  assert.match(cloud, /unchanged files from earlier turns/iu);
  assert.match(cloud, /already published in this turn/iu);
  assert.doesNotMatch(cloud, /skip unchanged published files/iu);
  assert.match(cloud, /\[.*?\]\(\/workspace\/[^)]+\)/u);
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
