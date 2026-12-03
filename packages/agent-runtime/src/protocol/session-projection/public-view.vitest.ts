// Adapted from Vercel Eve f96304c724dc; modified for Project Monorepo.
import { expect, it, vi } from "vitest";

import type { Fact } from "#protocol/session-events/facts.js";

import type { ReceivedEvent } from "./fold.js";
import * as events from "./public-view.js";

function stampTestEvents(facts: readonly Fact[]): ReceivedEvent[] {
  return facts.map((event, line) => ({
    ...event,
    meta: {
      at: "2026-12-02T00:00:00.000Z",
      endOfLine: true,
      position: { index: 0, line },
    },
  }));
}

it("reads and folds snapshots produced by an independent module copy", async () => {
  const view = events.foldEvents(events.emptySessionView(), stampTestEvents(opening));
  vi.resetModules();
  const other = await import("./public-view.js");
  expect(other.call).not.toBe(events.call);
  expect(other.call(view, "c")).toMatchObject({ name: "lookup" });
  const copied = other.foldEvents(view, []);
  expect(events.calls(copied)).toEqual(other.calls(view));
});

const opening: Fact[] = [
  { type: "session.started", data: {} },
  { type: "turn.started", data: { turnId: "turn_0", cause: { deliveryId: "d" }, follows: null } },
  {
    type: "model.requested",
    data: { modelRunId: "r", owner: { turnId: "turn_0" }, settingsRevision: 1 },
  },
  {
    type: "call.requested",
    data: {
      callId: "c",
      owner: { modelRunId: "r" },
      capability: { kind: "tool", name: "lookup" },
      catalogRevision: "catalog-1",
      executionOwner: "runtime",
      input: { nested: ["original"] },
      inputDigest: "input-1",
      ordinal: 0,
    },
  },
];

it("keeps snapshots opaque and immutable through later folds and consumer mutations", () => {
  const initial = events.emptySessionView();
  expect(initial).not.toHaveProperty("calls");
  const observed = events.foldEvents(initial, stampTestEvents(opening));
  const call = events.call(observed, "c");
  expect(call).toMatchObject({
    name: "lookup",
    kind: "tool",
    state: "requested",
    turnId: "turn_0",
  });
  expect(events.call(initial, "c")).toBeUndefined();
  const input = call?.input;
  if (typeof input !== "object" || input === null) throw new Error("Missing call input.");
  expect(Reflect.set(input, "nested", [])).toBe(false);
  const ended = events.foldEvents(
    observed,
    stampTestEvents([
      ...opening,
      { type: "call.started", data: { callId: "c" } },
      {
        type: "call.settled",
        data: {
          callId: "c",
          outcome: "failed",
          error: { code: "LOOKUP_FAILED", message: "Try again." },
        },
      },
    ]),
  );
  expect(events.call(ended, "c")).toMatchObject({
    state: "failed",
    error: { code: "LOOKUP_FAILED" },
  });
  expect(events.call(observed, "c")).toEqual(call);
  expect(events.calls(ended, { kind: "agent" })).toEqual([]);
  expect(events.calls(ended, { turnId: "turn_0" })).toHaveLength(1);
});

it("publishes complete commits and retains partial lines across replay overlap", () => {
  const [first, last] = stampTestEvents(opening.slice(0, 2));
  const line = { ...first!, meta: { ...first!.meta, endOfLine: false } };
  const tail = {
    ...last!,
    meta: { ...line.meta, endOfLine: true, position: { line: 0, index: 1 } },
  };
  const future = {
    ...stampTestEvents([opening[2]!])[0]!,
    meta: { ...last!.meta, position: { line: 1, index: 0 } },
  };
  const pending = events.foldEvents(events.emptySessionView(), [line, future]);
  expect(events.session(pending).status).toBe("new");
  const committed = events.foldEvents(pending, [line, tail]);
  expect(events.session(committed).status).toBe("open");
  expect(events.turns(committed)).toHaveLength(1);
  expect(events.modelRuns(committed, { turnId: "turn_0" })).toHaveLength(1);
  expect(events.session(pending).status).toBe("new");
});

it("projects interactions without exposing callback URLs through waiting or activity", () => {
  const view = events.foldEvents(
    events.emptySessionView(),
    stampTestEvents([
      ...opening.slice(0, 3),
      { type: "model.settled", data: { modelRunId: "r", outcome: "completed" } },
      {
        type: "interaction.opened",
        data: {
          interactionId: "i",
          subject: { turnId: "turn_0" },
          subjectRevision: 0,
          request: {
            kind: "sign-in",
            title: "Connect",
            prompt: "Connect your account.",
            signIn: {
              name: "crm",
              url: "https://public.example/auth",
              callbackUrl: "https://private.example/callback",
            },
          },
        },
      },
    ]),
  );
  expect(events.openInteractions(view)).toHaveLength(1);
  const aboutTurn = events.openInteractions(view, { about: { turnId: "turn_0" } });
  expect(aboutTurn.map((row) => row.interactionId)).toEqual(["i"]);
  expect(aboutTurn[0]).toMatchObject({
    subject: { turnId: "turn_0" },
    subjectRevision: 0,
  });
  expect(Object.isFrozen(aboutTurn)).toBe(true);
  expect(Object.isFrozen(aboutTurn[0])).toBe(true);
  expect(events.openInteractions(view, { about: { responseId: "missing" } })).toEqual([]);
  expect(events.waiting(view, "turn_0")?.on).toBe("interaction");
  expect(events.activity(view).kind).toBe("waiting-on-interaction");
  expect(
    JSON.stringify([events.openInteractions(view), events.waiting(view, "turn_0"), events.activity(view)]),
  ).not.toContain("private.example");
});

it("leaves a call whose tool set label: false out of activity", () => {
  const running = (callId: string, capability: { kind: "tool"; name: string; hidden?: true }) =>
    [
      {
        type: "call.requested",
        data: {
          callId,
          owner: { modelRunId: "r" },
          capability,
          input: {},
          inputDigest: `input-${callId}`,
          catalogRevision: "catalog-1",
          executionOwner: "runtime",
          ordinal: 0,
        },
      },
      { type: "call.started", data: { callId } },
    ] satisfies Fact[];
  const hidden = events.foldEvents(
    events.emptySessionView(),
    stampTestEvents([
      ...opening.slice(0, 3),
      ...running("react", { kind: "tool", name: "react", hidden: true }),
    ] as Fact[]),
  );
  expect(events.call(hidden, "react")).toMatchObject({ hidden: true, name: "react" });
  expect(events.showsActivity(events.call(hidden, "react")!)).toBe(false);
  expect(events.activity(hidden)).toEqual({ kind: "thinking" });

  const shown = events.foldEvents(
    hidden,
    stampTestEvents([
      ...opening.slice(0, 3),
      ...running("react", { kind: "tool", name: "react", hidden: true }),
      ...running("lookup", { kind: "tool", name: "lookup" }),
    ] as Fact[]),
  );
  expect(events.call(shown, "lookup")).not.toHaveProperty("hidden");
  expect(events.activity(shown)).toEqual({ kind: "calling", names: ["Lookup"] });
});

it.each([
  { hidden: true as const, activity: { kind: "thinking" } },
  { hidden: undefined, activity: { kind: "waiting-on-tasks", tasks: [{ name: "react" }] } },
])("reads a task its call started with hidden=$hidden", ({ hidden, activity }) => {
  const capability = { kind: "tool", name: "react", ...(hidden && { hidden }) } as const;
  const view = events.foldEvents(
    events.emptySessionView(),
    stampTestEvents([
      ...opening.slice(0, 3),
      {
        type: "call.requested",
        data: {
          callId: "c",
          owner: { modelRunId: "r" },
          capability,
          inputDigest: "input-c",
          catalogRevision: "catalog-1",
          executionOwner: "runtime",
          ordinal: 0,
        },
      },
      {
        type: "task.started",
        data: { taskId: "t", kind: "tool", name: "react", startedBy: { callId: "c" } },
      },
      { type: "call.started", data: { callId: "c", taskId: "t" } },
      { type: "model.settled", data: { modelRunId: "r", outcome: "completed" } },
    ] as Fact[]),
  );
  expect(events.activity(view)).toMatchObject(activity);
});
