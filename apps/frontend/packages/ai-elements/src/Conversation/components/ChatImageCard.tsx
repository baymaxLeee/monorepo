import { ImageIcon, Loader2Icon } from "lucide-react";

import { parseToolOutcome, toolOutcomePayload } from "../lib/tool-outcome";
import { ChatMediaCard, ChatMediaError } from "./ChatMediaCard";

export type GeneratedImageRef = {
  fileId: string;
  filename: string;
  mediaType: string;
  workspacePath?: string;
};

export type GenerateImageOutput = {
  ok: boolean;
  status: string;
  images: GeneratedImageRef[];
  error?: string;
  count?: number;
  failed?: number;
};

export function parseGenerateImageOutput(output: unknown): GenerateImageOutput | null {
  if (!output || typeof output !== "object") {
    return null;
  }
  const outcome = parseToolOutcome(output);
  if (!outcome) {
    return null;
  }
  const payload = toolOutcomePayload(outcome);
  const raw = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
  const images = Array.isArray(raw.images)
    ? raw.images.flatMap((item) => {
        if (!item || typeof item !== "object") {
          return [];
        }
        const row = item as Record<string, unknown>;
        if (typeof row.file_id !== "string") {
          return [];
        }
        return [
          {
            fileId: row.file_id,
            filename: typeof row.filename === "string" ? row.filename : "image",
            mediaType: typeof row.media_type === "string" ? row.media_type : "image/png",
            workspacePath: typeof row.workspace_path === "string" ? row.workspace_path : undefined,
          },
        ];
      })
    : [];
  return {
    ok: outcome.ok,
    status:
      outcome.status === "partial"
        ? "partial"
        : typeof raw.status === "string"
          ? raw.status
          : outcome.status === "completed" || images.length > 0
            ? "completed"
            : "generating",
    images,
    error: outcome.ok === false ? outcome.error.message : undefined,
    count: typeof raw.count === "number" ? raw.count : undefined,
    failed: typeof raw.failed === "number" ? raw.failed : undefined,
  };
}

export function ChatImageCard({
  output,
  state,
  errorText,
  onOpenFile,
  onOpenWorkspaceFile,
}: {
  output: unknown;
  state: string;
  errorText?: string;
  onOpenFile?: (fileId: string) => void;
  onOpenWorkspaceFile?: (path: string) => void;
}) {
  const parsed = parseGenerateImageOutput(output);
  const failed = state === "output-error" || parsed?.ok === false;

  const images = parsed?.images ?? [];
  if ((parsed?.status === "completed" || parsed?.status === "partial") && images.length > 0) {
    const skipped = parsed.failed ?? 0;
    const firstImage = images[0]!;
    const open =
      firstImage.workspacePath && onOpenWorkspaceFile
        ? () => onOpenWorkspaceFile(firstImage.workspacePath!)
        : onOpenFile
          ? () => onOpenFile(firstImage.fileId)
          : undefined;
    if (!open) {
      return null;
    }
    return (
      <ChatMediaCard
        icon={ImageIcon}
        title={images.length > 1 ? "图片组" : "图片"}
        description={`共 ${images.length} 张`}
        note={skipped > 0 ? `${skipped} 张生成失败${parsed.error ? `：${parsed.error}` : ""}` : undefined}
        onOpen={open}
      />
    );
  }

  if (failed) {
    return <ChatMediaError>{errorText?.trim() || parsed?.error?.trim() || "图片生成失败。"}</ChatMediaError>;
  }

  const generatingCount = parsed?.count ?? 0;
  return (
    <div className="flex items-center gap-2 rounded-lg border bg-muted/20 px-3 py-3 text-sm text-muted-foreground">
      <Loader2Icon className="size-4 shrink-0 animate-spin" />
      <span className="truncate">{generatingCount > 1 ? `正在生成 ${generatingCount} 张图片…` : "正在生成图片…"}</span>
    </div>
  );
}
