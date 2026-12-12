import {
  Button,
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Separator,
} from "@repo/design-system";
import { useIsMobile } from "@repo/design-system/use-mobile";
import { AtomIcon, BoxIcon, ChevronRightIcon, RotateCwIcon } from "lucide-react";

import { composerPillClassName } from "../../composer-control-styles";

export interface ChatComposerControlsProps {
  models: ReadonlyArray<{ id: string; model: string }>;
  onRetryModels?: () => void;
  selectedModelId: string | null;
  onSelectModel?: (id: string) => void;
  reasoningEffort?: ReasoningEffort;
  onReasoningEffortChange?: (effort: ReasoningEffort) => void;
  disabled?: boolean;
}

export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

const REASONING_OPTIONS: Array<{ id: ReasoningEffort; label: string }> = [
  { id: "none", label: "关闭" },
  { id: "minimal", label: "最低" },
  { id: "low", label: "低" },
  { id: "medium", label: "中" },
  { id: "high", label: "高" },
  { id: "xhigh", label: "极高" },
  { id: "max", label: "最高" },
];

export function ChatComposerControls({
  models,
  onRetryModels,
  selectedModelId,
  onSelectModel,
  reasoningEffort,
  onReasoningEffortChange,
  disabled,
}: ChatComposerControlsProps) {
  const isMobile = useIsMobile();
  if (onRetryModels) {
    return (
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className={`min-w-0 text-xs ${composerPillClassName}`}
        onClick={onRetryModels}
      >
        <RotateCwIcon className="size-3.5" aria-hidden />
        <span className="truncate">重新加载模型</span>
      </Button>
    );
  }
  const selectedModel = models.find((model) => model.id === selectedModelId);
  const selectedModelLabel = selectedModel?.model ?? "选择模型";
  const reasoningLabel = REASONING_OPTIONS.find((option) => option.id === reasoningEffort)?.label;
  const triggerContent = (
    <>
      <span className="min-w-0 truncate text-foreground">{selectedModelLabel}</span>
      {reasoningLabel ? <span className="shrink-0 text-muted-foreground">{reasoningLabel}</span> : null}
    </>
  );

  if (!onSelectModel && !onReasoningEffortChange) {
    return (
      <span className="flex h-8 min-w-0 max-w-80 items-center gap-2 rounded-full px-2.5 text-xs">{triggerContent}</span>
    );
  }

  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label="模型与推理强度"
            aria-description={[selectedModelLabel, reasoningLabel].filter(Boolean).join(" · ")}
            className={`min-w-0 max-w-80 shrink gap-2 px-2.5 text-xs ${composerPillClassName}`}
            disabled={disabled}
          />
        }
      >
        {triggerContent}
        <ChevronRightIcon className="size-3.5 text-muted-foreground" aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent
        side="top"
        sideOffset={8}
        align="end"
        className="w-72 max-w-(--available-width) gap-0 rounded-2xl p-1 shadow-lg"
      >
        <Command label="搜索模型" className="h-auto p-0">
          <CommandInput placeholder="搜索模型…" />
          <CommandList className="max-h-[min(15rem,40dvh)]">
            <CommandEmpty>没有匹配的模型</CommandEmpty>
            <CommandGroup className="px-0 pt-1 pb-0">
              {models.map((model) => (
                <CommandItem
                  key={model.id}
                  value={`${model.model} ${model.id}`}
                  aria-label={model.model}
                  data-checked={model.id === selectedModelId}
                  className="min-h-9 rounded-lg px-2.5 pointer-coarse:min-h-11"
                  disabled={disabled || !onSelectModel}
                  onSelect={() => onSelectModel?.(model.id)}
                >
                  <BoxIcon className="size-4 text-muted-foreground" aria-hidden="true" />
                  <span title={model.model} className="min-w-0 flex-1 truncate">
                    {model.model}
                  </span>
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
        {reasoningEffort ? (
          <>
            <Separator className="my-1" />
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger
                openOnHover={!isMobile}
                disabled={disabled || !onReasoningEffortChange}
                render={
                  <Button
                    variant="ghost"
                    className="h-9 w-full justify-start gap-2 rounded-lg px-2.5 font-normal pointer-coarse:min-h-11"
                  />
                }
              >
                <AtomIcon aria-hidden="true" />
                推理强度
                <span className="ml-auto text-muted-foreground">{reasoningLabel}</span>
                <ChevronRightIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
              </DropdownMenuTrigger>
              <DropdownMenuContent
                side="right"
                collisionAvoidance={{ side: "flip", fallbackAxisSide: "start" }}
                align="end"
                sideOffset={6}
                className="w-32 rounded-2xl shadow-lg"
              >
                <DropdownMenuRadioGroup
                  aria-label="推理强度"
                  value={reasoningEffort}
                  onValueChange={(value: ReasoningEffort) => onReasoningEffortChange?.(value)}
                >
                  {REASONING_OPTIONS.map((option) => (
                    <DropdownMenuRadioItem
                      key={option.id}
                      value={option.id}
                      closeOnClick
                      className="min-h-9 rounded-lg pl-2.5 pointer-coarse:min-h-11"
                    >
                      {option.label}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}
