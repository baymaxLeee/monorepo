import { createMemoryRouter, type RouteObject } from "react-router-dom";
import { expect, test, vi } from "vitest";

import { routes } from ".";

function paths(items: RouteObject[]): string[] {
  return items
    .flatMap((route) => [route.path, ...(route.children ? paths(route.children) : [])])
    .filter((path): path is string => Boolean(path));
}

test("Chat exposes the shared cloud routes and the Desktop local-session controller", () => {
  expect(paths(routes)).toContain("local/:id");
  expect(paths(routes)).not.toContain("local/:id/agent-ui");
  expect(paths(routes)).toContain("conversations/:id");
  expect(paths(routes)).not.toContain("conversations/:id/agent-ui");
});

test("Chat resolves the home URL before mounting its layout and keeps the requested location", async () => {
  const home = routes[0]!.children!.find((child) => child.index)!;
  const router = createMemoryRouter(
    [{ path: "/platform/chat", children: [home, { path: "conversations", Component: () => null }] }],
    { initialEntries: ["/platform/chat?location=local&panel=memory"] },
  );
  try {
    await vi.waitFor(() => expect(router.state.initialized).toBe(true));
    expect(router.state.location).toMatchObject({
      pathname: "/platform/chat/conversations",
      search: "?location=local&panel=memory",
    });
    expect(router.state.historyAction).toBe("REPLACE");
  } finally {
    router.dispose();
  }
});
