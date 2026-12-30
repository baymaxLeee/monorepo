import { expect, test, vi } from "vitest";

import type { ConversationHost } from "./session-host";

const { authFetch } = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock("@repo/api", () => ({
  authFetch,
  conversationDelegatedTreeStreamUrl: (id: string) => `/conversations/${id}/agents/stream`,
}));

import { AgentTreeStream, childStreamKey } from "./agent-tree-stream";
import type { ChatUIMessage } from "./chat-message";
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

const messages: ChatUIMessage[] = [
  {
    id: "spawn",
    role: "assistant",
    parts: [
      {
        type: "tool-spawn_agent",
        toolCallId: "call",
        state: "output-available",
        input: { task_name: "worker" },
        output: { taskId: "task" },
      },
    ],
  },
];

function eventStream(...frames: DelegatedTaskStreamFrame[]) {
  return new Response(
    frames.map((frame) => `data: ${JSON.stringify({ taskId: "task", name: "worker", frame })}\n\n`).join(""),
  );
}

test("observing the SDK tail does not rescan settled tool calls and still discovers a replaced prefix", () => {
  const read = vi.fn(() => messages[0].parts);
  const stable = {
    id: "first",
    role: "assistant" as const,
    get parts() {
      return read();
    },
  };
  const tree = new AgentTreeStream({ kind: "cloud", product: "chat" }, "root");
  authFetch.mockReset().mockImplementation(() => new Promise(() => {}));
  try {
    tree.observe([stable]);
    read.mockClear();
    for (let i = 0; i < 20; i++) {
      tree.observe([stable, { id: "tail", role: "assistant", parts: [{ type: "text", text: String(i) }] }]);
    }
    expect(read).not.toHaveBeenCalled();
    const earlier: ChatUIMessage = {
      id: "other",
      role: "assistant",
      parts: [
        {
          type: "tool-spawn_agent",
          toolCallId: "second",
          state: "output-available",
          input: { task_name: "second" },
          output: { taskId: "two" },
        },
      ],
    };
    tree.observe([earlier, stable]);
    expect(tree.getSnapshot().get(childStreamKey("two"))?.name).toBe("second");
    expect(authFetch).toHaveBeenCalledTimes(1);
  } finally {
    tree.dispose();
  }
});

test("a cloud reconnect replays snapshots without rolling back a source's cursor", async () => {
  authFetch.mockReset();
  authFetch.mockResolvedValueOnce(eventStream(frame(2)));
  authFetch.mockResolvedValueOnce(eventStream(frame(1), frame(2), frame(3, "ended")));
  const tree = new AgentTreeStream({ kind: "cloud", product: "chat" }, "root");
  const seen: number[] = [];
  tree.subscribe(() => {
    const cursor = tree.getSnapshot().get(childStreamKey("task"))?.frame?.cursor;
    if (cursor !== undefined) seen.push(cursor);
  });
  try {
    tree.observe(messages);
    await vi.waitFor(() => expect(seen).toEqual([2, 3]));
    expect(authFetch.mock.calls.map(([url]) => url)).toEqual([
      "/conversations/root/agents/stream",
      "/conversations/root/agents/stream",
    ]);
  } finally {
    tree.dispose();
  }
});

test("Desktop reconnect preserves the last visible child and ignores a stale initial frame", async () => {
  let receive!: Parameters<LocalBridge["subscribe"]>[0];
  const off = vi.fn();
  const opened = Promise.withResolvers<LocalStream>();
  const first = frame(4);
  const bridge = {
    subscribe: vi.fn((listener: typeof receive) => {
      receive = listener;
      return off;
    }),
    openDelegatedTaskStream: vi
      .fn()
      .mockResolvedValueOnce({ subscriptionId: "first", frame: first })
      .mockReturnValueOnce(opened.promise),
    closeDelegatedTaskStream: vi.fn(async () => {}),
  };
  const tree = new AgentTreeStream({ kind: "local", bridge }, "root");
  const child = () => tree.getSnapshot().get(childStreamKey("task"));
  try {
    tree.observe(messages);
    await vi.waitFor(() => expect(child()?.frame).toBe(first));
    receive({ type: "delegated-task-stream", subscriptionId: "first", frame: null });
    await vi.waitFor(() => expect(child()?.error).toContain("断开"));
    const retry = child()?.retry;
    retry?.();
    retry?.();
    expect(bridge.openDelegatedTaskStream).toHaveBeenCalledTimes(2);
    expect(child()?.error).toBeUndefined();
    expect(child()?.frame).toBe(first);
    opened.resolve({ subscriptionId: "second", frame: frame(2) });
    await opened.promise;
    expect(child()?.frame).toBe(first);
    for (const [cursor, status] of [
      [5, "completed"],
      [6, "working"],
      [7, "completed"],
    ] as const) {
      receive({ type: "delegated-task-stream", subscriptionId: "second", frame: frame(cursor, status) });
      expect(child()?.frame?.status).toBe(status);
      expect(bridge.closeDelegatedTaskStream).toHaveBeenCalledTimes(1);
    }
    receive({ type: "delegated-task-stream", subscriptionId: "second", frame: frame(8, "ended") });
    await vi.waitFor(() => expect(bridge.closeDelegatedTaskStream).toHaveBeenCalledTimes(2));
    expect(child()?.frame?.cursor).toBe(8);
    expect(off).toHaveBeenCalledTimes(2);
  } finally {
    tree.dispose();
  }
});

test("working child body frames publish the latest snapshot once per short render batch", async () => {
  let receive!: Parameters<LocalBridge["subscribe"]>[0];
  const bridge = {
    subscribe: vi.fn((listener: typeof receive) => {
      receive = listener;
      return vi.fn();
    }),
    openDelegatedTaskStream: vi.fn(async () => ({ subscriptionId: "stream", frame: frame(1) })),
    closeDelegatedTaskStream: vi.fn(async () => {}),
  };
  const tree = new AgentTreeStream({ kind: "local", bridge }, "root");
  const key = childStreamKey("task");
  const seen: number[] = [];
  tree.subscribe(() => {
    const cursor = tree.getSnapshot().get(key)?.frame?.cursor;
    if (cursor !== undefined) seen.push(cursor);
  });
  try {
    tree.observe(messages);
    await vi.waitFor(() => expect(tree.getSnapshot().get(key)?.frame?.cursor).toBe(1));
    seen.length = 0;
    for (let cursor = 2; cursor <= 21; cursor++) {
      receive({ type: "delegated-task-stream", subscriptionId: "stream", frame: frame(cursor) });
    }
    expect(tree.getSnapshot().get(key)?.frame?.cursor).toBe(21);
    expect(seen).toEqual([]);
    await vi.waitFor(() => expect(seen).toEqual([21]));
  } finally {
    tree.dispose();
  }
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

test.each(["ended", "failed", "cancelled"] as const)(
  "Desktop child stream closes immediately on an initial %s frame",
  async (status) => {
    const bridge = {
      subscribe: vi.fn(() => vi.fn()),
      openDelegatedTaskStream: vi.fn(async () => ({ subscriptionId: "subscription", frame: frame(4, status) })),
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
  },
);

test("a failed cloud connection stays stopped until one tree retry and then exposes its first frame", async () => {
  authFetch.mockReset();
  authFetch
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(eventStream(frame(1, "ended")));
  const tree = new AgentTreeStream({ kind: "cloud", product: "chat" }, "root");
  const key = childStreamKey("task");
  try {
    tree.observe([{ ...messages[0], metadata: { fork: { conversationId: "original", messageId: "spawn" } } }]);
    expect(authFetch).not.toHaveBeenCalled();
    tree.observe(messages);
    await vi.waitFor(() => expect(tree.getCloudError()).toContain("404"));
    tree.observe(messages);
    expect(authFetch).toHaveBeenCalledTimes(1);
    const previous = tree.getSnapshot();
    tree.retryCloud();
    tree.retryCloud();
    expect(tree.getCloudError()).toBeUndefined();
    expect(tree.getSnapshot()).toBe(previous);
    await vi.waitFor(() => expect(tree.getSnapshot().get(key)?.frame?.status).toBe("ended"));
    expect(authFetch).toHaveBeenCalledTimes(2);
  } finally {
    tree.dispose();
  }
});
