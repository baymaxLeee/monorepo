import { beforeEach, expect, it, vi } from "vitest";

import type { LocalEvent } from "../contracts/bridge.generated";
import type { FetchApi } from "../src/host/platform-bridge";
import { PartitionRegistry, type PartitionClient } from "../src/partition-registry";

const workers = vi.hoisted(() => ({
  open: vi.fn(),
  close: vi.fn(),
  call: vi.fn(),
  requests: [] as FetchApi[],
  events: [] as ((event: LocalEvent) => void)[],
}));
vi.mock("../src/host-runtime", () => ({
  RuntimeHost: class {
    open = workers.open;
    close = workers.close;
    call = workers.call;
    constructor(_: string, request: FetchApi, emit: (event: LocalEvent) => void) {
      workers.requests.push(request);
      workers.events.push(emit);
    }
  },
}));

const scope = "a".repeat(64);
function client() {
  const auth = { identity: () => scope, valid: vi.fn(() => true), fetch: vi.fn(async () => Response.json({})) };
  const peer: PartitionClient = { auth, drafts: new Set(), sessions: new Set(), delegated: new Set(), notify: vi.fn() };
  return { peer, auth, controller: new AbortController() };
}
beforeEach(() => {
  workers.requests.length = workers.events.length = 0;
  for (const fn of [workers.open, workers.close, workers.call]) fn.mockReset().mockResolvedValue(undefined);
});

it("sends permission prompts only to authenticated subscribers of the live session", async () => {
  const registry = new PartitionRegistry("/home", "/app", ["/home"]);
  const [owner, other, expired] = [client(), client(), client()];
  for (const p of [owner, other, expired]) await registry.attach(p.peer, scope, p.controller.signal);
  owner.peer.sessions.add("active");
  other.peer.sessions.add("unrelated");
  expired.peer.sessions.add("active");
  expired.auth.valid.mockReturnValue(false);
  const event = { type: "desktop-permission-required", sessionId: "active", permission: "accessibility" } as const;
  workers.events[0](event);
  expect(owner.peer.notify).toHaveBeenCalledWith(event);
  expect(other.peer.notify).not.toHaveBeenCalled();
  expect(expired.peer.notify).not.toHaveBeenCalled();
  workers.events[0]({ type: "stream", sessionId: "active", segmentId: "segment", chunk: null, index: 0 });
  workers.events[0](event);
  expect(owner.peer.notify).toHaveBeenCalledTimes(2);
  for (const p of [owner, other, expired]) await registry.detach(p.peer);
});

it("retires one generation before sharing the next, even if cleanup fails and a waiter disconnects", async () => {
  const registry = new PartitionRegistry("/home", "/app", ["/home"]);
  const first = client();
  const cleanup = Promise.withResolvers<void>();
  workers.close.mockReturnValueOnce(cleanup.promise);
  await registry.attach(first.peer, scope, first.controller.signal);
  const detached = expect(registry.detach(first.peer)).rejects.toThrow("unconfirmed");
  const gone = client();
  const reconnect = expect(registry.attach(gone.peer, scope, gone.controller.signal)).rejects.toThrow("关闭");
  gone.controller.abort();
  const peers = [client(), client()];
  const connected = Promise.all(peers.map((p) => registry.attach(p.peer, scope, p.controller.signal)));
  expect(workers.open).toHaveBeenCalledTimes(1);
  await expect(workers.requests[0]("/api/ai-gateway-server/models/provider")).rejects.toThrow("登录");
  await workers.requests[0]("/api/tools-server/generations/cancel");
  expect(first.auth.fetch).toHaveBeenCalledTimes(1);
  cleanup.reject(new Error("unconfirmed"));
  await Promise.all([detached, reconnect, connected]);
  expect(registry.get(gone.peer)).toBeUndefined();
  expect(registry.get(peers[0].peer)).toBe(registry.get(peers[1].peer));
  expect(workers.open).toHaveBeenCalledTimes(2);
  await expect(workers.requests[0]("/api/tools-server/generations/cancel")).rejects.toThrow("登录");
  await Promise.all(peers.map((p) => registry.detach(p.peer)));
  expect(workers.close).toHaveBeenCalledTimes(2);
});

it("drops only the departing client's drafts and delegated subscriptions and rotates credentials", async () => {
  const registry = new PartitionRegistry("/home", "/app", ["/home"]);
  const first = client();
  const last = client();
  for (const p of [first, last]) await registry.attach(p.peer, scope, p.controller.signal);
  first.auth.valid.mockReturnValue(false);
  await workers.requests[0]("/api/tools-server/search");
  expect(first.auth.fetch).not.toHaveBeenCalled();
  expect(last.auth.fetch).toHaveBeenCalledOnce();
  first.peer.drafts.add("draft");
  first.peer.delegated.add("sub");
  await registry.detach(first.peer);
  await registry.detach(first.peer);
  expect(workers.call.mock.calls).toEqual([
    [{ method: "discardEmpty", payload: "draft" }],
    [{ method: "closeDelegatedTaskStream", payload: "sub" }],
  ]);
  workers.events[0]({ type: "runtime-ready" });
  expect(first.peer.notify).not.toHaveBeenCalled();
  expect(last.peer.notify).toHaveBeenCalledOnce();
  expect(workers.close).not.toHaveBeenCalled();
  await registry.detach(last.peer);
  expect(workers.close).toHaveBeenCalledOnce();
});

it("evicts a failed shared open once and allows a fresh connection", async () => {
  const registry = new PartitionRegistry("/home", "/app", ["/home"]);
  workers.open.mockRejectedValueOnce(new Error("open failed"));
  const peers = [client(), client()];
  await Promise.all(
    peers.map((p) => expect(registry.attach(p.peer, scope, p.controller.signal)).rejects.toThrow("open failed")),
  );
  expect(workers.close).toHaveBeenCalledOnce();
  expect(workers.open).toHaveBeenCalledOnce();
  await registry.attach(peers[0].peer, scope, peers[0].controller.signal);
  expect(workers.open).toHaveBeenCalledTimes(2);
  await registry.detach(peers[0].peer);
});
