import { Button, Tooltip, TooltipContent, TooltipTrigger } from "@repo/design-system";
import { ContrastIcon } from "lucide-react";
import { useTheme } from "next-themes";

export function ThemeToggle() {
  const { resolvedTheme, setTheme } = useTheme();
  const dark = resolvedTheme === "dark";

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-9 rounded-lg pointer-coarse:size-11"
            aria-label="深色模式"
            aria-pressed={dark}
            onClick={() => setTheme(dark ? "light" : "dark")}
          />
        }
      >
        <ContrastIcon aria-hidden="true" className="size-4.5" />
      </TooltipTrigger>
      <TooltipContent side="right">{dark ? "切换到浅色模式" : "切换到深色模式"}</TooltipContent>
    </Tooltip>
  );
}
