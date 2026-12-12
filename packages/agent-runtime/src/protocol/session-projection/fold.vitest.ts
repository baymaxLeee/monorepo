import { describe, expect, it } from "vitest";

import type { StoredLine, UserPart } from "#protocol/session-events/envelope.js";
import { emptySessionView, advanceSessionView, foldLines } from "#protocol/session-projection/fold.js";
import {
  activeTurn,
  idle,
  openInteractions,
  openWork,
  queue,
  reply,
  waiting,
} from "#protocol/session-projection/selectors.js";

const at = "2026-10-09T00:00:00.000Z";
const spent = { inputTokens: 10, outputTokens: 2 };

function turnLines(
  index: number,
  options: { readonly opensSession?: boolean; readonly parts?: readonly UserPart[] } = {},
): StoredLine[] {
  const turnId = `turn_${index}`;
  const modelRunId = `run_${index}`;
  const deliveryId = `d_${index}`;
  const scope = { modelRunId, turnId };
  const commit = (...facts: unknown[]): StoredLine => ({ at, facts });
  const opening: unknown[] = options.opensSession === true ? [{ data: {}, type: "session.started" }] : [];
  return [
    commit(...opening, { data: { deliveryId }, type: "delivery.admitted" }),
    commit(
      {
        data: { cause: { deliveryId }, follows: index === 0 ? null : `turn_${index - 1}`, turnId },
        scope: { turnId },
        type: "turn.started",
      },
      { data: { deliveryId, parts: options.parts ?? [], turnId }, type: "delivery.consumed" },
      {
        data: { owner: { turnId }, modelRunId, settingsRevision: 1 },
        scope,
        type: "model.requested",
      },
    ),
    commit(
      {
        data: {
          kind: "text",
          partId: `p_${index}`,
          phase: "reply",
          modelRunId,
          value: `Reply ${index}.`,
        },
        scope,
        type: "content.completed",
      },
      { data: { outcome: "completed", modelRunId }, scope, type: "model.settled" },
      { data: { kind: "model", owner: { modelRunId }, usage: spent }, scope, type: "usage.recorded" },
    ),
    commit(
      {
        data: { outcome: "completed", reply: [`p_${index}`], turnId },
        scope: { turnId },
        type: "turn.settled",
      },
      { data: { deliveryId, outcome: "handled", turnId }, type: "delivery.settled" },
    ),
  ];
}

function folded(lines: readonly StoredLine[]) {
  const view = emptySessionView();
  foldLines(view, lines, 0);
  return view;
}

describe("the shared fold", () => {
  it("keeps an admitted Delivery payload before any Turn consumes it", () => {
    const parts = [
      { kind: "text", text: "Use the latest numbers." },
      { kind: "file", ref: "file-1", filename: "numbers.csv", mediaType: "text/csv" },
    ] as const satisfies readonly UserPart[];
    const view = folded([
      {
        at,
        facts: [
          { type: "session.started", data: {} },
          {
            type: "delivery.admitted",
            data: { deliveryId: "steer", parts, source: { turnInput: "follow-up", targetTurnId: "turn-1" } },
          },
        ],
      },
    ]);

    expect(view.deliveries.steer).toMatchObject({
      deliveryId: "steer",
      parts,
      status: "admitted",
    });
  });

  it("keeps the first introduction, valid status update, and terminal for a retained delivery", () => {
    const view = folded([
      {
        at,
        facts: [
          { type: "session.started", data: {} },
          { type: "delivery.admitted", data: { deliveryId: "d", source: { channel: "first" } } },
          {
            type: "turn.started",
            data: { turnId: "turn_0", cause: { deliveryId: "d" }, follows: null },
          },
        ],
      },
      {
        at,
        facts: [
          { type: "delivery.admitted", data: { deliveryId: "d", source: { channel: "repeated" } } },
          { type: "delivery.consumed", data: { deliveryId: "d", turnId: "turn_0", parts: [] } },
        ],
      },
      {
        at,
        facts: [
          { type: "delivery.consumed", data: { deliveryId: "d", turnId: "turn_1", parts: [] } },
          { type: "turn.settled", data: { turnId: "turn_0", outcome: "completed" } },
          { type: "delivery.settled", data: { deliveryId: "d", outcome: "handled" } },
        ],
      },
      {
        at,
        facts: [
          { type: "delivery.settled", data: { deliveryId: "d", outcome: "failed" } },
          { type: "delivery.admitted", data: { deliveryId: "d", source: { channel: "late" } } },
        ],
      },
    ]);

    expect(view.deliveries.d).toMatchObject({
      source: { channel: "first" },
      introducedAt: 0,
      introducedIndex: 1,
      consumedAt: 1,
      consumedIndex: 1,
      turnId: "turn_0",
      status: "settled",
      outcome: "handled",
      closedAt: 2,
      closedIndex: 2,
    });
  });

  it("exposes no active work after a degraded session end, without inventing row settlements", () => {
    const view = folded(turnLines(0, { opensSession: true }).slice(0, 2));
    foldLines(
      view,
      [
        {
          at,
          facts: [
            { type: "model.settled", data: { modelRunId: "run_0", outcome: "completed" } },
            {
              type: "interaction.opened",
              data: {
                interactionId: "question",
                subject: { turnId: "turn_0" },
                request: { kind: "question", prompt: "Which report?" },
              },
            },
            { type: "delivery.admitted", data: { deliveryId: "queued" } },
            {
              type: "session.ended",
              data: {
                outcome: "failed",
                error: { code: "session_stranded", message: "Session unavailable." },
              },
            },
          ],
        },
      ],
      view.position,
    );
    expect(view.turns.turn_0?.status).toBe("running");
    expect(activeTurn(view)).toBeUndefined();
    expect(idle(view)).toBe(true);
    expect(openInteractions(view)).toEqual([]);
    expect(queue(view)).toEqual([]);
    expect(waiting(view, "turn_0")).toBeUndefined();
    expect(Object.values(openWork(view, { session: true })).flat()).toEqual([]);
  });

  it("continues after malformed ownership without inventing a model run", () => {
    const view = folded(turnLines(0, { opensSession: true }).slice(0, 1));
    expect(() =>
      foldLines(
        view,
        [
          {
            at,
            facts: [
              {
                type: "model.requested",
                data: { modelRunId: "invalid", owner: null, settingsRevision: 1 },
              },
              { type: "usage.recorded", data: { kind: "model", owner: "invalid", usage: spent } },
              {
                type: "model.requested",
                data: { modelRunId: "valid", owner: { turnId: "turn_0" }, settingsRevision: 1 },
              },
            ],
          },
        ],
        view.position,
      ),
    ).not.toThrow();
    expect(view.modelRuns.invalid).toBeUndefined();
    expect(view.modelRuns.valid?.status).toBe("requested");
  });

  it("treats dictionary-key identities as ordinary entities, including after a snapshot copy", () => {
    const view = emptySessionView();
    foldLines(view, [{ at, facts: [{ type: "delivery.admitted", data: { deliveryId: "constructor" } }] }], 0);
    expect(view.deliveries.constructor).toMatchObject({
      deliveryId: "constructor",
      status: "admitted",
    });
    const next = advanceSessionView(view, {
      at,
      facts: [{ type: "delivery.admitted", data: { deliveryId: "toString" } }],
    });
    expect(next.calls).toBe(view.calls);
    expect(next.deliveries).not.toBe(view.deliveries);
    expect(next.deliveries.toString).toMatchObject({ deliveryId: "toString", status: "admitted" });
    expect(Object.keys(view.deliveries)).toEqual(["constructor"]);
  });

  it("keeps lifecycle coordinates authoritative over extra fact fields", () => {
    const view = folded([
      {
        at,
        facts: [
          {
            type: "delivery.admitted",
            data: { deliveryId: "d", introducedAt: 900, startedAt: "incorrect" },
          },
          {
            type: "delivery.settled",
            data: {
              deliveryId: "d",
              outcome: "ignored",
              introducedAt: 901,
              startedAt: "incorrect",
            },
          },
        ],
      },
    ]);
    expect(view.deliveries.d).toMatchObject({ introducedAt: 0, startedAt: at, closedAt: 0 });
  });

  it("folds a turn into its tables, and the selectors read them", () => {
    const lines = turnLines(0, { opensSession: true });
    const running = folded(lines.slice(0, 2));
    expect(activeTurn(running)?.turnId).toBe("turn_0");
    expect(idle(running)).toBe(false);

    const view = folded(lines);
    expect(view.turns.turn_0).toMatchObject({ outcome: "completed", status: "settled" });
    expect(view.deliveries.d_0).toMatchObject({ outcome: "handled", status: "settled" });
    expect(view.turns.turn_0).toMatchObject({ closedAt: 3, endedAt: at, introducedAt: 1 });
    expect(view.modelRuns.run_0).toMatchObject({ closedAt: 2, introducedAt: 1 });
    expect(reply(view, "turn_0").map((part) => part.value)).toEqual(["Reply 0."]);
    expect(activeTurn(view)).toBeUndefined();
    expect(idle(view)).toBe(true);
    expect(view.usage.total).toMatchObject(spent);
    expect(view.position).toBe(lines.length);
  });

  it("preserves authored call labels through settlement", () => {
    const view = emptySessionView();
    foldLines(
      view,
      [
        ...turnLines(0, { opensSession: true }).slice(0, 2),
        {
          at,
          facts: [
            {
              type: "call.requested",
              data: {
                callId: "c_0",
                owner: { modelRunId: "run_0" },
                capability: { kind: "tool", name: "search", label: "Search the archive" },
              },
            },
          ],
        },
      ],
      0,
    );
    expect(view.calls.c_0?.capability.label).toBe("Search the archive");
    foldLines(
      view,
      [
        {
          at,
          facts: [
            {
              type: "call.settled",
              data: {
                callId: "c_0",
                outcome: "completed",
                output: "found",
                label: "Found the document",
              },
            },
          ],
        },
      ],
      view.position,
    );
    expect(view.calls.c_0).toMatchObject({ label: "Found the document", output: "found" });
  });

  it("answers a held turn with its last step's reply, not the text it went on after", () => {
    const [opening, request, interim] = turnLines(0, { opensSession: true });
    const scope = { modelRunId: "run_1", turnId: "turn_0" };
    const resumed = (reply: boolean): StoredLine => ({
      at,
      facts: [
        {
          data: { owner: { turnId: "turn_0" }, modelRunId: "run_1", settingsRevision: 1 },
          scope,
          type: "model.requested",
        },
        ...(reply
          ? [
              {
                data: {
                  kind: "text",
                  partId: "p_final",
                  phase: "reply",
                  modelRunId: "run_1",
                  value: "Done.",
                },
                scope,
                type: "content.completed",
              },
            ]
          : []),
        { data: { outcome: "completed", modelRunId: "run_1" }, scope, type: "model.settled" },
      ],
    });
    const answered = folded([opening!, request!, interim!, resumed(true)]);
    expect(reply(answered, "turn_0").map((part) => part.value)).toEqual(["Done."]);
    const quiet = folded([opening!, request!, interim!, resumed(false)]);
    expect(reply(quiet, "turn_0").map((part) => part.value)).toEqual(["Reply 0."]);
  });

  it("answers a turn with a reply the turn wrote itself, over its run's", () => {
    const [opening, request, answered] = turnLines(0, { opensSession: true });
    const own: StoredLine = {
      at,
      facts: [
        {
          data: { kind: "text", partId: "p_own", phase: "reply", value: "Mine." },
          scope: { turnId: "turn_0" },
          type: "content.completed",
        },
      ],
    };
    const view = folded([opening!, request!, answered!, own]);
    expect(reply(view, "turn_0").map((part) => part.value)).toEqual(["Mine."]);
  });

  it("records a run's current attempt, each retry's start moving it on", () => {
    const lines = turnLines(0, { opensSession: true });
    const scope = { modelRunId: "run_0", turnId: "turn_0" };
    const started = (attempt: number): StoredLine => ({
      at,
      facts: [{ data: { attempt, modelId: "m", modelRunId: "run_0" }, scope, type: "model.started" }],
    });
    const retried: StoredLine = {
      at,
      facts: [
        {
          data: {
            attempt: 0,
            error: { code: "MODEL_CALL_FAILED", message: "429" },
            modelRunId: "run_0",
          },
          scope,
          type: "model.retried",
        },
      ],
    };
    const view = folded([...lines.slice(0, 2), started(0), retried]);
    expect(view.modelRuns.run_0).toMatchObject({ attempt: 0, status: "running" });
    expect(view.modelRuns.run_0?.error).toBeUndefined();
    foldLines(view, [started(1)], 4);
    expect(view.modelRuns.run_0).toMatchObject({ attempt: 1, status: "running" });
  });

  it("refuses unknown events and outcomes without advancing the published prefix", () => {
    const lines = turnLines(0, { opensSession: true });
    const prefix = folded(lines.slice(0, 3));
    for (const invalid of [
      { type: "future.thing", data: {} },
      { type: "turn.settled", data: { turnId: "turn_0", outcome: "handed-off" } },
    ]) {
      expect(() => advanceSessionView(prefix, { at, facts: [invalid] })).toThrow(/future\.thing|handed-off/);
      expect(prefix.turns.turn_0?.status).toBe("running");
      expect(prefix.position).toBe(3);
    }
  });

  it("folds a line once, however often a reader replays it", () => {
    const lines = turnLines(0, { opensSession: true });
    const view = folded(lines);
    foldLines(view, lines.slice(2), 2);
    expect(view.usage.total).toMatchObject(spent);
  });

  it("a checked suffix preserves the original immutable prefix and every completed Turn", () => {
    const lines = Array.from({ length: 100 }, (_, i) => turnLines(i, { opensSession: i === 0 })).flat();
    const view = folded(lines);
    const next = advanceSessionView(view, { at, facts: [{ type: "delivery.admitted", data: { deliveryId: "next" } }] });
    expect(next.turns).toBe(view.turns);
    expect(Object.keys(view.turns)).toHaveLength(100);
    expect(view.deliveries.next).toBeUndefined();
    expect(next.deliveries.next?.status).toBe("admitted");
    expect(next.deliveries.d_0).toBe(view.deliveries.d_0);
  });

  it("keeps the latest turn's reply readable, with every reply part its run completed", () => {
    const scope = { modelRunId: "run_0", turnId: "turn_0" };
    const part = (partId: string, kind: string): StoredLine => ({
      at,
      facts: [
        {
          data: { kind, partId, phase: "reply", modelRunId: "run_0", value: partId },
          scope,
          type: "content.completed",
        },
      ],
    });
    const [admitted, started] = turnLines(0, { opensSession: true });
    const lines: StoredLine[] = [
      admitted!,
      started!,
      part("p_text", "text"),
      part("p_file", "file"),
      {
        at,
        facts: [{ data: { outcome: "completed", modelRunId: "run_0" }, scope, type: "model.settled" }],
      },
    ];
    expect(reply(folded(lines), "turn_0").map((row) => row.partId)).toEqual(["p_text", "p_file"]);
  });
});
