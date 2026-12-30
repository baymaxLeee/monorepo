import { Bubble, BubbleContent } from "@repo/design-system/shadcn/bubble";
import { Button } from "@repo/design-system/shadcn/button";
import {
  Message as MessageRoot,
  MessageContent as MessageBody,
  MessageFooter,
} from "@repo/design-system/shadcn/message";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@repo/design-system/shadcn/tooltip";
import { cn } from "@repo/shared";
import type { UIMessage } from "ai";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import type { ComponentProps, HTMLAttributes } from "react";
import { createContext, useContext } from "react";

export type MessageProps = HTMLAttributes<HTMLDivElement> & {
  from: UIMessage["role"];
};

const MessageRoleContext = createContext<UIMessage["role"]>("assistant");

export function Message({ className, from, ...props }: MessageProps) {
  return (
    <MessageRoleContext value={from}>
      <MessageRoot align={from === "user" ? "end" : "start"} className={cn("flex-col", className)} {...props} />
    </MessageRoleContext>
  );
}

export type MessageContentProps = HTMLAttributes<HTMLDivElement>;

export function MessageContent({ children, className, ...props }: MessageContentProps) {
  const role = useContext(MessageRoleContext);
  return role === "user" ? (
    <MessageBody>
      <Bubble align="end" variant="muted" className="max-w-full">
        <BubbleContent
          className={cn(
            "type-copy rounded-3xl border-0 bg-link/[0.08]! px-4 py-2.5 leading-6 text-foreground dark:bg-link/15!",
            className,
          )}
          {...props}
        >
          {children}
        </BubbleContent>
      </Bubble>
    </MessageBody>
  ) : (
    <MessageBody className={cn("min-w-0 gap-0 type-copy", className)} {...props}>
      {children}
    </MessageBody>
  );
}

export type MessageActionsProps = ComponentProps<typeof MessageFooter>;

export function MessageActions({ className, ...props }: MessageActionsProps) {
  return <MessageFooter className={cn("gap-1 px-0", className)} {...props} />;
}

export type MessageActionProps = ComponentProps<typeof Button> & {
  tooltip?: string;
  label?: string;
};

export function MessageAction({
  tooltip,
  label,
  children,
  size = "icon-sm",
  variant = "ghost",
  ...props
}: MessageActionProps) {
  const button = (
    <Button size={size} type="button" variant={variant} {...props}>
      {children}
      <span className="sr-only">{label ?? tooltip}</span>
    </Button>
  );
  if (!tooltip) {
    return button;
  }
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger render={button} />
        <TooltipContent>{tooltip}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

type MessageBranchProps = {
  currentBranch: number;
  totalBranches: number;
  disabled: boolean;
  onBranchChange: (branchIndex: number) => void;
};

export function MessageBranch({ currentBranch, totalBranches, disabled, onBranchChange }: MessageBranchProps) {
  if (totalBranches <= 1) return null;
  return (
    <div role="group" aria-label="消息候选" className="flex w-fit shrink-0 items-center gap-1">
      <Button
        aria-label="上一个分支"
        disabled={disabled}
        onClick={() => onBranchChange((currentBranch + totalBranches - 1) % totalBranches)}
        size="icon-sm"
        type="button"
        variant="ghost"
      >
        <ChevronLeftIcon size={14} />
      </Button>
      <span className="px-1 text-xs text-muted-foreground">
        {currentBranch + 1} / {totalBranches}
      </span>
      <Button
        aria-label="下一个分支"
        disabled={disabled}
        onClick={() => onBranchChange((currentBranch + 1) % totalBranches)}
        size="icon-sm"
        type="button"
        variant="ghost"
      >
        <ChevronRightIcon size={14} />
      </Button>
    </div>
  );
}

export type MessageToolbarProps = ComponentProps<"div">;

export function MessageToolbar({ className, children, ...props }: MessageToolbarProps) {
  return (
    <div
      data-slot="message-toolbar"
      className={cn("mt-3 flex w-full items-center justify-between gap-4", className)}
      {...props}
    >
      {children}
    </div>
  );
}
