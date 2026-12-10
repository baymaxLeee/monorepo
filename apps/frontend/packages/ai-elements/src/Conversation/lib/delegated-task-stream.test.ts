import { expect, test, vi } from "vitest";

import type { ConversationHost } from "./session-host";

const { authFetch } = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock("@repo/api", () => ({
  authFetch,
  conversationDelegatedTaskStreamUrl: (
    conversationId: string,
    taskId: string,
    options: { parentSessionId?: string; cursor?: number },
  ) => {
    const query = new URLSearchParams();
    if (options.parentSessionId) query.set("parent_session_id", options.parentSessionId);
    if (options.cursor !== undefined) query.set("cursor", String(options.cursor));
    return `/conversations/${conversationId}/tasks/${taskId}?${query.toString()}`;
  },
}));

import { followDelegatedTaskStream, type DelegatedTaskStreamFrame } from "./delegated-task-stream";

type LocalBridge = Extract<ConversationHost, { kind: "local" }>["bridge"];
type LocalStream = Awaited<ReturnType<LocalBridge["openDelegatedTaskStream"]>>;
type LocalFrame = LocalStream["frame"];

function frame(
  cursor: number,
  status: DelegatedTaskStreamFrame["status"] = "working",
): DelegatedTaskStreamFrame & LocalFrame {
  return { childSessionId: "child", cursor, status, messages: [], interactionBindings: [] };
}

function eventStream(...frames: DelegatedTaskStreamFrame[]) {
  return new Response(frames.map((value) => `id: ${value.cursor}\ndata: ${JSON.stringify(value)}\n\n`).join(""), {
    headers: { "Content-Type": "text/event-stream" },
  });
}

test("Cloud child stream reconnects from its journal cursor and ignores repeated frames", async () => {
  authFetch.mockReset();
  authFetch.mockResolvedValueOnce(eventStream(frame(1)));
  authFetch.mockResolvedValueOnce(eventStream(frame(1), frame(2)));
  const stop = new AbortController();
  const seen: number[] = [];
  const host = { kind: "cloud", submitInteractionResponse: vi.fn() } as ConversationHost;

  await followDelegatedTaskStream(
    host,
    "conversation",
    "task",
    "parent-child",
    (value) => {
      seen.push(value.cursor);
      if (value.cursor === 2) stop.abort();
    },
    stop.signal,
  );

  expect(seen).toEqual([1, 2]);
  expect(String(authFetch.mock.calls[0]?.[0])).toContain("parent_session_id=parent-child");
  expect(String(authFetch.mock.calls[0]?.[0])).not.toContain("cursor=");
  expect(String(authFetch.mock.calls[1]?.[0])).toContain("cursor=1");
});

test("Cloud child stream closes after its terminal frame", async () => {
  authFetch.mockReset();
  authFetch.mockResolvedValueOnce(eventStream(frame(3, "ended")));
  const seen: number[] = [];
  await followDelegatedTaskStream(
    { kind: "cloud" },
    "conversation",
    "task",
    undefined,
    (value) => seen.push(value.cursor),
    new AbortController().signal,
  );
  expect(seen).toEqual([3]);
  expect(authFetch).toHaveBeenCalledTimes(1);
});

test("Desktop child stream closes a subscription when abort wins the open race", async () => {
  let resolveOpen!: (value: LocalStream) => void;
  const bridge = {
    subscribe: vi.fn(() => vi.fn()),
    openDelegatedTaskStream: vi.fn(
      () =>
        new Promise<LocalStream>((resolve) => {
          resolveOpen = resolve;
        }),
    ),
    closeDelegatedTaskStream: vi.fn(async () => {}),
  };
  const stop = new AbortController();
  const following = followDelegatedTaskStream(
    { kind: "local", bridge },
    "conversation",
    "task",
    undefined,
    vi.fn(),
    stop.signal,
  );
  stop.abort();
  resolveOpen({ subscriptionId: "subscription", frame: frame(1) });
  await following;
  expect(bridge.closeDelegatedTaskStream).toHaveBeenCalledWith("subscription");
});

test("Desktop child stream closes immediately after an ended initial frame", async () => {
  const bridge = {
    subscribe: vi.fn(() => vi.fn()),
    openDelegatedTaskStream: vi.fn(async () => ({ subscriptionId: "subscription", frame: frame(4, "ended") })),
    closeDelegatedTaskStream: vi.fn(async () => {}),
  };
  await followDelegatedTaskStream(
    { kind: "local", bridge },
    "conversation",
    "task",
    undefined,
    vi.fn(),
    new AbortController().signal,
  );
  expect(bridge.closeDelegatedTaskStream).toHaveBeenCalledWith("subscription");
});
