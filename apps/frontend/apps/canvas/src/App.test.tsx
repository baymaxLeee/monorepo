import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { createMemoryRouter, Outlet, RouterProvider, useLocation } from "react-router-dom";
import { expect, test, vi } from "vitest";

import { App } from "./App";
import CanvasesPage from "./pages/canvases";
import ProjectLayout from "./pages/projectLayout";
import { routes } from "./router";

vi.mock("@repo/api/canvas", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  canvasGetProject: vi.fn(async () => ({ project: { name: "测试项目" } })),
  canvasListCanvases: vi.fn(async () => ({
    items: [],
    page: { page_num: 1, page_size: 20, total: 0 },
  })),
}));

function renderRouter(children: Parameters<typeof createMemoryRouter>[0], path: string) {
  const router = createMemoryRouter(children, { initialEntries: [path] });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

function expectCanvasWithoutSecondaryNavigation() {
  expect(screen.queryByRole("navigation", { name: "Canvas 导航" })).toBeNull();
  expect(document.querySelector('aside[aria-label="Canvas 菜单"]')).toBeNull();
  const main = screen.getByRole("main");
  expect(main.className).toContain("h-full");
  expect(main.parentElement?.className).toContain("flex");
}

test("Canvas root and project index redirect to their existing default pages", () => {
  const canvasRoutes = routes[0]?.children ?? [];
  const root = canvasRoutes.find((route) => route.index);
  const project = canvasRoutes.find((route) => route.path === "projects/:projectId");
  const projectIndex = project?.children?.find((route) => route.index);

  expect(root?.element).toMatchObject({ props: { replace: true, to: "projects" } });
  expect(projectIndex?.element).toMatchObject({ props: { replace: true, to: "canvases" } });
});

test.each(["/platform/canvas/projects", "/platform/canvas/projects/p1/studio/c1"])(
  "App renders %s without Canvas secondary navigation and with a full-height content area",
  (path) => {
    renderRouter([{ path: "*", element: <App /> }], path);

    expectCanvasWithoutSecondaryNavigation();
  },
);

test("videos link to resources, whose existing back button returns to projects", async () => {
  function CurrentPage() {
    return <h2>{useLocation().pathname}</h2>;
  }
  const router = renderRouter(
    [
      {
        path: "/platform/canvas",
        element: <App />,
        children: [
          {
            path: "projects/:projectId",
            element: <ProjectLayout />,
            children: [
              {
                path: "canvases",
                element: (
                  <>
                    <CanvasesPage />
                    <Outlet />
                  </>
                ),
              },
              { path: "resources", element: <CurrentPage /> },
            ],
          },
          { path: "projects", element: <CurrentPage /> },
        ],
      },
    ],
    "/platform/canvas/projects/p1/canvases",
  );

  expect(await screen.findByRole("heading", { name: "测试项目" })).toBeDefined();
  const resourcesLink = screen.getByRole("link", { name: "进入资产库" });
  expect(resourcesLink.getAttribute("href")).toBe("/platform/canvas/projects/p1/resources");
  fireEvent.click(resourcesLink);
  expect(await screen.findByRole("heading", { name: "/platform/canvas/projects/p1/resources" })).toBeDefined();
  expectCanvasWithoutSecondaryNavigation();

  fireEvent.click(screen.getByRole("button", { name: "返回项目" }));
  expect(await screen.findByRole("heading", { name: "/platform/canvas/projects" })).toBeDefined();
  expect(router.state.location.pathname).toBe("/platform/canvas/projects");
});
