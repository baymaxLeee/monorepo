// Composer controls sit inside an already-bordered surface. Keep keyboard focus
// visible without stacking shadcn's default 3px ring on that surrounding border.
export const composerControlClassName =
  "focus-visible:border-transparent focus-visible:ring-1 focus-visible:ring-ring/40";

export const composerPillClassName = `h-7 rounded-full bg-transparent hover:bg-sidebar-accent/50 active:bg-sidebar-accent/50 aria-expanded:bg-sidebar-accent/50 dark:bg-transparent dark:hover:bg-sidebar-accent/50 ${composerControlClassName}`;

export const composerSurfaceClassName =
  "has-disabled:bg-background! has-disabled:opacity-100! dark:has-disabled:bg-input/30! has-[[data-slot=input-group-control]:focus-visible]:ring-1 has-[[data-slot=input-group-control]:focus-visible]:ring-ring/40";
