import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { canonicalDigest } from "@repo/runtime-core";
import { fact, toRuntimeSessionCommit, transition } from "@repo/runtime-core/testing";
import { isToolUIPart } from "ai";

import { sessionFileIdFromUrl } from "../../../application/agent/context/file-parts.js";
import { ConflictError, NotFoundError } from "../../../application/errors.js";
import { runs as runsService } from "../../../bootstrap/runs.js";
import { sessionAttachments } from "../../../bootstrap/server-app.js";
import { sessions as sessionsService } from "../../../bootstrap/sessions.js";
import { createTurnHost } from "../../../bootstrap/turn-host.js";
import { closeSql, getSql } from "../../../infrastructure/persistence/index.js";
import {
  getSessionAttachment,
  getSessionFile,
  publishSessionFile,
  saveSessionFile,
} from "../../../infrastructure/persistence/session-files.js";
import { PostgresRuntimeSessionJournal } from "../../../infrastructure/persistence/session-journal.js";
import { createSessionsRoutes } from "./sessions.js";

const { getSessionRecord, listMessages } = sessionsService;

const id = () => randomBytes(16).toString("hex");

test(
  "a fork request snapshots the selected delivery and its current files exactly once",
  {
    skip: process.env.RUNTIME_POSTGRES_INTEGRATION !== "1",
  },
  async (t) => {
    const source = id();
    const sessions = [source];
    const sql = getSql();
    t.after(async () => {
      try {
        await sql`DELETE FROM asset_claim_intents WHERE owner_type = 'session_file'
        AND owner_id IN (SELECT id FROM session_files WHERE session_id IN ${sql(sessions)})`;
        await sql`DELETE FROM sessions WHERE id IN ${sql(sessions)}`;
      } finally {
        await closeSql();
      }
    });
    const journal = new PostgresRuntimeSessionJournal();
    await journal.createSession({
      sessionId: source,
      settings: {
        providerId: "provider",
        model: "model",
        reasoningEffort: "medium",
        authorizationMode: "ask-for-approval",
      },
    });
    const file = await publishSessionFile({
      sessionId: source,
      assetId: randomUUID(),
      revisionId: randomUUID(),
      title: "报告",
      filename: "report.md",
      mediaType: "text/markdown",
      sizeBytes: 4,
      sha256: canonicalDigest("old"),
      idempotencyKey: id(),
      workspacePath: "/workspace/report.md",
    });
    const attachment = await publishSessionFile({
      sessionId: source,
      assetId: randomUUID(),
      revisionId: randomUUID(),
      title: "原始资料",
      filename: "input.txt",
      mediaType: "text/plain",
      sizeBytes: 3,
      sha256: canonicalDigest("raw"),
      idempotencyKey: id(),
      workspacePath: "/workspace/sources/attachments/input.txt",
      writerType: "user",
    });
    const deliveryId = id(),
      turnId = id(),
      modelRunId = id(),
      callId = id(),
      next = id();
    const input = { paths: [file.workspace_path] };
    const output = {
      ok: true,
      status: "completed",
      data: {
        files: [
          {
            file_id: file.id,
            title: file.title,
            filename: file.filename,
            workspace_path: file.workspace_path,
            media_type: file.mime_type,
            size_bytes: file.size,
            updated: false,
            etag: file.etag,
          },
        ],
      },
    };
    const at = new Date().toISOString();
    await journal.append(
      source,
      0,
      toRuntimeSessionCommit(
        transition([
          fact("session.started", {}),
          fact("delivery.admitted", { deliveryId }),
          fact("turn.started", { turnId, cause: { deliveryId }, follows: null }),
          fact("delivery.consumed", {
            turnId,
            deliveryId,
            parts: [
              { kind: "file", mediaType: attachment.mime_type, filename: attachment.filename, ref: attachment.id },
              { kind: "text", text: "发布报告" },
            ],
          }),
          fact("model.requested", { modelRunId, owner: { turnId }, settingsRevision: 1 }),
          fact("model.started", { modelRunId, attempt: 0, modelId: "model" }),
          fact("call.requested", {
            callId,
            capability: {
              kind: "tool",
              name: "upload_artifacts",
              metadata: { agent: { source: "builtin", uiKind: "artifact" } },
            },
            catalogRevision: "v1",
            executionOwner: "runtime",
            input,
            inputDigest: canonicalDigest(input),
            ordinal: 0,
            owner: { modelRunId },
          }),
          fact("model.settled", { modelRunId, outcome: "completed", finishReason: "tool-calls" }),
          fact("call.settled", { callId, modelOutput: { type: "json", value: output }, outcome: "completed", output }),
          fact("model.requested", { modelRunId: next, owner: { turnId }, settingsRevision: 1 }),
          fact("model.started", { modelRunId: next, attempt: 0, modelId: "model" }),
          fact(
            "content.completed",
            {
              kind: "text",
              modelRunId: next,
              partId: id(),
              phase: "reply",
              value: "[报告](/workspace/report.md)",
              ordinal: 0,
            },
            { turnId, modelRunId: next },
          ),
          fact("model.settled", { modelRunId: next, outcome: "completed", finishReason: "stop" }),
          fact("delivery.settled", { turnId, deliveryId, outcome: "handled" }),
          fact("turn.settled", { turnId, outcome: "completed" }),
        ]),
        { at, commitId: id() },
      ),
    );
    const routes = createSessionsRoutes({
      sessions: sessionsService,
      runs: runsService,
      turnHost: createTurnHost(),
      attachments: sessionAttachments(),
    });
    routes.onError((error, c) => {
      if (error instanceof ConflictError) return c.json({ error: error.message }, 409);
      if (error instanceof NotFoundError) return c.json({ error: error.message }, 404);
      throw error;
    });
    const requestId = id();
    const fork = async (message = turnId, request = requestId, parent = source) =>
      routes.request("/" + parent + "/forks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message_id: message, request_id: request }),
      });
    const [first, second] = await Promise.all([fork(), fork()]);
    const data = (await first.json()) as { id: string };
    assert.equal(first.status, 201, JSON.stringify(data));
    sessions.push(data.id);
    assert.equal(second.status, 201);
    assert.deepEqual(await second.json(), data);
    assert.equal((await fork(deliveryId)).status, 409);
    const messages = await listMessages(data.id);
    const native = messages
      .find((message) => message.id === deliveryId)
      ?.content.parts.find((part) => part.type === "file");
    assert.ok(native?.type === "file");
    const attachmentId = sessionFileIdFromUrl(native.url, data.id);
    assert.ok(attachmentId && attachmentId !== attachment.id);
    assert.equal((await getSessionAttachment(data.id, attachmentId)).revision_id, attachment.revision_id);
    const imported = messages.find((message) => message.id === turnId);
    assert.ok(imported);
    const parts = imported.content.parts;
    assert.equal(parts.filter((part) => part.type === "data-file").length, 1);
    const copy = parts.find((part) => part.type === "data-file");
    assert.ok(copy?.type === "data-file" && copy.id);
    assert.notEqual(copy.id, file.id);
    const published = await getSessionFile(data.id, copy.id);
    assert.equal(published.asset_id, file.asset_id);
    assert.equal(published.revision_id, file.revision_id);
    assert.notEqual(published.etag, file.etag);
    const { size_bytes, ...publicFile } = output.data.files[0];
    assert.deepEqual(copy.data, { ...publicFile, file_id: published.id, etag: published.etag });
    const tool = parts.find(isToolUIPart);
    assert.ok(tool?.state === "output-available");
    assert.deepEqual(tool.output, { ...output, data: { files: [{ ...copy.data, size_bytes }] } });
    assert.deepEqual(tool.toolMetadata?.agent, { historical: true, uiKind: "artifact" });
    assert.equal((await journal.load(data.id)).position, 1);
    await assert.rejects(getSessionFile(data.id, file.id), NotFoundError);
    const [claims] = await sql`SELECT count(*) AS total FROM asset_claim_intents
    WHERE owner_type='session_file' AND owner_id=${copy.id} AND revision_id=${file.revision_id}`;
    assert.equal(Number(claims.total), 1);
    await saveSessionFile(
      {
        sessionId: source,
        fileId: file.id,
        expectedEtag: file.etag,
        contentSha256: canonicalDigest("new"),
        operationId: id(),
        writerType: "user",
        writerId: "test",
      },
      async () => ({
        assetId: file.asset_id,
        revisionId: randomUUID(),
        filename: file.filename,
        mediaType: file.mime_type,
        sizeBytes: 4,
        sha256: canonicalDigest("new"),
      }),
    );
    assert.deepEqual(await (await fork()).json(), data);
    assert.deepEqual(await getSessionFile(data.id, copy.id), published);

    // An acknowledged import is replayable while a later Turn is active. A
    // new snapshot must wait. The next Turn references an absent source file.
    const later = id(),
      laterDelivery = id(),
      laterRun = id(),
      laterRequest = id();
    await journal.append(
      source,
      1,
      toRuntimeSessionCommit(
        transition([
          fact("delivery.admitted", { deliveryId: laterDelivery }),
          fact("turn.started", { turnId: later, cause: { deliveryId: laterDelivery }, follows: turnId }),
          fact("delivery.consumed", {
            turnId: later,
            deliveryId: laterDelivery,
            parts: [{ kind: "file", mediaType: "text/plain", filename: "missing.txt", ref: id() }],
          }),
        ]),
        { at, commitId: id() },
      ),
    );
    assert.deepEqual(await (await fork()).json(), data);
    assert.equal((await fork(turnId, laterRequest)).status, 409);
    await journal.append(
      source,
      2,
      toRuntimeSessionCommit(
        transition([
          fact("model.requested", { modelRunId: laterRun, owner: { turnId: later }, settingsRevision: 1 }),
          fact("model.started", { modelRunId: laterRun, attempt: 0, modelId: "model" }),
          fact(
            "content.completed",
            { kind: "text", modelRunId: laterRun, partId: id(), phase: "reply", value: "第二轮", ordinal: 0 },
            { turnId: later, modelRunId: laterRun },
          ),
          fact("model.settled", { modelRunId: laterRun, outcome: "completed", finishReason: "stop" }),
          fact("delivery.settled", { turnId: later, deliveryId: laterDelivery, outcome: "handled" }),
          fact("turn.settled", { turnId: later, outcome: "completed" }),
        ]),
        { at, commitId: id() },
      ),
    );

    const countClaims = async () => {
      const [row] = await sql`SELECT count(*) AS total FROM asset_claim_intents
        WHERE owner_type='session_file' AND asset_id IN ${sql([file.asset_id, attachment.asset_id])}`;
      return Number(row.total);
    };
    const before = await countClaims();
    const rejected = await fork(later, laterRequest);
    assert.equal(rejected.status, 409);
    assert.match(await rejected.text(), /文件快照不完整/);
    assert.equal(await countClaims(), before);
    // The failed transaction left no Session, claim or reserved request.
    // Retrying at the earlier boundary snapshots the now-current revision.
    const { pending } = await sql.begin(async (tx) => {
      await new PostgresRuntimeSessionJournal(tx).appendSettings(source, { model: "new-model" });
      const pending = fork(turnId, laterRequest);
      const deadline = Date.now() + 5000;
      while (true) {
        const [waiter] = await tx`SELECT 1 FROM pg_locks
          WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid)) LIMIT 1`;
        if (waiter) break;
        assert.ok(Date.now() < deadline, "fork did not serialize with the settings writer");
        await delay(10);
      }
      return { pending };
    });
    const retry = await pending;
    assert.equal(retry.status, 201);
    const retryId = ((await retry.json()) as { id: string }).id;
    sessions.push(retryId);
    assert.notEqual(retryId, data.id);
    assert.equal((await getSessionRecord(retryId)).model, "new-model");
    const earlier = await listMessages(retryId);
    assert.deepEqual(
      earlier.map((message) => message.id),
      [deliveryId, turnId],
    );
    const current = earlier[1].content.parts.find((part) => part.type === "data-file");
    assert.ok(current?.type === "data-file" && current.id);
    assert.equal(
      (await getSessionFile(retryId, current.id)).revision_id,
      (await getSessionFile(source, file.id)).revision_id,
    );
    assert.equal(await countClaims(), before + 2);

    // A second fork imports only historical tool parts. It must remap both the
    // visible file and the model's tool output to its own file identity.
    const nested = await fork(turnId, requestId, data.id);
    assert.equal(nested.status, 201);
    const nestedId = ((await nested.json()) as { id: string }).id;
    sessions.push(nestedId);
    const nestedParts = (await listMessages(nestedId)).find((m) => m.id === turnId)!.content.parts;
    const nestedFile = nestedParts.find((part) => part.type === "data-file");
    assert.ok(nestedFile?.type === "data-file" && nestedFile.id);
    assert.notEqual(nestedFile.id, copy.id);
    const nestedPublication = await getSessionFile(nestedId, nestedFile.id);
    assert.equal(nestedPublication.revision_id, published.revision_id);
    assert.deepEqual(nestedFile.data, { ...publicFile, file_id: nestedFile.id, etag: nestedPublication.etag });
    const nestedTool = nestedParts.find(isToolUIPart);
    assert.ok(nestedTool?.state === "output-available");
    assert.deepEqual(nestedTool.output, { ...output, data: { files: [{ ...nestedFile.data, size_bytes }] } });
    assert.equal(await countClaims(), before + 4);
  },
);
