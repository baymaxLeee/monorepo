import { openAgentUI } from "@repo/ai-elements/agent-ui-route";
import { TooltipProvider } from "@repo/design-system";
import { Navigate, Outlet, replace, type RouteObject } from "react-router-dom";

function ChatRoot() {
  return (
    <TooltipProvider>
      <Outlet />
    </TooltipProvider>
  );
}

export const routes: RouteObject[] = [
  {
    id: "chat-root",
    Component: ChatRoot,
    children: [
      {
        index: true,
        loader: ({ url }) => replace(`conversations${url.search}`),
      },
      {
        id: "chat-layout",
        lazy: () => import("../pages/layout"),
        children: [
          { path: "local/:id", lazy: () => import("../pages/local") },
          { path: "local/:id/agent-ui", loader: openAgentUI, lazy: () => import("../pages/local-agent-ui") },
          {
            path: "conversations",
            lazy: () => import("../pages/conversations"),
          },
          {
            path: "conversations/:id",
            lazy: () => import("../pages/chat"),
          },
          {
            path: "conversations/:id/agent-ui",
            loader: openAgentUI,
            lazy: () => import("../pages/agent-ui"),
          },
          { path: "*", element: <Navigate to="/404" replace /> },
        ],
      },
    ],
  },
];
