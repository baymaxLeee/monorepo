import type { LocalStream, LocalUserMessagePart } from "@repo/runtime-local/bridge";

import { imageLabel } from "../cli/file-processor.ts";
export function safeText(text: string) {
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, "");
}

type Part = LocalStream["sessionSnapshot"]["messages"][number]["parts"][number] | LocalUserMessagePart;

export function messageText(parts: readonly Part[], interactive = true) {
  let images = 0;
  return parts
    .map((part) => {
      if (part.type === "text") return part.text;
      if (interactive && part.type === "file" && part.mediaType.startsWith("image/")) return imageLabel(++images);
      if (part.type === "file") return "[Attachment " + (part.filename ?? part.mediaType) + "]";
      return "";
    })
    .join("");
}
