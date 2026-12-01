import { parseToolOutcome, toolOutcomePayload } from "./tool-outcome";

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
  if (!output || typeof output !== "object") return null;
  const outcome = parseToolOutcome(output);
  if (!outcome) return null;
  const payload = toolOutcomePayload(outcome);
  const raw = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
  const images = Array.isArray(raw.images)
    ? raw.images.flatMap((item) => {
        if (!item || typeof item !== "object") return [];
        const row = item as Record<string, unknown>;
        if (typeof row.file_id !== "string") return [];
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

export type GenerateVideoOutput = {
  ok: boolean;
  status: string;
  prompt?: string;
  fileId?: string;
  workspacePath?: string;
  error?: string;
};

export function parseGenerateVideoOutput(output: unknown): GenerateVideoOutput | null {
  if (!output || typeof output !== "object") return null;
  const outcome = parseToolOutcome(output);
  if (!outcome) return null;
  const payload = toolOutcomePayload(outcome);
  const raw = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
  const file = raw.file && typeof raw.file === "object" ? (raw.file as Record<string, unknown>) : {};
  return {
    ok: outcome.ok,
    status: outcome.status === "partial" ? "partial" : typeof raw.status === "string" ? raw.status : outcome.status,
    prompt: typeof raw.prompt === "string" ? raw.prompt : undefined,
    fileId: typeof file.file_id === "string" ? file.file_id : undefined,
    workspacePath: typeof file.workspace_path === "string" ? file.workspace_path : undefined,
    error: outcome.ok === false ? outcome.error.message : undefined,
  };
}
