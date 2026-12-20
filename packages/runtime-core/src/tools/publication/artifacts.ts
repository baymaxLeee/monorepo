import { tool, type ToolExecutionOptions } from "ai";
import { z } from "zod";

import { chatDataPartSchemas, type publishedWorkspaceFileSchema } from "../../protocol/generated/chat-ui.js";
import { defineAgentTool } from "../core/manifest.js";
import {
  normalizeToolIssue,
  shouldRethrowToolError,
  toolCompleted,
  toolOutcomeData,
  toolPartial,
  type ToolEmission,
} from "../core/outcome.js";

export type PublishedWorkspaceFile = z.infer<typeof publishedWorkspaceFileSchema>;

export type ArtifactPublicationOptions<CONTEXT extends Record<string, unknown>> = ToolExecutionOptions<CONTEXT> & {
  artifactIndex: number;
};

export interface UploadedArtifacts {
  files: PublishedWorkspaceFile[];
}

export function workspaceMediaType(path: string): string {
  const extension = path.split(".").at(-1)?.toLowerCase();
  return (
    {
      css: "text/css",
      csv: "text/csv",
      html: "text/html",
      js: "text/javascript",
      json: "application/json",
      jsx: "text/jsx",
      md: "text/markdown",
      mjs: "text/javascript",
      py: "text/x-python",
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
      gif: "image/gif",
      docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      zip: "application/zip",
      pdf: "application/pdf",
      png: "image/png",
      svg: "image/svg+xml",
      ts: "text/typescript",
      tsx: "text/tsx",
      txt: "text/plain",
      webp: "image/webp",
      yaml: "application/yaml",
      yml: "application/yaml",
    }[extension ?? ""] ?? "application/octet-stream"
  );
}

const uploadArtifactsInputSchema = z.object({
  paths: z
    .array(z.string().min(1))
    .min(1)
    .describe("Completed deliverable paths, absolute or relative to the default Bash working directory."),
});
type UploadArtifactsInput = z.infer<typeof uploadArtifactsInputSchema>;

export function createUploadArtifactsTool<CONTEXT extends Record<string, unknown> = Record<string, unknown>>(
  publish: (path: string, options: ArtifactPublicationOptions<CONTEXT>) => Promise<PublishedWorkspaceFile>,
  options: { contextSchema?: z.ZodType<CONTEXT> } = {},
) {
  return defineAgentTool(
    "upload_artifacts",
    tool<UploadArtifactsInput, ToolEmission<UploadedArtifacts>, CONTEXT>({
      description:
        "Publish requested workspace deliverables in one batch, including files from earlier turns when linking them again. Exclude drafts, intermediate files and unchanged results already published in this turn, including generated media. Link each returned workspace_path in your answer.",
      inputSchema: uploadArtifactsInputSchema,
      ...(options.contextSchema ? { contextSchema: options.contextSchema } : {}),
      execute: async (input, execution) => {
        const paths = [...new Set(input.paths)];
        const files: PublishedWorkspaceFile[] = [];
        for (const [index, path] of paths.entries()) {
          try {
            execution.abortSignal?.throwIfAborted();
            files.push(await publish(path, { ...execution, artifactIndex: index }));
          } catch (error) {
            if (!files.length || shouldRethrowToolError(error, execution.abortSignal)) throw error;
            return toolPartial({ files }, normalizeToolIssue(error, { details: { failedPath: path } }));
          }
        }
        return toolCompleted({ files });
      },
    }),
    {
      capability: "files",
      effect: "add",
      trust: "closed",
      execution: "inline",
      uiKind: "artifact",
    },
    { summary: "Present selected workspace files as inline deliverables." },
  );
}

export function publishesFiles(toolMetadata: unknown): boolean {
  if (!toolMetadata || typeof toolMetadata !== "object" || !("agent" in toolMetadata)) return false;
  const { agent } = toolMetadata;
  return !!agent && typeof agent === "object" && "uiKind" in agent && agent.uiKind === "artifact";
}

export type WorkspaceFileUpdate = z.infer<typeof chatDataPartSchemas.file>;
const workspaceFileUpdate = chatDataPartSchemas.file.strip();

function projectToolFiles(output: unknown): WorkspaceFileUpdate[] {
  const data = toolOutcomeData(output);
  if (!data || typeof data !== "object" || !("files" in data) || !Array.isArray(data.files)) return [];
  return data.files.flatMap((value) => {
    const file = workspaceFileUpdate.safeParse(value);
    return file.success ? [file.data] : [];
  });
}

export function fileDataParts(output: unknown, metadata: unknown) {
  if (!publishesFiles(metadata)) return [];
  return projectToolFiles(output).map((data) => ({
    type: "data-file" as const,
    id: data.file_id,
    data,
  }));
}
