import { basename, isAbsolute, relative } from "node:path";

import { tool, type ToolExecutionOptions, type UIMessageChunk } from "ai";
import { z } from "zod";

import { canonicalDigest } from "../../protocol/canonical.js";
import { publishedWorkspaceFileSchema } from "../../protocol/generated/chat-ui.js";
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
        "Publish new or changed workspace deliverables in one batch. Exclude drafts, intermediate files and unchanged published results such as generated media. Link each returned workspace_path in your answer.",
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

/** Rebuild the same published-file parts from a settled journal Call that the live stream emitted. */
export function projectToolFiles(toolMetadata: unknown, output: unknown): PublishedWorkspaceFile[] {
  if (!toolMetadata || typeof toolMetadata !== "object" || !("agent" in toolMetadata)) return [];
  const { agent } = toolMetadata;
  if (!agent || typeof agent !== "object" || !("uiKind" in agent) || agent.uiKind !== "artifact") return [];
  const data = toolOutcomeData(output);
  if (!data || typeof data !== "object" || !("files" in data) || !Array.isArray(data.files)) return [];
  return data.files.flatMap((value) => {
    const file = publishedWorkspaceFileSchema.safeParse(value);
    return file.success ? [file.data] : [];
  });
}

/** All local producers identify the same workspace entry across tools and revisions. */
export function localWorkspaceFile(input: {
  root: string;
  path: string;
  sha256: string;
  updated: boolean;
  mediaType?: string;
}): PublishedWorkspaceFile | undefined {
  if (!isAbsolute(input.path)) return;
  const path = relative(input.root, input.path);
  if (!path || path === ".." || path.startsWith("../") || isAbsolute(path)) return;
  const filename = basename(path);
  return publishedWorkspaceFileSchema.safeParse({
    file_id: canonicalDigest([input.root, path]).slice(0, 32),
    filename,
    title: filename,
    media_type: input.mediaType ?? workspaceMediaType(filename),
    workspace_path: path,
    etag: `"${input.sha256.slice(0, 32)}"`,
    updated: input.updated,
  }).data;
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
    if (!parsed.success) return [];
    const file = localWorkspaceFile({
      root,
      path: parsed.data.path,
      sha256: parsed.data.sha256,
      updated: parsed.data.created === false || parsed.data.before_sha256 !== undefined,
    });
    return file ? [file] : [];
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
