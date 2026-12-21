import { TraceCollapsible, TraceCollapsibleContent, TraceCollapsibleTrigger } from "@repo/design-system/shadcn/trace";
import { useCallback, useMemo, type ReactElement } from "react";

import { FileLink } from "../../FileTag";
import type { ChatUIMessage } from "../lib/chat-message";
import { unreferencedFiles, type MessageFile, type MessageFiles } from "../lib/message-files";
import { reportImages, type ReportImages } from "../lib/report-images";
import { workspaceFileDisplayPath } from "../lib/workspace-file-path";

export type MessageFileHost = {
  resolveWorkspaceImage?: (path: string) => Promise<string | undefined>;
  onOpenFile?: (fileId: string, report?: ReportImages) => void;
  onOpenWorkspaceFile?: (path: string, report?: ReportImages) => void;
  workspaceRoot?: string;
};

export type FileActions = Omit<MessageFileHost, "resolveWorkspaceImage"> & {
  files?: MessageFiles;
  onOpenImage?: (partIndex: number) => void;
};

export function RemainingFiles({
  parts,
  actions,
}: {
  parts: ChatUIMessage["parts"];
  actions: FileActions & { files: MessageFiles };
}) {
  const { files, workspaceRoot } = actions;
  const remaining = useMemo(() => unreferencedFiles(parts, files, workspaceRoot), [parts, files, workspaceRoot]);
  if (!remaining.length) return null;
  const hasAnswer = parts.some((part) => part.type === "text" && part.text.trim());
  const links: ReactElement[] = [];
  const images: ReactElement[] = [];
  for (const file of remaining) {
    const group = hasAnswer && file.media_type.startsWith("image/") ? images : links;
    group.push(<PublishedFileLink key={file.file_id} file={file} actions={actions} />);
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      {links}
      {images.length > 0 && (
        <TraceCollapsible>
          <TraceCollapsibleTrigger className="type-label min-h-6 pointer-coarse:min-h-11">
            其他图片（{images.length}）
          </TraceCollapsibleTrigger>
          <TraceCollapsibleContent className="flex flex-wrap gap-2">{images}</TraceCollapsibleContent>
        </TraceCollapsible>
      )}
    </div>
  );
}

export function PublishedFileLink({
  file,
  label,
  actions,
}: {
  file: MessageFile;
  label?: string;
  actions: FileActions;
}) {
  const { files, onOpenImage, onOpenWorkspaceFile, onOpenFile, workspaceRoot } = actions;
  const path = file.workspace_path;
  const open = useCallback(() => {
    if (file.media_type.startsWith("image/") && onOpenImage) onOpenImage(file.partIndex);
    else {
      const report = reportImages(path, files, file.media_type);
      if (onOpenWorkspaceFile) {
        if (report) onOpenWorkspaceFile(path, report);
        else onOpenWorkspaceFile(path);
      } else if (report) onOpenFile?.(file.file_id, report);
      else onOpenFile?.(file.file_id);
    }
  }, [file, files, onOpenFile, onOpenImage, onOpenWorkspaceFile, path]);
  const canOpen = Boolean((file.media_type.startsWith("image/") && onOpenImage) || onOpenWorkspaceFile || onOpenFile);
  return (
    <FileLink
      filename={file.filename}
      title={label || file.title}
      displayPath={workspaceFileDisplayPath(workspaceRoot, path)}
      onOpen={canOpen ? open : undefined}
    />
  );
}
