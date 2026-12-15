import { loadRemote } from "@module-federation/enhanced/runtime";
import { render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, replace, RouterProvider } from "react-router-dom";
import { expect, test, vi } from "vitest";

import { type App, loadApps } from "./app-registry";
import { loadRemoteRoutes, router, routes as platformRoutes } from "./index";

vi.mock("@module-federation/enhanced/runtime", () => ({ loadRemote: vi.fn() }));

vi.mock(import("./app-registry"), async (importOriginal) => ({
  ...(await importOriginal()),
  loadApps: vi.fn(),
}));
vi.mock(import("./access"), async (importOriginal) => ({
  ...(await importOriginal()),
  canDiscoverPlatformRoutes: async () => true,
  platformAccessMiddleware: async () => {},
  createAppAccessMiddleware: () => async () => {},
}));
vi.mock("../pages/layout", () => ({ Component: () => null }));

const app: App = {
  id: "remote-app",
  title: "Remote app",
  base_path: "/platform/remote-app",
  remote_name: "remote_app",
  expose_key: "./routes",
  entry: "/remote.js",
  requires_admin: false,
  is_enabled: true,
  sort_order: 0,
  created_at: "",
  updated_at: "",
};

test("retries loading remote routes after a failure", async () => {
  const error = new Error("Network unavailable");
  vi.mocked(loadRemote)
    .mockRejectedValueOnce(error)
    .mockResolvedValueOnce({ routes: [{ path: "dashboard" }] });

  await expect(loadRemoteRoutes(app)).rejects.toBe(error);
  await expect(loadRemoteRoutes(app)).resolves.toEqual([{ path: "dashboard" }]);

  expect(loadRemote).toHaveBeenCalledTimes(2);
});

test("shares pending and successful remote route loads", async () => {
  const routes = [{ path: "dashboard" }];
  const cachedApp = { ...app, id: "cached-remote-app" };
  vi.mocked(loadRemote).mockResolvedValue({ routes });

  const pending = loadRemoteRoutes(cachedApp);
  expect(loadRemoteRoutes(cachedApp)).toBe(pending);
  await expect(pending).resolves.toEqual(routes);
  expect(loadRemoteRoutes(cachedApp)).toBe(pending);

  expect(loadRemote).toHaveBeenCalledTimes(1);
});

test("mounts the remote when returning after an interrupted discovery", async () => {
  const remote = { ...app, id: "interrupted", base_path: "/platform/interrupted" };
  vi.mocked(loadApps).mockResolvedValue([remote]);
  let finishLoad!: () => void;
  const pending = new Promise<void>((resolve) => {
    finishLoad = resolve;
  });
  vi.mocked(loadRemote).mockReturnValueOnce(pending.then(() => ({ routes: [{ path: "dashboard" }] })));

  const path = remote.base_path + "/dashboard";
  const firstNavigation = router.navigate(path);
  await vi.waitFor(() => expect(loadRemote).toHaveBeenCalledOnce());
  await router.navigate("/404");
  finishLoad();
  await firstNavigation;
  await router.navigate(path);

  expect(router.state.matches.at(-1)?.route.path).toBe("dashboard");
  expect(router.state.errors).toBeNull();
  expect(loadRemote).toHaveBeenCalledOnce();
});

test("the signed-in root keeps the loading view until the Chat homepage is ready", async () => {
  const root = platformRoutes[0]!;
  const pending = Promise.withResolvers<null>();
  const loadChat = vi.fn(() => pending.promise);
  const entry = createMemoryRouter([
    {
      path: root.path,
      HydrateFallback: root.HydrateFallback,
      children: [
        root.children!.find((child) => child.index)!,
        { path: "login", loader: () => replace("/platform/chat") },
        { path: "platform/chat", loader: loadChat, Component: () => <div>新建会话</div> },
      ],
    },
  ]);
  const view = render(<RouterProvider router={entry} />);
  try {
    await waitFor(() => expect(loadChat).toHaveBeenCalledOnce());
    expect(screen.getByRole("status", { name: "正在加载 Comer" })).toBeTruthy();
    pending.resolve(null);
    expect(await screen.findByText("新建会话")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
    expect(entry.state.historyAction).toBe("REPLACE");
  } finally {
    entry.dispose();
    view.unmount();
  }
});
