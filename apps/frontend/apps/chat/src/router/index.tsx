import { ConversationProductContext } from "@repo/ai-elements/conversation/lib/product";
import { TooltipProvider } from "@repo/design-system";
import { Navigate, Outlet, replace, type RouteObject } from "react-router-dom";

import { chatProduct } from "../product";

function ChatRoot() {
  return (
    <TooltipProvider>
      <ConversationProductContext.Provider value={chatProduct}>
        <Outlet />
      </ConversationProductContext.Provider>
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
          {
            path: "conversations",
            lazy: () => import("../pages/conversations"),
          },
          {
            path: "conversations/:id",
            lazy: () => import("../pages/chat"),
          },
          { path: "*", element: <Navigate to="/404" replace /> },
        ],
      },
    ],
  },
];
