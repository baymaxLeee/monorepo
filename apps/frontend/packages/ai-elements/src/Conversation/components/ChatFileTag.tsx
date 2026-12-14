import { useCallback, useMemo } from "react";

import { FileTag } from "../../FileTag";
import type { ChatUIMessage } from "../lib/chat-message";
import { createUnreferencedFilesProjection, type MessageFile, type MessageFiles } from "../lib/message-files";
import { workspaceFileDisplayPath } from "../lib/workspace-file-path";

export type MessageFileHost = {
  resolveWorkspaceImage?: (path: string) => Promise<string | undefined>;
  onOpenFile?: (fileId: string) => void;
  onOpenWorkspaceFile?: (path: string) => void;
  workspaceRoot?: string;
};

export type FileActions = Omit<MessageFileHost, "resolveWorkspaceImage"> & {
  onOpenImage?: (partIndex: number) => void;
};

export function UnreferencedFiles({
  parts,
  files,
  actions,
}: {
  parts: ChatUIMessage["parts"];
  files: MessageFiles;
  actions: FileActions;
}) {
  const project = useMemo(createUnreferencedFilesProjection, []);
  const remaining = project(parts, files, actions.workspaceRoot);
  if (!remaining.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
      {remaining.map((file) => (
        <PublishedFileTag key={file.file_id} file={file} actions={actions} />
      ))}
    </div>
  );
}

export function PublishedFileTag({
  file,
  label,
  actions,
}: {
  file: MessageFile;
  label?: string;
  actions: FileActions;
}) {
  const { onOpenImage, onOpenWorkspaceFile, onOpenFile, workspaceRoot } = actions;
  const path = file.workspace_path;
  const open = useCallback(() => {
    if (file.media_type.startsWith("image/") && onOpenImage) onOpenImage(file.partIndex);
    else if (onOpenWorkspaceFile) onOpenWorkspaceFile(path);
    else onOpenFile?.(file.file_id);
  }, [file.file_id, file.media_type, file.partIndex, onOpenFile, onOpenImage, onOpenWorkspaceFile, path]);
  const canOpen = Boolean((file.media_type.startsWith("image/") && onOpenImage) || onOpenWorkspaceFile || onOpenFile);
  return (
    <ChatFileTag
      filename={file.filename}
      title={label || file.title}
      displayPath={workspaceFileDisplayPath(workspaceRoot, path)}
      onOpen={canOpen ? open : undefined}
    />
  );
}

export function ChatFileTag({
  filename,
  title,
  displayPath = filename,
  onOpen,
}: {
  filename: string;
  title: string;
  displayPath?: string;
  onOpen?: () => void;
}) {
  return <FileTag filename={filename} title={title} displayPath={displayPath} onOpen={onOpen} variant="inline" />;
}
