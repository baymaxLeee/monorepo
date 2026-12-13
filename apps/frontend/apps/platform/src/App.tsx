import { ErrorBoundary, toast, Toaster, TooltipProvider } from "@repo/design-system";
import { Events, on, usePlatformStore } from "@repo/shared/platform";
import { QueryClientProvider } from "@tanstack/react-query";
import { ThemeProvider } from "next-themes";
import { useEffect } from "react";
import { RouterProvider } from "react-router-dom";
import { useShallow } from "zustand/react/shallow";

import { onSessionChange } from "./auth/session";
import { queryClient } from "./query-client";
import { router } from "./router";
import themeConfig from "./theme-config.json";

function userDataScope(user: ReturnType<typeof usePlatformStore.getState>["user"]) {
  if (!user) return null;
  return [user.id, user.activeWorkspace?.tenantId ?? "", user.activeWorkspace?.workspaceId ?? ""].join("\u0000");
}

export function App() {
  const { setUser, resetPlatformState } = usePlatformStore(
    useShallow((state) => ({
      setUser: state.setUser,
      resetPlatformState: state.resetPlatformState,
    })),
  );
  useEffect(() => {
    return onSessionChange((sessionUser) => {
      const currentUser = usePlatformStore.getState().user;
      const hadUser = currentUser !== null;
      if (sessionUser) {
        if (userDataScope(currentUser) !== null && userDataScope(currentUser) !== userDataScope(sessionUser)) {
          queryClient.clear();
        }
        setUser(sessionUser);
        return;
      }
      resetPlatformState();
      queryClient.clear();
      if (hadUser) {
        router.revalidate();
      }
    });
  }, [resetPlatformState, setUser]);

  useEffect(() => on<string>(Events.ApiError, (message) => toast.add({ type: "error", title: message })), []);

  return (
    <ErrorBoundary
      onError={(error, info) => {
        console.error("[platform] render error", error, info);
      }}
    >
      <ThemeProvider
        attribute="class"
        storageKey={themeConfig.storageKey}
        defaultTheme="system"
        disableTransitionOnChange
      >
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <RouterProvider router={router} />
            <Toaster />
          </TooltipProvider>
        </QueryClientProvider>
      </ThemeProvider>
    </ErrorBoundary>
  );
}
