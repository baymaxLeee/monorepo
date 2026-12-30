import { cn } from "cn";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import type { AriaAttributes } from "react";

export function DisclosureChevron({
  expanded,
  className,
}: {
  expanded: AriaAttributes["aria-expanded"];
  className?: string;
}) {
  const Icon = expanded === true || expanded === "true" ? ChevronDownIcon : ChevronRightIcon;
  return <Icon aria-hidden="true" strokeWidth={1.7} className={cn("size-3.5 shrink-0", className)} />;
}
