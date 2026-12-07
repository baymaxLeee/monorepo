import type { PromptInputValue } from "@repo/ai-elements/prompt-input";
import type { LocalUserMessagePart } from "@repo/runtime/desktop";
import type { UIMessage } from "ai";

type LocalPromptMessagePart = Extract<UIMessage["parts"][number], { type: "text" | "file" }>;

function readDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error(`无法读取附件：${file.name}`));
    reader.onload = () => {
      if (typeof reader.result !== "string" || !reader.result.startsWith("data:")) {
        reject(new Error(`无法读取附件：${file.name}`));
        return;
      }
      resolve(reader.result);
    };
    reader.readAsDataURL(file);
  });
}

export async function localPromptMessageParts(
  value: PromptInputValue,
  referenceFile: (file: File) => Promise<string>,
): Promise<LocalPromptMessagePart[]> {
  const grouped = await Promise.all(
    value.segments.map(async (segment): Promise<LocalPromptMessagePart[]> => {
      if (segment.type === "text") return segment.text ? [{ type: "text", text: segment.text }] : [];
      const file = value.files[segment.token.id];
      if (!file) throw new Error(`附件不存在：${segment.token.label}`);
      const workspacePath = await referenceFile(file);
      const pathPart = { type: "text" as const, text: JSON.stringify({ workspace_path: workspacePath }) };
      if (!file.type.startsWith("image/")) return [pathPart];
      return [
        pathPart,
        {
          type: "file",
          mediaType: file.type || "application/octet-stream",
          filename: file.name,
          providerMetadata: { desktop: { ref: workspacePath } },
          url: await readDataUrl(file),
        },
      ];
    }),
  );
  const messageParts = grouped.flat();
  if (!value.segments.some((segment) => segment.type === "text" && segment.text.trim())) {
    messageParts.push({ type: "text", text: "请阅读并处理我附加的文件。" });
  }
  return messageParts;
}

export function localUIMessageParts(parts: UIMessage["parts"]): LocalUserMessagePart[] {
  return parts.flatMap((part): LocalUserMessagePart[] => {
    if (part.type === "text") return part.text ? [{ type: "text", text: part.text }] : [];
    if (part.type === "file") {
      const ref = part.providerMetadata?.desktop?.ref;
      return typeof ref === "string" ? [{ type: "file", mediaType: part.mediaType, filename: part.filename, ref }] : [];
    }
    return [];
  });
}
