import { describe, expect, it } from "vitest";

import { canonicalDigest } from "#protocol/canonical.js";
import { createStreamChecker, type ViolationRule } from "#protocol/session-events/checker.js";
import type { StoredLine } from "#protocol/session-events/envelope.js";
import { FACT_SCHEMAS } from "#protocol/session-events/schemas.js";
import { emptySessionView, foldLines } from "#protocol/session-projection/fold.js";

const at = "2026-10-09T00:00:00.000Z";
const turn = { turnId: "turn_0" };
const run = { modelRunId: "run_0", turnId: "turn_0" };

function commits(...lines: readonly unknown[][]): StoredLine[] {
  return lines.map((facts) => ({ at, facts }));
}

function repliedTurn(): StoredLine[] {
  return commits(
    [
      { data: {}, type: "session.started" },
      { data: { deliveryId: "d_0" }, type: "delivery.admitted" },
    ],
    [
      {
        data: { cause: { deliveryId: "d_0" }, follows: null, turnId: "turn_0" },
        scope: turn,
        type: "turn.started",
      },
      {
        data: { deliveryId: "d_0", parts: [], turnId: "turn_0" },
        scope: turn,
        type: "delivery.consumed",
      },
    ],
    [
      {
        data: { owner: turn, modelRunId: "run_0", settingsRevision: 1 },
        scope: run,
        type: "model.requested",
      },
    ],
    [{ data: { attempt: 0, modelId: "m", modelRunId: "run_0" }, scope: run, type: "model.started" }],
    [
      {
        data: {
          kind: "text",
          modelRunId: "run_0",
          ordinal: 0,
          partId: "p_0",
          phase: "reply",
          value: "Hi.",
        },
        scope: run,
        type: "content.completed",
      },
      { data: { outcome: "completed", modelRunId: "run_0" }, scope: run, type: "model.settled" },
    ],
    [
      {
        data: { outcome: "completed", reply: ["p_0"], turnId: "turn_0" },
        scope: turn,
        type: "turn.settled",
      },
      {
        data: { deliveryId: "d_0", outcome: "handled", turnId: "turn_0" },
        type: "delivery.settled",
      },
    ],
  );
}

function rulesOf(lines: readonly StoredLine[], seedFrom?: readonly StoredLine[]): ViolationRule[] {
  let seed: ReturnType<typeof emptySessionView> | undefined;
  if (seedFrom !== undefined) {
    seed = emptySessionView();
    foldLines(seed, seedFrom, 0);
  }
  const checker = createStreamChecker({ seed });
  const offset = seedFrom?.length ?? 0;
  return lines.flatMap((line, index) => checker.check(line, offset + index).map((v) => v.rule));
}

describe("createStreamChecker", () => {
  it("accepts a turn that introduces and settles everything it names", () => {
    expect(rulesOf(repliedTurn())).toEqual([]);
  });

  it("refuses a fact that names what was never introduced", () => {
    const lines = repliedTurn();
    lines.splice(2, 1);
    expect(rulesOf(lines)).toContain("introduce-before-reference");
  });

  it("refuses an entity introduced twice", () => {
    const lines = [
      ...repliedTurn().slice(0, 3),
      ...commits([
        {
          data: { owner: turn, modelRunId: "run_0", settingsRevision: 1 },
          scope: run,
          type: "model.requested",
        },
      ]),
    ];
    expect(rulesOf(lines)).toEqual(["introduced-twice"]);
  });

  it("refuses a second terminal", () => {
    const lines = [
      ...repliedTurn().slice(0, 5),
      ...commits([{ data: { outcome: "failed", modelRunId: "run_0" }, scope: run, type: "model.settled" }]),
    ];
    expect(rulesOf(lines)).toEqual(["one-terminal"]);
  });

  it("refuses an outcome outside the terminal's closed set", () => {
    const lines = repliedTurn();
    lines[5] = {
      at,
      facts: [
        {
          data: { outcome: "done", reply: ["p_0"], turnId: "turn_0" },
          scope: turn,
          type: "turn.settled",
        },
        {
          data: { deliveryId: "d_0", outcome: "handled", turnId: "turn_0" },
          type: "delivery.settled",
        },
      ],
    };
    expect(rulesOf(lines)).toEqual(["closed-outcome"]);
  });

  it("checks descendants added after the first terminal line on full replay and on a seeded suffix", () => {
    const lines = repliedTurn().slice(0, 5);
    const suffix = commits(
      [{ type: "model.requested", data: { modelRunId: "run_1", owner: turn, settingsRevision: 1 } }],
      [{ type: "model.started", data: { modelRunId: "run_1", attempt: 0, modelId: "test" } }],
      [
        { type: "turn.settled", data: { ...turn, outcome: "completed" } },
        { type: "delivery.settled", data: { deliveryId: "d_0", outcome: "handled", ...turn } },
      ],
    );
    expect(rulesOf([...lines, ...suffix])).toEqual(["closure"]);
    expect(rulesOf(suffix, lines)).toEqual(["closure"]);
  });

  it("refuses a turn that ends while its run is still open", () => {
    const lines = [
      ...repliedTurn().slice(0, 4),
      ...commits([
        { data: { outcome: "completed", turnId: "turn_0" }, scope: turn, type: "turn.settled" },
        {
          data: { deliveryId: "d_0", outcome: "handled", turnId: "turn_0" },
          type: "delivery.settled",
        },
      ]),
    ];
    expect(rulesOf(lines)).toEqual(["closure"]);
  });

  it("accepts a call and a reply the turn makes without a run, and refuses a part it can't place", () => {
    const part = (scope?: object) => ({
      data: { kind: "text", partId: "p_own", phase: "reply", value: "Done." },
      ...(scope !== undefined && { scope }),
      type: "content.completed",
    });
    const ownTurn = (...facts: unknown[]) => [
      ...repliedTurn().slice(0, 2),
      ...commits(
        [
          {
            data: {
              callId: "c_0",
              capability: { kind: "tool", name: "deploy" },
              owner: turn,
            },
            scope: turn,
            type: "call.requested",
          },
          { data: { callId: "c_0" }, scope: turn, type: "call.started" },
          { data: { callId: "c_0", outcome: "completed" }, scope: turn, type: "call.settled" },
          ...facts,
        ],
        [
          { data: { outcome: "completed", turnId: "turn_0" }, scope: turn, type: "turn.settled" },
          {
            data: { deliveryId: "d_0", outcome: "handled", turnId: "turn_0" },
            type: "delivery.settled",
          },
        ],
      ),
    ];
    expect(rulesOf(ownTurn(part(turn)))).toEqual([]);
    expect(rulesOf(ownTurn(part()))).toEqual(["schema"]);
    expect(rulesOf(ownTurn(part({ turnId: "turn_9" })))).toEqual(["introduce-before-reference"]);
    expect(rulesOf([...ownTurn(), ...commits([part(turn)])])).toEqual(["closure"]);
  });

  it("accepts a run's attempts in order, and refuses one out of order or after it settled", () => {
    const started = (attempt: number) => ({
      data: { attempt, modelId: "m", modelRunId: "run_0" },
      scope: run,
      type: "model.started",
    });
    const retried = (attempt: number) => ({
      data: { attempt, error: { code: "MODEL_CALL_FAILED", message: "429" }, modelRunId: "run_0" },
      scope: run,
      type: "model.retried",
    });
    const lines = repliedTurn();
    const retriedTurn = [
      ...lines.slice(0, 4),
      ...commits([retried(0)], [started(1)], [retried(1)], [started(2)]),
      ...lines.slice(4),
    ];
    expect(rulesOf(retriedTurn)).toEqual([]);
    expect(rulesOf([...lines.slice(0, 4), ...commits([retried(1)])])).toEqual(["attempts"]);
    expect(rulesOf([...lines.slice(0, 4), ...commits([started(0)])])).toEqual(["attempts"]);
    expect(rulesOf([...lines.slice(0, 5), ...commits([retried(0)])])).toEqual(["one-terminal"]);
  });

  it("refuses to settle a model-issued call without one frozen model output", () => {
    const lines = [
      ...repliedTurn().slice(0, 4),
      ...commits([
        {
          data: {
            callId: "call_0",
            capability: { kind: "tool", name: "spawn_agent" },
            catalogRevision: "catalog",
            executionOwner: "runtime",
            input: {},
            inputDigest: canonicalDigest({}),
            ordinal: 0,
            owner: { modelRunId: "run_0" },
          },
          scope: run,
          type: "call.requested",
        },
        {
          data: { callId: "call_0", outcome: "rejected" },
          scope: run,
          type: "call.settled",
        },
      ]),
    ];
    expect(rulesOf(lines)).toContain("model-output");
  });

  it("refuses a second open turn and facts after the session ended", () => {
    const second = commits([
      {
        data: { cause: { hook: "h" }, follows: null, turnId: "turn_1" },
        scope: { turnId: "turn_1" },
        type: "turn.started",
      },
    ]);
    expect(rulesOf([...repliedTurn().slice(0, 2), ...second])).toContain("one-open-turn");

    const ended = commits(
      [{ data: { outcome: "completed" }, type: "session.ended" }],
      [{ data: { deliveryId: "d_9" }, type: "delivery.admitted" }],
    );
    expect(rulesOf([...repliedTurn(), ...ended])).toEqual(["after-session-end"]);
  });

  it("closes the journal schema over supported fields, content and interaction kinds", () => {
    const content = { partId: "text", phase: "reply", kind: "text", value: "ok" };
    const accepts = (data: object) =>
      FACT_SCHEMAS["content.completed"].safeParse({ type: "content.completed", data }).success;
    expect(accepts(content)).toBe(true);
    for (const invalid of [{ phase: "other" }, { kind: "other" }, { fallbackText: "another body" }, { value: null }])
      expect(accepts({ ...content, ...invalid })).toBe(false);
    const interaction = (kind: string) =>
      FACT_SCHEMAS["interaction.opened"].safeParse({
        type: "interaction.opened",
        data: { interactionId: "i", subjectRevision: 1, subject: { turnId: "t" }, request: { kind, prompt: "ok?" } },
      }).success;
    expect(interaction("question")).toBe(true);
    expect(interaction("unrecognized")).toBe(false);
  });

  it("rejects empty commits and facts outside the current catalog", () => {
    expect(rulesOf([...repliedTurn(), { at, facts: [] }])).toEqual(["envelope"]);
    expect(rulesOf([...repliedTurn(), ...commits([{ data: {}, type: "future.thing" }])])).toEqual(["envelope"]);
  });

  it("refuses a call served by a task that ended", () => {
    const lines = repliedTurn().slice(0, 4);
    lines.push(
      ...commits(
        [
          {
            data: {
              callId: "c_0",
              capability: { kind: "agent", name: "a" },
              owner: { modelRunId: "run_0" },
            },
            scope: run,
            type: "call.requested",
          },
          {
            data: { kind: "agent", name: "a", startedBy: { callId: "c_0" }, taskId: "t_0" },
            type: "task.started",
          },
          { data: { outcome: "completed", taskId: "t_0" }, type: "task.ended" },
        ],
        [{ data: { callId: "c_0", taskId: "t_0" }, type: "call.started" }],
      ),
    );
    expect(rulesOf(lines)).toEqual(["serves-running-task"]);
  });

  it("refuses an approval decided apart from the rest of its batch", () => {
    const approval = (callId: string, interactionId: string) => {
      const action = { command: "deploy" };
      const authority = { network: false };
      return [
        {
          data: {
            callId,
            capability: { kind: "tool", name: "deploy" },
            catalogRevision: "catalog-1",
            executionOwner: "runtime",
            input: {},
            inputDigest: canonicalDigest({}),
            ordinal: Number(callId.at(-1) ?? 0),
            owner: { modelRunId: "run_0" },
          },
          scope: run,
          type: "call.requested",
        },
        {
          data: {
            approvalBinding: {
              actionDigest: canonicalDigest(action),
              authorityDigest: canonicalDigest(authority),
              callId,
              inputDigest: canonicalDigest({}),
              policyRevision: "policy-1",
            },
            approvalPlan: {
              action,
              authority,
              policyRevision: "policy-1",
              sandboxProfile: "workspace-write",
              workspaceGeneration: "workspace-1",
            },
            interactionId,
            audience: { principals: [{ id: "user", type: "user" }] },
            request: {
              kind: "approval",
              prompt: "Deploy?",
              options: [
                { id: "accept", label: "Allow" },
                { id: "decline", label: "Deny" },
              ],
            },
            subject: { callId },
            subjectRevision: 0,
          },
          type: "interaction.opened",
        },
      ];
    };
    const lines = repliedTurn().slice(0, 4);
    lines.push(
      ...commits(
        [...approval("c_0", "i_0"), ...approval("c_1", "i_1")],
        [
          { data: { deliveryId: "d_i_0", principal: { id: "user", type: "user" } }, type: "delivery.admitted" },
          {
            data: {
              deliveryId: "d_i_0",
              idempotencyKey: "key-i_0",
              interactionId: "i_0",
              responseId: "r_i_0",
              subjectRevision: 0,
              value: { optionId: "accept" },
              valueDigest: canonicalDigest({ optionId: "accept" }),
            },
            type: "response.submitted",
          },
          { data: { responseId: "r_i_0" }, type: "response.admitted" },
          {
            data: { cause: { responseId: "r_i_0" }, interactionId: "i_0", outcome: "accepted" },
            type: "interaction.settled",
          },
          { data: { outcome: "applied", responseId: "r_i_0" }, type: "response.settled" },
        ],
      ),
    );
    expect(rulesOf(lines)).toEqual(["batch-settles-together"]);
  });

  describe("a call a person was asked about", () => {
    const requested = (callId: string) => ({
      data: {
        callId,
        capability: { kind: "tool", name: "deploy" },
        catalogRevision: "catalog-1",
        executionOwner: "runtime",
        input: {},
        inputDigest: canonicalDigest({}),
        ordinal: Number(callId.at(-1) ?? 0),
        owner: { modelRunId: "run_0" },
      },
      scope: run,
      type: "call.requested",
    });
    const asked = (callId: string, interactionId: string) => {
      const action = { command: "deploy" };
      const authority = { network: false };
      return {
        data: {
          approvalBinding: {
            actionDigest: canonicalDigest(action),
            authorityDigest: canonicalDigest(authority),
            callId,
            inputDigest: canonicalDigest({}),
            policyRevision: "policy-1",
          },
          approvalPlan: {
            action,
            authority,
            policyRevision: "policy-1",
            sandboxProfile: "workspace-write",
            workspaceGeneration: "workspace-1",
          },
          interactionId,
          audience: { principals: [{ id: "user", type: "user" }] },
          request: {
            kind: "approval",
            prompt: "Deploy?",
            options: [
              { id: "accept", label: "Allow" },
              { id: "decline", label: "Deny" },
            ],
          },
          subject: { callId },
          subjectRevision: 0,
        },
        type: "interaction.opened",
      };
    };
    const settled = (interactionId: string, outcome: string) => {
      if (outcome !== "accepted" && outcome !== "declined") {
        return [{ data: { interactionId, outcome }, type: "interaction.settled" }];
      }
      const deliveryId = `d_${interactionId}`;
      const responseId = `r_${interactionId}`;
      const value = { optionId: outcome === "accepted" ? "accept" : "decline" };
      return [
        { data: { deliveryId, principal: { id: "user", type: "user" } }, type: "delivery.admitted" },
        {
          data: {
            deliveryId,
            idempotencyKey: `key-${interactionId}`,
            interactionId,
            responseId,
            subjectRevision: 0,
            value,
            valueDigest: canonicalDigest(value),
          },
          type: "response.submitted",
        },
        { data: { responseId }, type: "response.admitted" },
        {
          data: { cause: { responseId }, interactionId, outcome },
          type: "interaction.settled",
        },
        {
          data: { outcome: outcome === "accepted" ? "applied" : "refused", responseId },
          type: "response.settled",
        },
      ];
    };
    const started = (callId: string, clearedBy?: object) => ({
      data: { callId, ...(clearedBy !== undefined && { clearedBy }) },
      type: "call.started",
    });
    const rules = (...lines: unknown[][]) => rulesOf([...repliedTurn().slice(0, 4), ...commits(...lines)]);

    it("requires the exact frozen action, authority, and policy reviewed by the person", () => {
      const valid = asked("c_0", "i_0");
      const plan = valid.data.approvalPlan;
      const invalidPlans = [
        undefined,
        { ...plan, action: { command: "different" } },
        { ...plan, authority: { network: true } },
        { ...plan, policyRevision: "policy-2" },
      ];

      for (const approvalPlan of invalidPlans) {
        expect(rules([requested("c_0"), { ...valid, data: { ...valid.data, approvalPlan } }])).toEqual([
          "approval-binding",
        ]);
      }
    });

    it("rejects approval execution bindings on non-approval Interactions", () => {
      const approval = asked("c_0", "i_0");
      const question = {
        ...approval,
        data: {
          ...approval.data,
          request: { kind: "question", prompt: "Which environment?" },
          subject: { turnId: "turn_0" },
        },
      };

      expect(rules([question])).toEqual(["approval-binding"]);
    });

    it("starts once its approval is accepted, cleared by it", () => {
      expect(
        rules(
          [requested("c_0"), asked("c_0", "i_0")],
          [...settled("i_0", "accepted"), started("c_0", { interactionId: "i_0" })],
        ),
      ).toEqual([]);
    });

    it("doesn't start while its approval is open", () => {
      expect(rules([requested("c_0"), asked("c_0", "i_0")], [started("c_0", { interactionId: "i_0" })])).toEqual([
        "cleared-before-start",
      ]);
    });

    it("doesn't start after a person declined it", () => {
      expect(
        rules(
          [requested("c_0"), asked("c_0", "i_0")],
          [...settled("i_0", "declined"), started("c_0", { interactionId: "i_0" })],
        ),
      ).toEqual(["cleared-before-start"]);
    });

    it("names its own approval, not another call's", () => {
      expect(
        rules(
          [requested("c_0"), requested("c_1"), asked("c_0", "i_0"), asked("c_1", "i_1")],
          [...settled("i_0", "accepted"), ...settled("i_1", "accepted"), started("c_0", { interactionId: "i_1" })],
        ),
      ).toEqual(["cleared-before-start"]);
      expect(
        rules(
          [requested("c_0"), requested("c_1"), asked("c_1", "i_1")],
          [...settled("i_1", "accepted"), started("c_0", { interactionId: "i_1" })],
        ),
      ).toEqual(["cleared-before-start"]);
    });

    it("isn't cleared by a policy once a person was asked", () => {
      expect(
        rules(
          [requested("c_0"), asked("c_0", "i_0")],
          [...settled("i_0", "accepted"), started("c_0", { policy: "approval" })],
        ),
      ).toEqual(["cleared-before-start"]);
    });

    it("starts through a policy when nobody was asked", () => {
      expect(rules([requested("c_0")], [started("c_0", { policy: "approval" })])).toEqual([]);
      expect(rules([requested("c_0")], [started("c_0")])).toEqual([]);
    });

    it("answers to its latest approval, when it was asked again", () => {
      expect(
        rules(
          [requested("c_0"), asked("c_0", "i_0")],
          [...settled("i_0", "interrupted")],
          [asked("c_0", "i_1")],
          [...settled("i_1", "accepted"), started("c_0", { interactionId: "i_1" })],
        ),
      ).toEqual([]);
    });
  });

  it("requires a permission Interaction to freeze the exact authority", () => {
    const lines = repliedTurn().slice(0, 4);
    lines.push(
      ...commits([
        {
          data: {
            interactionId: "permission_0",
            audience: { principals: [{ id: "user", type: "user" }] },
            request: {
              kind: "permission-grant",
              prompt: "Allow network?",
              options: [
                { id: "accept", label: "Allow" },
                { id: "decline", label: "Deny" },
              ],
            },
            subject: { turnId: "turn_0" },
            subjectRevision: 0,
          },
          scope: turn,
          type: "interaction.opened",
        },
      ]),
    );
    expect(rulesOf(lines)).toEqual(["permission-source"]);
  });

  it("rejects a Permission Grant that differs from its accepted binding", () => {
    const approvedAuthority = { network: { enabled: true } };
    const grantedAuthority = { filesystem: { write: ["/tmp"] } };
    const value = { optionId: "accept" };
    const lines = repliedTurn().slice(0, 4);
    lines.push(
      ...commits(
        [
          {
            type: "call.requested",
            data: { callId: "call_0", owner: run, capability: { kind: "tool", name: "request_permissions" } },
          },
          {
            data: {
              interactionId: "permission_0",
              permissionBinding: {
                authority: approvedAuthority,
                authorityDigest: canonicalDigest(approvedAuthority),
                policyRevision: "policy-1",
              },
              audience: { principals: [{ id: "user", type: "user" }] },
              request: {
                kind: "permission-grant",
                prompt: "Allow network?",
                options: [
                  { id: "accept", label: "Allow" },
                  { id: "decline", label: "Deny" },
                ],
              },
              subject: { callId: "call_0" },
              subjectRevision: 0,
            },
            scope: turn,
            type: "interaction.opened",
          },
          {
            data: { deliveryId: "permission_delivery", principal: { id: "user", type: "user" } },
            type: "delivery.admitted",
          },
          {
            data: {
              deliveryId: "permission_delivery",
              idempotencyKey: "permission-key",
              interactionId: "permission_0",
              responseId: "permission_response",
              subjectRevision: 0,
              value,
              valueDigest: canonicalDigest(value),
            },
            type: "response.submitted",
          },
          { data: { responseId: "permission_response" }, type: "response.admitted" },
          {
            data: {
              cause: { responseId: "permission_response" },
              interactionId: "permission_0",
              outcome: "accepted",
            },
            type: "interaction.settled",
          },
          { data: { outcome: "applied", responseId: "permission_response" }, type: "response.settled" },
        ],
        [
          {
            type: "call.settled",
            data: {
              callId: "call_0",
              modelOutput: { type: "json", value: { scope: "turn", permissions: grantedAuthority } },
              outcome: "completed",
              cause: { responseId: "permission_response" },
              output: { scope: "turn", permissions: grantedAuthority },
            },
          },
          {
            data: {
              authority: grantedAuthority,
              authorityDigest: canonicalDigest(grantedAuthority),
              grantId: "grant_0",
              policyRevision: "policy-1",
              scope: "turn",
              sourceCallId: "call_0",
            },
            type: "permission.granted",
          },
        ],
      ),
    );
    expect(rulesOf(lines)).toEqual(["permission-source"]);
  });

  it("skips a line at a position it already checked", () => {
    const checker = createStreamChecker();
    const lines = repliedTurn();
    for (const [index, line] of lines.entries()) checker.check(line, index);
    expect(checker.check(lines[0]!, 0)).toEqual([]);
  });

  it("checks on from a checkpoint's view, knowing what it holds open", () => {
    const lines = repliedTurn();
    expect(rulesOf(lines.slice(3), lines.slice(0, 3))).toEqual([]);
    const again = commits([
      {
        data: { owner: turn, modelRunId: "run_0", settingsRevision: 1 },
        scope: run,
        type: "model.requested",
      },
    ]);
    expect(rulesOf(again, lines.slice(0, 3))).toEqual(["introduced-twice"]);
  });
});

it("enforces the interaction and context uniqueness constraints on both incremental and cold projections", () => {
  const start = repliedTurn().slice(0, 2);
  const ask = (interactionId: string) => ({
    type: "interaction.opened",
    data: { interactionId, subject: turn, subjectRevision: 1, request: { kind: "question", prompt: "Name?" } },
  });
  const change = (changeId: string) => ({
    type: "context.started",
    data: { changeId, kind: "compaction", turnId: "turn_0" },
  });
  for (const [event, rule] of [
    [ask, "one-open-subject"],
    [change, "one-open-change"],
  ] as const) {
    const first = [...start, ...commits([event("first")])];
    const next = commits([event("second")]);
    expect(rulesOf([...first, ...next])).toContain(rule);
    expect(rulesOf(next, first)).toContain(rule);
  }
});
