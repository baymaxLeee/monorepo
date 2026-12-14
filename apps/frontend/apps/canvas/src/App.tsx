import { Main, Toaster, TooltipProvider } from "@repo/design-system";
import { Outlet } from "react-router-dom";

import { ConfirmDialogHost } from "./components/common";

export function App() {
  return (
    <TooltipProvider>
      <div className="canvas-web flex h-full min-h-0 bg-sidebar">
        <Main className="h-full flex flex-col">
          <Outlet />
          <ConfirmDialogHost />
        </Main>
      </div>
      <Toaster />
    </TooltipProvider>
  );
}
