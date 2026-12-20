import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";

import { and, eq } from "drizzle-orm";

import { ConflictError, NotFoundError } from "../../application/errors.js";
import { closeSql, getDb, getSql } from "./index.js";
import {
  assetClaimIntents,
  sessionArtifactOccurrences,
  sessionChildSessions,
  sessionCommits,
  sessionFiles,
  sessionFileSaveOperations,
  sessionSettings,
  sessionTurnAttempts,
  sessionTurnLeases,
  sessionTurns,
  sessions,
} from "./schema.js";
import {
  getSessionFile,
  getSessionFileForPreview,
  getReportImageForPreview,
  listPublishedChildFiles,
  forkSessionFileRows,
  saveSessionFile,
  type SessionFileSaveCandidate,
} from "./session-files.js";

const postgres = { skip: process.env.RUNTIME_POSTGRES_INTEGRATION !== "1", timeout: 20_000 };

const writerId = "file-save-test";
const id = () => randomBytes(16).toString("hex");
const etag = (token: string) => `"${token.padStart(32, "0")}"`;
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

function candidate(content: string, assetId = randomUUID()): SessionFileSaveCandidate {
  return {
    assetId,
    revisionId: randomUUID(),
    filename: "notes.md",
    mediaType: "text/markdown",
    sizeBytes: Buffer.byteLength(content),
    sha256: sha(content),
  };
}

test("session file save CAS, idempotency, no-op, and Claim switch", postgres, async (t) => {
  const sessionIds: string[] = [];
  t.after(async () => {
    try {
      const sql = getSql();
      if (sessionIds.length) {
        await sql`DELETE FROM asset_claim_intents WHERE owner_type = 'session_file'
          AND owner_id IN (SELECT id FROM session_files WHERE session_id IN ${sql(sessionIds)})`;
        await sql`DELETE FROM sessions WHERE id IN ${sql(sessionIds)}`;
      }
    } finally {
      await closeSql();
    }
  });

  async function seed() {
    const sessionId = id();
    sessionIds.push(sessionId);
    const fileId = id();
    const now = new Date("2026-01-01T00:00:00.000Z");
    const assetId = randomUUID();
    const revisionId = randomUUID();
    await getDb().transaction(async (tx) => {
      await tx.insert(sessions).values({
        id: sessionId,
        status: "open",
        nextCommitPosition: 1,
        createdAt: now,
        updatedAt: now,
      });
      await tx.insert(sessionSettings).values({
        sessionId,
        revision: 1n,
        providerId: "test-provider",
        model: "test-model",
        reasoningEffort: "medium",
        authorizationMode: "ask-for-approval",
        createdAt: now,
      });
      await tx.insert(sessionCommits).values({
        sessionId,
        position: 0,
        commitId: id(),
        digest: sha("seed-commit:" + sessionId),
        lineJson: { facts: [{ type: "turn-started" }], at: now.toISOString() },
        committedAt: now,
      });
    });
    await getDb()
      .insert(sessionFiles)
      .values({
        id: fileId,
        sessionId,
        assetId,
        revisionId,
        title: "Notes",
        filename: "notes.md",
        workspacePath: "/workspace/notes.md",
        mediaType: "text/markdown",
        sizeBytes: 4,
        sha256: sha("old\n"),
        idempotencyKey: `seed:${fileId}`,
        createdAt: now,
        updatedAt: now,
        contentGeneration: 1n,
        contentEtag: "00000000000000000000000000000001",
        lastWriterType: "unknown",
        lastWriterId: null,
      });
    await getDb().insert(assetClaimIntents).values({
      ownerType: "session_file",
      ownerId: fileId,
      slot: "source",
      assetId,
      revisionId,
      kind: "strong",
      generation: 1n,
      desiredState: "active",
      nextAttemptAt: now,
      createdAt: now,
      updatedAt: now,
    });
    return { sessionId, fileId, now, assetId, revisionId };
  }

  await t.test(
    "report previews resolve only live raster siblings of the exact session and report revision",
    async () => {
      const owner = await seed();
      const other = await seed();
      const db = getDb();
      const path = "assets/01-走查.png";
      const report = "/workspace/work/report/验收.md";
      await db
        .update(sessionFiles)
        .set({ workspacePath: report, mediaType: "text/plain; charset=utf-8" })
        .where(eq(sessionFiles.id, owner.fileId));
      const read = (relative: string) =>
        getReportImageForPreview(owner.sessionId, owner.fileId, owner.revisionId, relative);
      const imageId = id();
      const [source] = await db.select().from(sessionFiles).where(eq(sessionFiles.id, owner.fileId));
      assert.ok(source);
      const image = {
        ...source,
        id: imageId,
        assetId: randomUUID(),
        revisionId: randomUUID(),
        filename: "01-走查.png",
        mediaType: "image/png",
        workspacePath: "/workspace/work/report/" + path,
        idempotencyKey: id(),
      };
      await db.insert(sessionFiles).values({ ...image, sessionId: other.sessionId });
      await assert.rejects(read(path), NotFoundError);
      await db.update(sessionFiles).set({ sessionId: owner.sessionId }).where(eq(sessionFiles.id, imageId));
      assert.equal((await read(path)).id, imageId);
      await assert.rejects(
        getReportImageForPreview(other.sessionId, owner.fileId, owner.revisionId, path),
        NotFoundError,
      );
      await assert.rejects(getReportImageForPreview(owner.sessionId, owner.fileId, randomUUID(), path), ConflictError);
      await db
        .update(sessionFiles)
        .set({ workspacePath: "/workspace/work/report/.private/hidden.png" })
        .where(eq(sessionFiles.id, imageId));
      for (const invalid of [
        "../outside.png",
        "/absolute.png",
        ".private/hidden.png",
        "assets//a.png",
        "a.svg",
        "https://example.com/a.png",
      ]) {
        await assert.rejects(read(invalid), NotFoundError);
      }
      await db
        .update(sessionFiles)
        .set({ workspacePath: image.workspacePath, mediaType: "text/html" })
        .where(eq(sessionFiles.id, imageId));
      await assert.rejects(read(path), NotFoundError);
      await db
        .update(sessionFiles)
        .set({ mediaType: "image/png", workspaceState: "deleted" })
        .where(eq(sessionFiles.id, imageId));
      await assert.rejects(read(path), NotFoundError);
    },
  );

  await t.test("success switches content once and response-loss retry returns the original result", async () => {
    const seeded = await seed();
    const next = candidate("new\n", seeded.assetId);
    let uploads = 0;
    const input = {
      sessionId: seeded.sessionId,
      fileId: seeded.fileId,
      expectedEtag: etag("1"),
      contentSha256: next.sha256,
      operationId: "save-1",
      writerType: "user" as const,
      writerId,
    };
    const first = await saveSessionFile(input, async () => {
      uploads++;
      return next;
    });
    const replay = await saveSessionFile(input, async () => {
      uploads++;
      return candidate("wrong\n");
    });
    assert.equal(uploads, 1);
    assert.deepEqual(replay, first);
    assert.equal(first.id, seeded.fileId);
    assert.equal(first.asset_id, seeded.assetId);
    assert.equal(first.revision_id, next.revisionId);
    assert.notEqual(first.etag, input.expectedEtag);
    const [row] = await getDb().select().from(sessionFiles).where(eq(sessionFiles.id, seeded.fileId));
    assert.equal(row.contentGeneration, 2n);
    assert.equal(row.lastWriterType, "user");
    assert.equal(row.lastWriterId, writerId);
    const [claim] = await getDb().select().from(assetClaimIntents).where(eq(assetClaimIntents.ownerId, seeded.fileId));
    assert.equal(claim.assetId, seeded.assetId);
    assert.equal(claim.revisionId, next.revisionId);
    assert.equal(claim.generation, 2n);
    assert.equal(claim.deliveredAt, null);
    await assert.rejects(
      saveSessionFile({ ...input, contentSha256: sha("different") }, async () => candidate("different")),
      (error: unknown) => error instanceof ConflictError && error.code === "file_save_operation_conflict",
    );
  });

  await t.test("valid unchanged content is a no-op while a stale equal-content request conflicts", async () => {
    const seeded = await seed();
    let uploads = 0;
    const noChange = await saveSessionFile(
      {
        sessionId: seeded.sessionId,
        fileId: seeded.fileId,
        expectedEtag: etag("1"),
        contentSha256: sha("old\n"),
        operationId: "no-change",
        writerType: "user",
        writerId,
      },
      async () => {
        uploads++;
        return candidate("old\n");
      },
    );
    assert.equal(uploads, 0);
    assert.equal(noChange.updated_at, seeded.now.toISOString());
    const changed = candidate("changed\n", seeded.assetId);
    await saveSessionFile(
      {
        sessionId: seeded.sessionId,
        fileId: seeded.fileId,
        expectedEtag: etag("1"),
        contentSha256: changed.sha256,
        operationId: "change",
        writerType: "agent",
        writerId: "run",
      },
      async () => changed,
    );
    await assert.rejects(
      saveSessionFile(
        {
          sessionId: seeded.sessionId,
          fileId: seeded.fileId,
          expectedEtag: etag("1"),
          contentSha256: changed.sha256,
          operationId: "stale-equal",
          writerType: "user",
          writerId,
        },
        async () => {
          uploads++;
          return changed;
        },
      ),
      (error: unknown) => error instanceof ConflictError && error.code === "file_content_conflict",
    );
    assert.equal(uploads, 0);
  });

  await t.test("two independent saves from one ETag upload independently but only one commits", async () => {
    const seeded = await seed();
    const a = candidate("a\n", seeded.assetId);
    const b = candidate("b\n", seeded.assetId);
    let ready = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const save = (operationId: string, next: SessionFileSaveCandidate) =>
      saveSessionFile(
        {
          sessionId: seeded.sessionId,
          fileId: seeded.fileId,
          expectedEtag: etag("1"),
          contentSha256: next.sha256,
          operationId,
          writerType: "user",
          writerId,
        },
        async () => {
          ready++;
          if (ready === 2) release();
          await gate;
          return next;
        },
      );
    const results = await Promise.allSettled([save("concurrent-a", a), save("concurrent-b", b)]);
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    const rejected = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
    assert.ok(rejected?.reason instanceof ConflictError);
    assert.equal(rejected.reason.code, "file_content_conflict");
    const operations = await getDb()
      .select()
      .from(sessionFileSaveOperations)
      .where(
        and(
          eq(sessionFileSaveOperations.sessionId, seeded.sessionId),
          eq(sessionFileSaveOperations.fileId, seeded.fileId),
        ),
      );
    assert.deepEqual(operations.map((operation) => operation.status).sort(), ["conflict", "succeeded"]);
  });

  await t.test(
    "the root can only preview a uniquely owned child publication until a user edits its revision",
    async () => {
      const seeded = await seed();
      const turnId = id();
      await getDb()
        .insert(sessionTurns)
        .values({
          id: turnId,
          sessionId: seeded.sessionId,
          causeJson: { type: "test" },
          introducedPosition: 0,
          introducedIndex: 0,
          status: "running",
          startedAt: new Date(),
        });
      await getDb().insert(sessionTurnAttempts).values({
        turnId,
        attemptEpoch: 1n,
        sessionId: seeded.sessionId,
        operation: "internal",

        historyRevision: 0n,
        settingsRevision: 1n,
        status: "running",
        startedAt: new Date(),
      });
      await getDb()
        .insert(sessionTurnLeases)
        .values({
          sessionId: seeded.sessionId,
          turnId,
          attemptEpoch: 1n,
          heartbeatAt: new Date(),
          expiresAt: new Date(Date.now() + 60_000),
        });
      const parent = await seed();
      const root = await seed();
      const unrelated = await seed();
      async function delegate(ancestor: string, child: string) {
        const parentTurn = id();
        await getDb()
          .insert(sessionTurns)
          .values({
            id: parentTurn,
            sessionId: ancestor,
            causeJson: { type: "test" },
            introducedPosition: 0,
            introducedIndex: 0,
            status: "running",
            startedAt: new Date(),
          });
        await getDb().insert(sessionChildSessions).values({
          id: child,
          sessionId: ancestor,
          turnId: parentTurn,
          ownerType: "task",
          ownerId: id(),
          name: "child",
          introducedPosition: 0,
          introducedIndex: 1,
          createdAt: new Date(),
        });
      }
      await delegate(root.sessionId, parent.sessionId);
      await delegate(parent.sessionId, seeded.sessionId);
      await assert.rejects(getSessionFileForPreview(root.sessionId, seeded.fileId), NotFoundError);
      const publish = {
        sessionId: seeded.sessionId,
        fileId: seeded.fileId,
        expectedEtag: etag("1"),
        contentSha256: sha("old\n"),
        operationId: "present-existing",
        writerType: "agent" as const,
        writerId: turnId,
        sandboxAttempt: { runId: turnId, attemptEpoch: "1" },
        publication: { occurrenceId: id(), callId: "publish", artifactIndex: 0 },
      };
      for (let retry = 0; retry < 2; retry++) {
        await saveSessionFile(publish, async () => assert.fail("unchanged publication uploaded bytes"));
      }
      const rows = await getDb()
        .select()
        .from(sessionArtifactOccurrences)
        .where(eq(sessionArtifactOccurrences.sessionId, seeded.sessionId));
      assert.equal(rows.length, 1);
      assert.equal(rows[0].revisionId, seeded.revisionId);
      const childFile = await getSessionFileForPreview(root.sessionId, seeded.fileId);
      assert.deepEqual(
        (await listPublishedChildFiles(root.sessionId)).map((f) => f.id),
        [seeded.fileId],
      );
      assert.deepEqual(await listPublishedChildFiles(unrelated.sessionId), []);
      const branch = await seed();
      await getDb()
        .update(sessionFiles)
        .set({ workspacePath: "/workspace/branch.md" })
        .where(eq(sessionFiles.id, branch.fileId));
      await getDb()
        .update(sessionFiles)
        .set({ assetId: childFile.asset_id, revisionId: childFile.revision_id })
        .where(eq(sessionFiles.id, root.fileId));
      const bindings = await getSql().begin((sql) =>
        forkSessionFileRows(sql, root.sessionId, branch.sessionId, [seeded.fileId]),
      );
      assert.ok(bindings.get(root.fileId));
      assert.deepEqual(bindings.get(seeded.fileId), bindings.get(root.fileId));
      // Once the root edits the shared path the child receipt must still open
      // the original revision without mounting it over the new workspace file.
      const edited = await seed();
      await getDb()
        .update(sessionFiles)
        .set({ workspacePath: "/workspace/other.md" })
        .where(eq(sessionFiles.id, edited.fileId));
      const revisionId = randomUUID();
      await getDb().update(sessionFiles).set({ revisionId }).where(eq(sessionFiles.id, root.fileId));
      const afterEdit = await getSql().begin((sql) =>
        forkSessionFileRows(sql, root.sessionId, edited.sessionId, [seeded.fileId]),
      );
      const reference = afterEdit.get(seeded.fileId);
      assert.ok(reference);
      const archived = await getSessionFile(edited.sessionId, reference.file_id);
      assert.equal(archived.revision_id, childFile.revision_id);
      assert.equal(archived.workspace_state, "deleted");
      assert.equal(archived.etag, reference.etag);
      const claims = await getDb().select().from(assetClaimIntents).where(eq(assetClaimIntents.ownerId, archived.id));
      assert.deepEqual(
        claims.map((c) => [c.assetId, c.revisionId, c.kind, c.desiredState]),
        [[childFile.asset_id, childFile.revision_id, "strong", "active"]],
      );
      assert.equal(
        (await getSessionFile(edited.sessionId, afterEdit.get(root.fileId)!.file_id)).revision_id,
        revisionId,
      );
      assert.equal(childFile.session_id, root.sessionId);
      assert.equal(childFile.editable, false);
      assert.equal((await getSessionFileForPreview(seeded.sessionId, seeded.fileId)).editable, true);
      await assert.rejects(getSessionFile(root.sessionId, seeded.fileId), NotFoundError);
      await assert.rejects(getSessionFileForPreview(unrelated.sessionId, seeded.fileId), NotFoundError);
      // Malformed multi-parent ownership must not let either root serve the file.
      await delegate(unrelated.sessionId, parent.sessionId);
      await assert.rejects(getSessionFileForPreview(unrelated.sessionId, seeded.fileId), NotFoundError);
      await assert.rejects(getSessionFileForPreview(root.sessionId, seeded.fileId), NotFoundError);
      await getDb().delete(sessionChildSessions).where(eq(sessionChildSessions.sessionId, unrelated.sessionId));
      assert.equal((await getSessionFileForPreview(root.sessionId, seeded.fileId)).id, seeded.fileId);
      let uploaded = false;
      const saved = await saveSessionFile(
        {
          sessionId: seeded.sessionId,
          fileId: seeded.fileId,
          expectedEtag: etag("1"),
          contentSha256: sha("user draft\n"),
          operationId: "active-run-edit",
          writerType: "user",
          writerId,
        },
        async () => {
          uploaded = true;
          return candidate("user draft\n", seeded.assetId);
        },
      );
      assert.equal(saved.sha256, sha("user draft\n"));
      assert.equal(saved.last_writer.type, "user");
      assert.equal(saved.last_writer.id, writerId);
      assert.equal(uploaded, true);
      await assert.rejects(getSessionFileForPreview(root.sessionId, seeded.fileId), NotFoundError);
      await assert.rejects(
        getSql().begin((sql) => forkSessionFileRows(sql, root.sessionId, unrelated.sessionId, [seeded.fileId])),
        ConflictError,
      );
    },
  );
});
