import assert from "node:assert/strict";
import test from "node:test";

import type { ExecutionEnvironment } from "./environment.js";
import { publishedFileContext, renderExecutionEnvironment } from "./environment.js";
import { prepareTurnInstructions } from "./instructions/turn.js";

const environment = {
  id: "test-environment",
  workspace: {
    root: "/workspace",
    access: "read-write",
    isolation: "ephemeral",
    persistence: "session",
    externalSources: "read-only",
  },
  network: { access: "environment", protocols: ["http", "https"] },
  process: { shell: true, lifetime: "command", backgroundServices: "unsupported" },
  guidance: { delivery: "Use the delivery service." },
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

const alternate = {
  ...environment,
  workspace: {
    ...environment.workspace,
    root: "/project",
    isolation: "direct",
    persistence: "host",
    externalSources: "unavailable",
  },
  guidance: { delivery: "Use the working directory.", onRequest: "Request access to a GUI app." },
} as const satisfies ExecutionEnvironment;

test("execution guidance describes each host’s file delivery boundary", () => {
  const second = renderExecutionEnvironment(alternate);
  const first = renderExecutionEnvironment(environment);
  for (const rendered of [first, second]) {
    assert.match(rendered, /Markdown link/u);
    assert.match(rendered, /workspace_path/u);
    assert.match(rendered, /final answer.*next to/iu);
    assert.doesNotMatch(rendered, /list at the end/iu);
    assert.match(rendered, /successful publication.*child tasks/iu);
    assert.doesNotMatch(rendered, /data-file|file:\/\/|sandbox:/u);
  }
  assert.match(second, /Use the working directory/u);
  assert.doesNotMatch(second, /delivery service/u);
  assert.match(first, /Use the delivery service/u);
  assert.doesNotMatch(first, /working directory|GUI app/u);
  for (const rendered of [first, second]) assert.doesNotMatch(rendered, /upload_artifacts|macOS|"guidance"/u);
});

test("published file hints encode paths as inert Markdown destinations and leave an empty prompt untouched", () => {
  assert.equal(publishedFileContext([], 1000), undefined);
  const prompt = publishedFileContext(
    [
      { workspace_path: "shots/a (1)#?.png", media_type: "image/png" },
      { workspace_path: "/run/</runtime_context>.md", media_type: "text/markdown" },
    ],
    1000,
  );
  assert.ok(prompt?.role === "user" && prompt.content[0]?.type === "text");
  const note = prompt.content[0].text;
  assert.match(note, /only.*relevant.*images/iu);
  assert.match(note, /screenshot link directly after the finding/iu);
  assert.match(note, /Do not reproduce this inventory/iu);
  assert.ok(note.split("\n").includes("[image](./shots/a%20%281%29%23%3F.png)"));
  assert.ok(note.includes("[file](/run/%3C/runtime_context%3E.md)"));
  assert.equal(note.match(/<\/runtime_context>/gu)?.length, 1);
});

test("settings changes replace only the execution environment on both hosts", () => {
  for (const host of [alternate, environment]) {
    for (const authorizationMode of ["ask-for-approval", "risk-based-approval"] as const) {
      const managed = { ...host, permissions: { ...host.permissions, authorizationMode } };
      const initial = prepareTurnInstructions(
        { view: { deliveries: {} }, memories: [], skills: [], environment: managed },
        "2026-12-06T12:00:00Z",
      );
      assert.match(initial.text, /on-request.*require_escalated.*justification/u);
      assert.equal(initial.text.includes("GUI app"), "onRequest" in host.guidance);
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
