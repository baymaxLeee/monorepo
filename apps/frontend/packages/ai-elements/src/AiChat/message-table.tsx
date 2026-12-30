import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
  DialogTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@repo/design-system";
import { ExpandIcon, XIcon } from "lucide-react";
import { createContext, useContext, type ComponentProps } from "react";
import {
  defaultComponents,
  StreamdownContext,
  TableCopyDropdown,
  TableDownloadDropdown,
  type StreamdownProps,
} from "streamdown";

import { markdownTranslations } from "./markdown-policy";

export const TableOptions = createContext<Pick<StreamdownProps, "controls" | "translations">>({});

export function MessageTable(props: ComponentProps<typeof defaultComponents.table>) {
  const stream = useContext(StreamdownContext);
  const { controls, translations } = useContext(TableOptions);
  const options = typeof controls === "object" ? controls.table : controls;
  const copy = options !== false && (typeof options !== "object" || options.copy !== false);
  const download = options !== false && (typeof options !== "object" || options.download !== false);
  const fullscreen = options !== false && (typeof options !== "object" || options.fullscreen !== false);
  const expand = translations?.viewFullscreen ?? markdownTranslations.viewFullscreen;
  const exit = translations?.exitFullscreen ?? markdownTranslations.exitFullscreen;
  const actions = (
    <>
      {copy && (
        <TableCopyDropdown className="rounded-md focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:size-11" />
      )}
      {download && (
        <TableDownloadDropdown className="rounded-md focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:size-11" />
      )}
    </>
  );
  // Streamdown owns table rendering and export. Its export controls locate the
  // table within the nearest wrapper, including the portalled dialog.
  const table = (
    <StreamdownContext.Provider
      value={{ ...stream, controls: { ...(typeof stream.controls === "object" ? stream.controls : {}), table: false } }}
    >
      <defaultComponents.table {...props} />
    </StreamdownContext.Provider>
  );
  return (
    <Dialog>
      <div
        data-streamdown="table-wrapper"
        className="group/table relative my-4 min-w-0 [&>[data-streamdown=table-wrapper]]:my-0"
      >
        {(copy || download || fullscreen) && (
          <div className="mb-2 flex items-center justify-end gap-1 rounded-lg bg-background text-muted-foreground transition-opacity pointer-fine:absolute pointer-fine:right-0 pointer-fine:bottom-full pointer-fine:mb-0 pointer-fine:opacity-0 pointer-fine:group-hover/table:opacity-100 pointer-fine:group-focus-within/table:opacity-100">
            {actions}
            {fullscreen && (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <DialogTrigger
                      render={
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost"
                          aria-label={expand}
                          className="text-muted-foreground pointer-coarse:size-11"
                        />
                      }
                    >
                      <ExpandIcon className="size-3.5" />
                    </DialogTrigger>
                  }
                />
                <TooltipContent>{expand}</TooltipContent>
              </Tooltip>
            )}
          </div>
        )}
        {table}
      </div>
      {fullscreen && (
        <DialogContent
          data-streamdown="table-wrapper"
          showCloseButton={false}
          className="flex h-dvh max-w-none flex-col gap-3 rounded-none sm:max-w-none"
        >
          <div className="flex items-center gap-1">
            <DialogTitle className="mr-auto text-sm">表格预览</DialogTitle>
            {actions}
            <DialogClose
              render={
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label={exit}
                  title={exit}
                  className="pointer-coarse:size-11"
                />
              }
            >
              <XIcon />
            </DialogClose>
          </div>
          <div className="min-h-0 overflow-auto overscroll-contain [&>[data-streamdown=table-wrapper]]:m-0 [&>[data-streamdown=table-wrapper]]:border-0 [&>[data-streamdown=table-wrapper]]:bg-transparent [&>[data-streamdown=table-wrapper]]:p-0">
            {table}
          </div>
        </DialogContent>
      )}
    </Dialog>
  );
}
