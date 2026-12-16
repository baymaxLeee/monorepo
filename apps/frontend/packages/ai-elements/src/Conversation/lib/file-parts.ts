import type { FileUIPart, ReasoningFileUIPart } from "ai";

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

export function documentIdFromFilePart(part: FileUIPart | ReasoningFileUIPart): string | null {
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

export function inlineImageUrl(part: FileUIPart | ReasoningFileUIPart): string | undefined {
  return part.mediaType.startsWith("image/") ? inlineFileUrl(part) : undefined;
}

export function inlineFileUrl(part: FileUIPart | ReasoningFileUIPart): string | undefined {
  return part.url.startsWith(`data:${part.mediaType};base64,`) ? part.url : undefined;
}
