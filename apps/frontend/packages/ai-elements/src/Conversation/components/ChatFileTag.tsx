import { FileIcon, Tooltip, TooltipContent, TooltipTrigger } from "@repo/design-system";
import { cn } from "@repo/shared";

export function ChatFileTag({
  filename,
  title,
  path = filename,
  onOpen,
}: {
  filename: string;
  title: string;
  path?: string;
  onOpen?: () => void;
}) {
  const label = title || filename;
  const content = (
    <>
      <FileIcon filename={filename} className="size-[1em] text-link" />
      <span
        className={cn(
          "-mb-0.5 truncate pb-0.5 decoration-1 underline-offset-2 [text-underline-position:under]",
          onOpen && "group-hover/file-tag:underline group-focus-visible/file-tag:underline",
        )}
      >
        {label}
      </span>
    </>
  );
  const className = cn(
    "inline-flex min-w-0 max-w-full items-center gap-1 rounded-sm align-middle font-medium leading-[inherit] text-link outline-none",
    onOpen ? "group/file-tag cursor-pointer focus-visible:ring-2 focus-visible:ring-ring/50" : "cursor-default",
  );
  return (
    <span className="inline-flex max-w-full align-middle">
      {onOpen ? (
        <Tooltip>
          <TooltipTrigger
            render={<button type="button" className={className} aria-label={`打开文件 ${label}`} onClick={onOpen} />}
          >
            {content}
          </TooltipTrigger>
          <TooltipContent className="w-max max-w-[var(--available-width)] whitespace-normal [overflow-wrap:anywhere]">
            {path}
          </TooltipContent>
        </Tooltip>
      ) : (
        <span className={className} title={path}>
          {content}
        </span>
      )}
    </span>
  );
}
