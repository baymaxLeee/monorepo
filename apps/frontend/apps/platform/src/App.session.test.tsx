import { usePlatformStore, type PlatformUser } from "@repo/shared/platform";
import { act, render } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";

import { App } from "./App";
import { queryClient } from "./query-client";

vi.mock("./router", async () => {
  const React = await import("react");
  const { createMemoryRouter } = await import("react-router-dom");
  return { router: createMemoryRouter([{ path: "/", element: React.createElement("div") }]) };
});

function user(workspaceId: string): PlatformUser {
  const membership = {
    tenantId: "tenant",
    workspaceId,
    workspaceName: workspaceId,
    role: "member" as const,
    status: "active" as const,
  };
  return {
    id: "user",
    account: "user",
    email: "",
    displayName: "User",
    avatarUrl: "",
    locale: "zh",
    timezone: "UTC",
    theme: "system",
    marketingOptIn: false,
    emailVerified: true,
    roles: [],
    memberships: [membership],
    activeWorkspace: membership,
  };
}

function publish(value: PlatformUser) {
  globalThis.dispatchEvent(new CustomEvent("api:session", { detail: { user: value } }));
}

afterEach(() => {
  queryClient.clear();
  usePlatformStore.getState().resetPlatformState();
});

test("workspace rotation clears scoped server state while token refresh in the same scope preserves it", () => {
  render(<App />);
  act(() => publish(user("one")));
  queryClient.setQueryData(["cloud-conversations"], { workspace: "one" });

  act(() => publish(user("one")));
  expect(queryClient.getQueryData(["cloud-conversations"])).toEqual({ workspace: "one" });

  act(() => publish(user("two")));
  expect(queryClient.getQueryData(["cloud-conversations"])).toBeUndefined();
});
