import { useCallback, useMemo } from "react";

import { FileLink } from "../../FileTag";
import type { ChatUIMessage } from "../lib/chat-message";
import { summaryFiles, type MessageFile, type MessageFiles } from "../lib/message-files";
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

export function SummaryFileLinks({
  parts,
  files,
  actions,
}: {
  parts: ChatUIMessage["parts"];
  files: MessageFiles;
  actions: FileActions;
}) {
  const remaining = useMemo(
    () => summaryFiles(parts, files, actions.workspaceRoot),
    [parts, files, actions.workspaceRoot],
  );
  if (!remaining.length) return null;
  return (
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
      {remaining.map((file) => (
        <PublishedFileLink key={file.file_id} file={file} actions={{ ...actions, files }} />
      ))}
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
      title={label || file.title}
      displayPath={workspaceFileDisplayPath(workspaceRoot, path)}
      onOpen={canOpen ? open : undefined}
    />
  );
}
