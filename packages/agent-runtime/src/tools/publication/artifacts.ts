import { basename, isAbsolute, relative } from "node:path";

import { tool, type ToolExecutionOptions, type UIMessageChunk } from "ai";
import { z } from "zod";

import { canonicalDigest } from "../../protocol/canonical.js";
import { defineAgentTool } from "../core/manifest.js";
import {
  normalizeToolIssue,
  shouldRethrowToolError,
  toolCompleted,
  toolOutcomeData,
  toolPartial,
  type ToolEmission,
} from "../core/outcome.js";

export const publishedWorkspaceFileSchema = z.object({
  file_id: z.string().length(32),
  filename: z.string().min(1).max(255),
  title: z.string().min(1).max(255),
  media_type: z.string().min(1).max(255),
  etag: z.string().regex(/^"[a-f0-9]{32}"$/),
  updated: z.boolean(),
  workspace_path: z.string().min(1).max(4096).optional(),
});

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
        "Present completed workspace files in the conversation. Submit their paths in a single batch. Include only requested deliverables; leave drafts and intermediate files in the workspace.",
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

function publishedWorkspaceFile(value: unknown): PublishedWorkspaceFile | null {
  const parsed = publishedWorkspaceFileSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function projectedFiles(uiKind: unknown, outcome: unknown): unknown[] {
  if (!outcome || typeof outcome !== "object" || Array.isArray(outcome)) return [];
  const data = outcome as Record<string, unknown>;
  if (uiKind === "artifact") return Array.isArray(data.files) ? data.files : [];
  return [];
}

/** Rebuild the same published-file parts from a settled journal Call that the live stream emitted. */
export function projectToolFiles(toolMetadata: unknown, output: unknown): PublishedWorkspaceFile[] {
  if (!toolMetadata || typeof toolMetadata !== "object" || Array.isArray(toolMetadata)) return [];
  const agent = (toolMetadata as Record<string, unknown>).agent;
  if (!agent || typeof agent !== "object" || Array.isArray(agent)) return [];
  const uiKind = (agent as Record<string, unknown>).uiKind;
  return projectedFiles(uiKind, toolOutcomeData(output)).flatMap((value) => {
    const file = publishedWorkspaceFile(value);
    return file === null ? [] : [file];
  });
}

const committedWrite = z.object({
  path: z.string().min(1).max(4096),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  created: z.boolean().optional(),
  before_sha256: z.string().optional(),
});

function localWriteFiles(root: string, name: string, output: unknown): PublishedWorkspaceFile[] {
  const data = toolOutcomeData(output);
  const changes =
    name === "write_file"
      ? [data]
      : name === "apply_patch" && data && typeof data === "object" && "changes" in data && Array.isArray(data.changes)
        ? data.changes
        : [];
  return changes.flatMap((change) => {
    const parsed = committedWrite.safeParse(change);
    if (!parsed.success || !isAbsolute(parsed.data.path)) return [];
    const path = relative(root, parsed.data.path);
    if (!path || path === ".." || path.startsWith("../") || isAbsolute(path)) return [];
    const filename = basename(path);
    return [
      {
        file_id: canonicalDigest([root, path]).slice(0, 32),
        filename,
        title: filename,
        media_type: workspaceMediaType(filename),
        workspace_path: path,
        etag: `"${parsed.data.sha256.slice(0, 32)}"`,
        updated: parsed.data.created === false || parsed.data.before_sha256 !== undefined,
      },
    ];
  });
}

/** Project the trusted terminal tool result into an ordered, persistent UI data part. */
export function fileDataChunks(chunk: UIMessageChunk, localWrite?: { root: string; tool: string }): UIMessageChunk[] {
  if (chunk.type !== "tool-output-available" || chunk.preliminary) return [];
  const files = localWrite
    ? localWriteFiles(localWrite.root, localWrite.tool, chunk.output)
    : projectToolFiles(chunk.toolMetadata, chunk.output);
  return files.map((data) => ({
    type: "data-file",
    id: data.file_id,
    data,
  }));
}
