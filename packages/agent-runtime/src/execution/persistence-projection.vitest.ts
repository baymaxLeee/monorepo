import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { canonicalDigest } from "../protocol/canonical.js";
import { emptySessionView } from "../protocol/session-projection/index.js";
import { fact, toRuntimeSessionCommit, transition } from "../session/machine/commit.js";
import {
  projectSessionCommit,
  type RuntimePersistenceRecord,
  type RuntimeSessionPersistenceTableName,
} from "./persistence-projection.js";

interface PersistenceContract {
  readonly tables: Readonly<
    Record<
      string,
      {
        readonly kind: string;
        readonly columns: Readonly<Record<string, string>>;
        readonly primaryKey: readonly string[];
      }
    >
  >;
}

const contract = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "../../../../schemas/runtime/persistence-core.json"), "utf8"),
) as PersistenceContract;

function row(
  tables: Readonly<Record<RuntimeSessionPersistenceTableName, readonly RuntimePersistenceRecord[]>>,
  table: RuntimeSessionPersistenceTableName,
): RuntimePersistenceRecord {
  expect(tables[table], table).toHaveLength(1);
  return tables[table][0];
}

describe("the Runtime persistence projection", () => {
  it("persists the exact approval execution plan beside its binding", () => {
    const view = emptySessionView();
    const action = { command: "publish" };
    const authority = { network: false, write: ["release.txt"] };
    const commit = toRuntimeSessionCommit(
      transition([
        fact("session.started", {}),
        fact("turn.started", { turnId: "turn-1", cause: { policy: "test" }, follows: null }),
        fact("model.requested", {
          modelRunId: "run-1",
          owner: { turnId: "turn-1" },
          settingsRevision: 1,
        }),
        fact("model.started", { modelRunId: "run-1", modelId: "model", attempt: 0 }),
        fact("call.requested", {
          callId: "call-1",
          owner: { modelRunId: "run-1" },
          capability: { kind: "tool", name: "bash" },
          input: action,
          inputDigest: canonicalDigest(action),
          catalogRevision: "catalog-1",
          executionOwner: "runtime",
          ordinal: 0,
        }),
        fact("interaction.opened", {
          interactionId: "approval-1",
          subject: { callId: "call-1" },
          subjectRevision: 0,
          request: { kind: "approval", prompt: "Publish?" },
          approvalBinding: {
            callId: "call-1",
            inputDigest: canonicalDigest(action),
            actionDigest: canonicalDigest(action),
            authorityDigest: canonicalDigest(authority),
            policyRevision: "policy-1",
          },
          approvalPlan: {
            version: "codex-execution-plan-v3",
            executionContractRevision: "codex-execution-contract-v1",
            sessionId: "session-1",
            turnId: "turn-1",
            modelRunId: "run-1",
            callId: "call-1",
            tool: { name: "bash", catalogRevision: "catalog-1" },
            inputDigest: canonicalDigest(action),
            action,
            actionDigest: canonicalDigest(action),
            authority,
            authorityDigest: canonicalDigest(authority),
            policyRevision: "policy-1",
            sandboxProfile: "workspace-write",
            workspaceGeneration: "workspace-1",
            hostCapabilityDigest: "capability-1",
            effectClass: "write",
            operationId: "operation-1",
            authorizationMode: "ask-for-approval",
            environment: {
              id: "test",
              location: "local",
              workspace: {
                root: "/workspace",
                access: "read-write",
                isolation: "direct",
                persistence: "host",
                externalSources: "unavailable",
              },
              network: { access: "disabled", protocols: [] },
              process: { shell: true, lifetime: "session", backgroundServices: "session-scoped" },
              deliverables: "workspace-reference",
              permissions: {
                profileId: "workspace-write",
                enforcement: "managed",
                authorizationMode: "ask-for-approval",
              },
            },
          },
        }),
      ]),
      { at: "2026-12-02T00:00:00.000Z", commitId: "approval" },
    );

    const interaction = projectSessionCommit("session-1", view, commit.line)
      .tables.find(({ table }) => table === "session_interactions")
      ?.records.find((record) => record.id === "approval-1");

    expect(interaction).toMatchObject({
      approval_binding_json: {
        actionDigest: canonicalDigest(action),
        authorityDigest: canonicalDigest(authority),
        policyRevision: "policy-1",
      },
      approval_plan_json: {
        action,
        authority,
        policyRevision: "policy-1",
        sandboxProfile: "workspace-write",
        workspaceGeneration: "workspace-1",
      },
    });
  });

  it("projects the Session view into contract rows with exact provenance and JSON-native values", () => {
    const view = emptySessionView();
    const opening = toRuntimeSessionCommit(
      transition([
        fact("session.started", {}),
        fact("delivery.admitted", {
          deliveryId: "delivery-1",
          principal: { id: "user", type: "user" },
        }),
        fact("turn.started", {
          turnId: "turn-1",
          cause: { deliveryId: "delivery-1" },
          follows: null,
        }),
        fact("delivery.consumed", {
          deliveryId: "delivery-1",
          turnId: "turn-1",
          parts: [{ kind: "text", text: "run" }],
        }),
        fact("model.requested", {
          modelRunId: "run-1",
          owner: { turnId: "turn-1" },
          settingsRevision: 1,
        }),
        fact("model.started", { modelRunId: "run-1", modelId: "model", attempt: 0 }),
        fact("content.completed", {
          ordinal: 1,
          partId: "part-1",
          modelRunId: "run-1",
          kind: "text",
          phase: "reply",
          value: { text: "working" },
        }),
        fact("call.requested", {
          callId: "call-1",
          owner: { modelRunId: "run-1" },
          capability: { kind: "tool", name: "write_file" },
          input: { path: "a.txt" },
          inputDigest: canonicalDigest({ path: "a.txt" }),
          catalogRevision: "catalog-1",
          executionOwner: "runtime",
          ordinal: 0,
        }),
        fact("call.started", {
          callId: "call-1",
          clearedBy: { policy: "workspace" },
          taskId: "task-1",
        }),
        fact("attempt.prepared", {
          actionDigest: "action-1",
          attemptId: "attempt-1",
          callId: "call-1",
          ordinal: 1,
          turnAttemptEpoch: 0,
          authorityDigest: "authority-1",
          policyRevision: "policy-1",
          sandboxProfile: "workspace",
          workspaceGeneration: "workspace-1",
          plan: {
            version: "codex-execution-plan-v3",
            executionContractRevision: "codex-execution-contract-v1",
            sessionId: "session-1",
            turnId: "turn-1",
            modelRunId: "run-1",
            authorizationMode: "ask-for-approval",
            environment: { location: "local" },
            callId: "call-1",
            tool: { name: "write_file", catalogRevision: "catalog-1" },
            inputDigest: canonicalDigest({ path: "a.txt" }),
            action: { path: "a.txt" },
            actionDigest: "action-1",
            requestedAuthority: { path: "a.txt" },
            authorityDigest: "authority-1",
            policyRevision: "policy-1",
            sandboxProfile: "workspace",
            workspaceGeneration: "workspace-1",
            hostCapabilityDigest: "capability-1",
            effectClass: "write",
            operationId: "operation-1",
          },
        }),
        fact("attempt.started", { attemptId: "attempt-1" }),
        fact("effect.claimed", {
          effectId: "effect-1",
          callId: "call-1",
          attemptId: "attempt-1",
          operationId: "operation-1",
          effectClass: "write",
          inputDigest: "effect-input-1",
        }),
        fact("interaction.opened", {
          interactionId: "interaction-1",
          subject: { callId: "call-1" },
          subjectRevision: 0,
          request: { kind: "question", prompt: "Continue?" },
        }),
        fact("permission.granted", {
          grantId: "grant-1",
          sourceCallId: "call-1",
          scope: "turn",
          authority: { paths: ["a.txt"] },
          authorityDigest: "authority-1",
          policyRevision: "policy-1",
        }),
        fact("task.started", {
          taskId: "task-1",
          startedBy: { callId: "call-1" },
          kind: "agent",
          name: "helper",
        }),
        fact("child.opened", {
          sessionId: "child-1",
          owner: { taskId: "task-1" },
          name: "helper",
        }),
        fact("child.sent", {
          sessionId: "child-1",
          childDeliveryId: "child-delivery-1",
          callId: "call-1",
        }),
        fact("context.started", { changeId: "change-1", kind: "compaction", turnId: "turn-1" }),
        fact("response.submitted", {
          responseId: "response-1",
          interactionId: "interaction-1",
          deliveryId: "delivery-1",
          subjectRevision: 0,
          idempotencyKey: "response-key-1",
          valueDigest: canonicalDigest({ text: "yes" }),
          value: { text: "yes" },
        }),
        fact("interaction.opened", {
          interactionId: "interaction-2",
          subject: { responseId: "response-1" },
          subjectRevision: 0,
          request: { kind: "question", prompt: "Confirm response?" },
        }),
      ]),
      { at: "2026-12-02T00:00:01.000Z", commitId: "commit-1" },
    );
    const first = projectSessionCommit("session-1", view, opening.line);

    const settled = toRuntimeSessionCommit(
      transition([
        fact("effect.settled", { effectId: "effect-1", outcome: "completed", result: { ok: true } }),
        fact("attempt.settled", { attemptId: "attempt-1", outcome: "completed", output: { ok: true } }),
        fact("call.settled", {
          callId: "call-1",
          terminalAttemptId: "attempt-1",
          outcome: "completed",
          output: { ok: true },
        }),
        fact("task.ended", { taskId: "task-1", outcome: "completed" }),
        fact("model.settled", { modelRunId: "run-1", outcome: "completed", finishReason: "stop" }),
        fact("interaction.settled", { interactionId: "interaction-1", outcome: "accepted" }),
        fact("interaction.settled", { interactionId: "interaction-2", outcome: "accepted" }),
        fact("permission.revoked", { grantId: "grant-1", reason: "turn-ended" }),
        fact("context.settled", {
          changeId: "change-1",
          kind: "compaction",
          outcome: "completed",
          selects: { turnId: "turn-1" },
        }),
        fact("delivery.settled", { deliveryId: "delivery-1", turnId: "turn-1", outcome: "handled" }),
        fact("turn.settled", { turnId: "turn-1", outcome: "completed", reply: ["part-1"] }),
      ]),
      { at: "2026-12-02T00:00:02.000Z", commitId: "commit-2" },
    );
    const { tables: projections } = projectSessionCommit("session-1", first.view, settled.line);
    const tables = Object.fromEntries(
      first.tables.map(({ table, primaryKey, records }, index): [string, readonly RuntimePersistenceRecord[]] => {
        const byKey = new Map(
          [...records, ...projections[index]!.records].map(
            (record) => [JSON.stringify(primaryKey.map((key) => record[key])), record] as const,
          ),
        );
        return [table, [...byKey.values()]];
      }),
    ) as Record<RuntimeSessionPersistenceTableName, readonly RuntimePersistenceRecord[]>;

    const sessionPersistenceTables = Object.entries(contract.tables)
      .filter(([, table]) => table.kind !== "physical-operation-evidence")
      .map(([name]) => name);
    expect(projections.map(({ table }) => table)).toEqual(sessionPersistenceTables);
    for (const projection of projections) {
      expect(projection.primaryKey, `${projection.table} primary key`).toEqual(
        contract.tables[projection.table].primaryKey,
      );
      for (const record of projection.records) {
        expect(Object.keys(record).every((column) => column in contract.tables[projection.table].columns)).toBe(true);
      }
    }

    expect(row(tables, "session_calls")).toMatchObject({
      session_id: "session-1",
      turn_id: "turn-1",
      owner_type: "model_run",
      owner_id: "run-1",
      introduced_position: 0,
      introduced_index: 7,
      capability_json: { kind: "tool", name: "write_file" },
      input_json: { path: "a.txt" },
    });
    expect(row(tables, "session_call_results")).toMatchObject({
      session_id: "session-1",
      call_id: "call-1",
      terminal_attempt_id: "attempt-1",
      output_json: { ok: true },
      settled_position: 1,
      settled_index: 2,
      settled_at: settled.line.at,
    });
    expect(tables.session_interactions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "interaction-1",
          turn_id: "turn-1",
          subject_type: "call",
          subject_id: "call-1",
          request_json: { kind: "question", prompt: "Continue?" },
        }),
        expect.objectContaining({
          id: "interaction-2",
          turn_id: "turn-1",
          subject_type: "response",
          subject_id: "response-1",
        }),
      ]),
    );
    expect(row(tables, "session_responses")).toMatchObject({
      turn_id: "turn-1",
      interaction_id: "interaction-1",
      value_json: { text: "yes" },
    });
    expect(row(tables, "session_tasks")).toMatchObject({ turn_id: "turn-1", started_by_call_id: "call-1" });
    expect(row(tables, "session_child_sessions")).toMatchObject({
      turn_id: "turn-1",
      owner_type: "task",
      owner_id: "task-1",
    });
    expect(row(tables, "session_child_deliveries")).toMatchObject({
      introduced_position: 0,
      introduced_index: 16,
      created_at: opening.line.at,
    });
    expect(row(tables, "session_content_parts")).toMatchObject({
      value_json: { text: "working" },
      interrupted: false,
    });
    expect(row(tables, "session_context_changes")).toMatchObject({
      selects_turn_id: "turn-1",
      selects_none: false,
    });

    for (const table of [
      "session_commits",
      "session_settings",
      "session_turn_attempts",
      "session_turn_recovery_boundaries",
      "session_context_checkpoints",
      "session_turn_plugin_snapshots",
    ] as const) {
      expect(tables[table], table).toEqual([]);
    }
  });
});
