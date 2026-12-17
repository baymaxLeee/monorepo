import { type FileUIPart, type ReasoningFileUIPart, type UIMessage } from "ai";

import { RequestError } from "../../errors.js";
import { sessionProduct } from "../../product.js";

export async function authorizedUserFilePart(
  sessionId: string,
  part: FileUIPart,
  resolve: (sessionId: string, fileId: string) => Promise<{ filename: string; mime_type: string }>,
): Promise<FileUIPart> {
  const fileId = sessionFileIdFromUrl(part.url, sessionId);
  if (!fileId || part.providerReference != null) throw new RequestError("invalid session attachment reference");
  const file = await resolve(sessionId, fileId);
  return { type: "file", url: part.url, filename: file.filename, mediaType: file.mime_type };
}

type ChatPart = UIMessage<unknown, any, any>["parts"][number];

export function documentIdFromFilePart(part: FileUIPart | ReasoningFileUIPart): string | null {
  try {
    const url = new URL(part.url, "http://internal");
    return url.searchParams.get("document_id");
  } catch {
    return null;
  }
}

export function sessionFileIdFromUrl(url: string, sessionId: string): string | null {
  const match = /^\/api\/(chat|canvas)-server\/sessions\/([^/]+)\/files\/([a-zA-Z0-9_-]{1,32})\/content$/.exec(url);
  return match?.[1] === sessionProduct(sessionId) && match[2] === sessionId ? match[3]! : null;
}

export function sessionFileUrl(sessionId: string, fileId: string) {
  return `/api/${sessionProduct(sessionId)}-server/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(fileId)}/content`;
}

/** Skill the user explicitly invoked via `/`, carried as a persisted message
 *  part (not a side-band request field) so it survives reload/continuation and
 *  records which skill drove the turn. Returns the last one if several exist. */
export function activatedSkillNameFromParts(parts: ChatPart[]): string | null {
  let name: string | null = null;
  for (const part of parts) {
    if (part.type !== "data-skill-activation") {
      continue;
    }
    const value = (part.data as { name?: unknown } | undefined)?.name;
    if (typeof value === "string" && value.trim()) {
      name = value;
    }
  }
  return name;
}

export function isImageMediaType(mediaType: string): boolean {
  return mediaType.startsWith("image/");
}
