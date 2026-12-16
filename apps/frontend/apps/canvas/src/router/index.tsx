import { type RouteObject, Navigate } from "react-router-dom";

import { App } from "../App";
import { openCanvasStudio } from "../pages/studio/agent/document-route";
export const routes: RouteObject[] = [
  {
    element: <App />,
    children: [
      { index: true, element: <Navigate replace to="projects" /> },
      {
        path: "projects",
        lazy: async () => ({ Component: (await import("../pages/projects")).default }),
      },
      {
        path: "projects/:projectId",
        lazy: async () => ({ Component: (await import("../pages/projectLayout")).default }),
        children: [
          { index: true, element: <Navigate replace to="canvases" /> },
          {
            path: "canvases",
            lazy: async () => ({ Component: (await import("../pages/canvases")).default }),
          },
          {
            path: "resources",
            lazy: async () => ({ Component: (await import("../pages/resources")).default }),
          },
        ],
      },
      {
        path: "projects/:projectId/studio/:canvasId",
        loader: openCanvasStudio,
        lazy: async () => ({ Component: (await import("../pages/studio")).default }),
      },
      {
        path: "projects/:projectId/canvases/:canvasId",
        loader: openCanvasStudio,
        lazy: async () => ({ Component: (await import("../pages/studio")).default }),
      },
      { path: "*", element: <Navigate replace to="projects" /> },
    ],
  },
];
