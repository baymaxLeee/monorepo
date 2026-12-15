import { Skeleton } from "@repo/design-system";
import { BoxesIcon } from "lucide-react";

export function RouteLoading() {
  return (
    <div role="status" aria-label="正在加载 Comer" className="flex h-svh bg-background">
      <div className="flex w-12 flex-col items-center gap-3 border-r border-sidebar-border bg-sidebar py-2 md:w-13">
        <span className="flex size-9 items-center justify-center text-sidebar-foreground">
          <BoxesIcon className="size-4.5" aria-hidden="true" />
        </span>
        <Skeleton className="size-6 rounded-lg" />
      </div>
      <div className="flex min-w-0 flex-1 flex-col items-center justify-center gap-6 px-6">
        <span className="text-xl font-medium tracking-tight text-muted-foreground">Comer</span>
        <Skeleton className="h-2 w-36 rounded-full" />
      </div>
    </div>
  );
}
