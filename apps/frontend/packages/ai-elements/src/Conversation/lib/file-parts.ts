import type { FileUIPart, ReasoningFileUIPart } from "ai";

import { workspaceFileRef } from "./workspace-file-path";

export function buildUserFilePart(input: {
  product: "chat" | "canvas";
  conversationId: string;
  fileId: string;
  filename: string;
  mimeType: string;
}): FileUIPart {
  return {
    type: "file",
    mediaType: input.mimeType,
    filename: input.filename,
    url: `/api/${input.product}-server/conversations/${encodeURIComponent(input.conversationId)}/files/${encodeURIComponent(input.fileId)}/content`,
  };
}

function documentIdFromFilePart(part: FileUIPart | ReasoningFileUIPart): string | null {
  try {
    return new URL(part.url, window.location.origin).searchParams.get("document_id");
  } catch {
    return null;
  }
}

export function conversationFileIdFromFilePart(part: FileUIPart | ReasoningFileUIPart): string | null {
  return (
    /^\/api\/(?:chat|canvas)-server\/(?:conversations|sessions)\/[^/]+\/files\/([a-zA-Z0-9_-]{1,32})\/content$/.exec(
      part.url,
    )?.[1] ?? null
  );
}

// Resolve the same source for both the visible control and the image gallery.
// Only user attachments carry local file refs. Tool publications use data-file.
export function filePartSource(part: FileUIPart | ReasoningFileUIPart, variant: "user" | "assistant") {
  const workspacePath = variant === "user" && part.type === "file" ? workspaceFileRef(part) : undefined;
  const fileId = conversationFileIdFromFilePart(part) ?? undefined;
  const documentId = documentIdFromFilePart(part) ?? undefined;
  const inlineUrl = part.url.startsWith(`data:${part.mediaType};base64,`) ? part.url : undefined;
  if (!workspacePath && !fileId && !documentId && !inlineUrl) return;
  return { workspacePath, fileId, documentId, inlineUrl, filename: part.type === "file" ? part.filename : undefined };
}
