import assert from "node:assert/strict";
import test from "node:test";

import type { ExecutionEnvironment } from "./environment.js";
import { renderExecutionEnvironment } from "./environment.js";
import { prepareTurnInstructions } from "./instructions/turn.js";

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

test("invalid environment facts fail before a model call", () => {
  assert.throws(
    () =>
      renderExecutionEnvironment({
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
  const desktop = renderExecutionEnvironment(local);
  const cloud = renderExecutionEnvironment(environment);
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

test("settings changes replace only the execution environment on both hosts", () => {
  for (const host of [local, environment]) {
    for (const authorizationMode of ["ask-for-approval", "risk-based-approval"] as const) {
      const managed = { ...host, permissions: { ...host.permissions, authorizationMode } };
      const initial = prepareTurnInstructions(
        { view: { deliveries: {} }, memories: [], skills: [], environment: managed },
        "2026-12-06T12:00:00Z",
      );
      assert.match(initial.text, /on-request.*require_escalated.*justification/u);
      assert.equal(initial.text.includes("GUI app"), host.location === "local");
      const full = initial.withEnvironment({
        ...host,
        permissions: { profileId: ":danger-full-access", enforcement: "disabled", authorizationMode: "full-access" },
      });
      assert.match(full.text, /never.*require_escalated.*rejected/u);
      assert.doesNotMatch(full.text, /on-request|GUI app/u);
      assert.equal(full.snapshot, initial.snapshot);
      assert.equal(full.text.split("<execution_environment>")[0], initial.text.split("<execution_environment>")[0]);
      assert.equal(full.text.match(/<execution_environment>/g)?.length, 1);
      assert.ok(full.text.indexOf("</execution_environment>") < full.text.indexOf("</agent_instructions>"));
      assert.equal(full.withEnvironment(managed).text, initial.text);
    }
  }
});
