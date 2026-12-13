import assert from "node:assert/strict";
import test from "node:test";

import type { Tool } from "ai";

import { isToolOutcome } from "../core/outcome.js";
import { createUploadArtifactsTool, fileDataChunks } from "./artifacts.js";

const published = {
  file_id: "a".repeat(32),
  filename: "demo.js",
  title: "demo.js",
  media_type: "text/javascript",
  etag: `"${"b".repeat(32)}"`,
  updated: false,
  workspace_path: "demo.js",
};

test("deliverables use workspace paths and publish each selected file once", async () => {
  const calls: Array<{ toolCallId: string; artifactIndex: number }> = [];
  const manifest = createUploadArtifactsTool(async (path, options) => {
    calls.push({ toolCallId: options.toolCallId, artifactIndex: options.artifactIndex });
    return { ...published, filename: path };
  });
  const definition = manifest.tool as Tool<unknown, unknown>;
  assert.ok(definition.execute);
  const result = await definition.execute(
    { paths: ["demo.js", "other.js", "demo.js"] },
    { toolCallId: "save", messages: [], context: {} },
  );
  assert.ok(isToolOutcome(result) && result.status === "completed");
  assert.deepEqual(result.data, { files: [published, { ...published, filename: "other.js" }] });
  assert.deepEqual(calls, [
    { toolCallId: "save", artifactIndex: 0 },
    { toolCallId: "save", artifactIndex: 1 },
  ]);
});

test("a failed batch reports already published files and stops before the remaining drafts", async () => {
  const calls: string[] = [];
  const manifest = createUploadArtifactsTool(async (path) => {
    calls.push(path);
    if (path === "missing") throw new Error("file missing");
    return published;
  });
  const definition = manifest.tool as Tool<unknown, unknown>;
  assert.ok(definition.execute);
  const result = await definition.execute(
    { paths: ["demo.js", "missing", "later"] },
    { toolCallId: "save", messages: [], context: {} },
  );
  assert.ok(isToolOutcome(result) && result.status === "partial");
  assert.deepEqual(result.data, { files: [published] });
  assert.deepEqual(calls, ["demo.js", "missing"]);
});

test("terminal artifact tool output becomes an ordered persistent data part", () => {
  assert.deepEqual(
    fileDataChunks({
      type: "tool-output-available",
      toolCallId: "save",
      output: { ok: true, status: "completed", data: { files: [published] } },
      toolMetadata: { agent: { uiKind: "artifact" } },
    }),
    [{ type: "data-file", id: published.file_id, data: published }],
  );
  assert.deepEqual(
    fileDataChunks({
      type: "tool-output-available",
      toolCallId: "save",
      output: { ok: true, status: "completed", data: { files: [published] } },
      toolMetadata: { agent: { uiKind: "terminal" } },
    }),
    [],
  );
});

test("all artifact-producing tools project the same files output into persistent data parts", () => {
  const image = { ...published, filename: "image.png", title: "image.png", media_type: "image/png" };
  const video = {
    ...published,
    file_id: "c".repeat(32),
    filename: "video.mp4",
    title: "video.mp4",
    media_type: "video/mp4",
  };

  assert.deepEqual(
    fileDataChunks({
      type: "tool-output-available",
      toolCallId: "image",
      output: { ok: true, status: "completed", data: { files: [image] } },
      toolMetadata: { agent: { uiKind: "artifact" } },
    }),
    [{ type: "data-file", id: image.file_id, data: image }],
  );
  assert.deepEqual(
    fileDataChunks({
      type: "tool-output-available",
      toolCallId: "video",
      output: { ok: true, status: "completed", data: { files: [video] } },
      toolMetadata: { agent: { uiKind: "artifact" } },
    }),
    [{ type: "data-file", id: video.file_id, data: video }],
  );
});

test("Desktop write projection requires an in-workspace committed revision", () => {
  const local = { root: "/workspace", tool: "write_file" };
  const project = (path: string, sha256 = "b".repeat(64)) =>
    fileDataChunks(
      {
        type: "tool-output-available",
        toolCallId: "write",
        output: { ok: true, status: "completed", data: { path, sha256, created: true } },
      },
      local,
    );
  assert.deepEqual(project("/workspace-other/report.md"), []);
  assert.deepEqual(project("/workspace/../outside.md"), []);
  assert.deepEqual(project("/workspace/report.md", "invalid"), []);
  const [part] = project("/workspace/report.md");
  assert.ok(part?.type === "data-file");
  assert.match(part.id!, /^[a-f0-9]{32}$/);
  assert.deepEqual(part.data, {
    file_id: part.id,
    workspace_path: "report.md",
    filename: "report.md",
    title: "report.md",
    media_type: "text/markdown",
    updated: false,
    etag: `"${"b".repeat(32)}"`,
  });
});

test("only committed artifact rows with a workspace path enter file parts, including partial batches", () => {
  const { workspace_path: _, ...incomplete } = published;
  const chunk = {
    type: "tool-output-available" as const,
    toolCallId: "publish",
    toolMetadata: { agent: { uiKind: "artifact" } },
    output: {
      ok: false,
      status: "partial",
      data: { files: [incomplete, { ...published, size_bytes: 7 }] },
      error: { code: "missing", message: "file missing", retryable: false },
    },
  };
  assert.deepEqual(fileDataChunks(chunk), [{ type: "data-file", id: published.file_id, data: published }]);
  assert.deepEqual(fileDataChunks({ ...chunk, preliminary: true }), []);
  assert.deepEqual(fileDataChunks({ ...chunk, output: { ...chunk.output, status: "failed" } }), []);
});
