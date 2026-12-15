import type { Session } from "@repo/runtime-local/auth";
import type { LocalEvent } from "@repo/runtime-local/bridge";
import { expect, it, vi } from "vitest";

import { PlatformSession } from "../electron/platform-session";

function account(workspaceId = "one", accessToken = "token"): Session {
  return {
    user: { id: "user", activeWorkspace: { tenantId: "t", workspaceId, status: "active" } },
    accessToken,
    expiresAt: "2099-01-01T00:00:00Z",
  };
}

const socket = () => ({
  connected: true,
  authorize: vi.fn(async () => {}),
  close: vi.fn(async () => {}),
  call: vi.fn(async () => undefined as never),
});

function fixture() {
  const native = {
    authenticate: vi.fn(async () => account()),
    switchWorkspace: vi.fn(async (id: string) => account(id, "switched")),
    logout: vi.fn(async () => {}),
  };
  const client = socket();
  const connect = vi.fn(async (_login: unknown, _scope: string, _emit: (event: LocalEvent) => void) => client);
  const emit = vi.fn(),
    clear = vi.fn();
  const auth = new PlatformSession("https://platform.test", native, connect, emit, clear);
  return { auth, native, client, connect, emit, clear };
}

it("shares refresh and fences a late result after logout", async () => {
  const { auth, native, connect } = fixture();
  const pending = Promise.withResolvers<Session>();
  native.authenticate.mockReturnValueOnce(pending.promise);
  const attempts = [auth.refresh(), auth.refresh()];
  await auth.logout();
  pending.resolve(account());
  expect(await Promise.all(attempts)).toEqual([{ status: "signed-out" }, { status: "signed-out" }]);
  expect(native.authenticate).toHaveBeenCalledTimes(1);
  expect(connect).not.toHaveBeenCalled();
  await expect(auth.local()).rejects.toThrow("登录");
});

it("never hands an old renderer action to an identity still being selected", async () => {
  const { auth, native, connect } = fixture();
  await auth.refresh();
  const selection = Promise.withResolvers<Session>();
  native.switchWorkspace.mockReturnValueOnce(selection.promise);
  const switching = auth.switchWorkspace("two");
  const request = auth.local();
  selection.resolve(account("two", "new"));
  await switching;
  await expect(request).rejects.toThrow("登录");
  expect(connect).not.toHaveBeenCalled();
  await auth.logout();
});

it("drops a late handshake, its events and a dialog result across workspace changes", async () => {
  const { auth, client, connect, emit, clear } = fixture();
  const opening = Promise.withResolvers<typeof client>();
  connect.mockReturnValueOnce(opening.promise);
  await auth.refresh();
  const call = await auth.local();
  const pending = call("list");
  expect(connect).toHaveBeenCalledOnce();
  await auth.switchWorkspace("two");
  expect(clear).toHaveBeenCalledOnce();
  const old = connect.mock.calls[0]![2];
  old({ type: "runtime-ready" });
  opening.resolve(client);
  await expect(pending).rejects.toThrow("改变");
  await expect(call("grantWorkspace", "/old")).rejects.toThrow("改变");
  expect(client.call).not.toHaveBeenCalled();
  expect(client.close).toHaveBeenCalledOnce();
  expect(emit).not.toHaveBeenCalled();
  await auth.logout();
});

it("disconnects only local execution, suppresses late events and never replays a call", async () => {
  const { auth, client, connect, emit, clear } = fixture();
  await auth.refresh();
  const call = await auth.local();
  await Promise.all([call("list"), call("projects")]);
  expect(connect).toHaveBeenCalledOnce();
  const old = connect.mock.calls[0]![2];
  client.connected = false;
  old({ type: "runtime-error", message: "disconnected" });
  expect(clear).toHaveBeenCalledOnce();
  const next = socket();
  connect.mockResolvedValueOnce(next);
  await call("list");
  old({ type: "runtime-ready" });
  expect(emit).toHaveBeenCalledTimes(1);
  expect(client.call).toHaveBeenCalledTimes(2);
  expect(next.call).toHaveBeenCalledTimes(1);
  await auth.logout();
  expect(next.close).toHaveBeenCalledOnce();
});

it("refresh completes while a local reauthorization is blocked, then logout fences its result", async () => {
  const { auth, native, client, emit } = fixture();
  const renewal = Promise.withResolvers<void>();
  client.authorize.mockReturnValueOnce(renewal.promise);
  await auth.refresh();
  const call = await auth.local();
  await call("list");
  native.authenticate.mockResolvedValueOnce(account("one", "fresh"));
  expect(await auth.refresh()).toMatchObject({ status: "ok", session: { accessToken: "fresh" } });
  const waiting = call("projects");
  await auth.logout();
  renewal.resolve();
  await expect(waiting).rejects.toThrow("改变");
  expect(client.authorize).toHaveBeenCalledOnce();
  expect(client.call).toHaveBeenCalledOnce();
  expect(emit).not.toHaveBeenCalled();
});
