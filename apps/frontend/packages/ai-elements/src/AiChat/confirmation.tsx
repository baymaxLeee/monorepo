import { Button } from "@repo/design-system/shadcn/button";
import { Item, ItemContent, ItemTitle, ItemActions } from "@repo/design-system/shadcn/item";
import { cn } from "@repo/shared";
import type { ComponentProps } from "react";

export function Confirmation({ className, ...props }: ComponentProps<typeof Item>) {
  return <Item variant="outline" size="sm" className={cn("flex flex-col gap-2", className)} {...props} />;
}

export type ConfirmationTitleProps = ComponentProps<typeof ItemTitle>;

export function ConfirmationTitle(props: ConfirmationTitleProps) {
  return (
    <ItemContent>
      <ItemTitle {...props} />
    </ItemContent>
  );
}

export type ConfirmationActionsProps = ComponentProps<"div">;

export function ConfirmationActions({ className, ...props }: ConfirmationActionsProps) {
  return <ItemActions className={cn("justify-end", className)} {...props} />;
}

export type ConfirmationActionProps = ComponentProps<typeof Button>;

export function ConfirmationAction(props: ConfirmationActionProps) {
  return <Button className="h-8 px-3 text-sm" type="button" {...props} />;
}
