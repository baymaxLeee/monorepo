import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

import { ActiveStreamProjection, SessionUIStream } from "@repo/runtime-core";
import type { UIMessageChunk } from "ai";

import type { LocalEvent, LocalSessionSnapshot, LocalStream } from "../../contracts/bridge.generated";
import type { LocalJournal } from "./journal";

interface Segment {
  id: string;
  initialPage: LocalSessionSnapshot;
  stream: SessionUIStream;
  settings: ReturnType<LocalJournal["settings"]>;
  projection: ActiveStreamProjection;
  statusFrames: Map<string, UIMessageChunk>;
  nextIndex: number;
}

export type SegmentHandle = Readonly<Pick<Segment, "stream" | "settings" | "id">>;

// A segment can outlive a physical attempt while the Turn waits for input.
export class StreamSegmentRegistry {
  private readonly segments = new Map<string, Segment>();
  constructor(
    private readonly journal: LocalJournal,
    private readonly emit: (event: LocalEvent) => void,
  ) {}

  acquire(snapshot: LocalSessionSnapshot): SegmentHandle {
    const current = this.segments.get(snapshot.id);
    if (current && current.initialPage.turnId === snapshot.turnId) return current;
    if (current) this.finish(snapshot.id);
    return this.create({ ...snapshot });
  }
  stream(id: string) {
    return this.segments.get(id)?.stream;
  }

  finish(sessionId: string) {
    const segment = this.segments.get(sessionId);
    if (!segment) return;
    this.segments.delete(sessionId);
    this.emit({ type: "stream", sessionId, segmentId: segment.id, index: segment.nextIndex, chunk: null });
  }

  close() {
    this.segments.clear();
  }

  private create(initialPage: LocalSessionSnapshot): Segment {
    const { id: sessionId, turnId, workspace } = initialPage;
    if (!turnId) throw new Error("Local segment has no Turn");
    const last = initialPage.messages.at(-1);
    if (last?.role === "assistant" && last.id === turnId)
      initialPage = { ...initialPage, messages: initialPage.messages.slice(0, -1) };
    const settings = this.journal.settings(sessionId);
    const segment: Segment = {
      id: randomUUID(),
      initialPage,
      settings,
      projection: new ActiveStreamProjection(),
      nextIndex: 0,
      statusFrames: new Map(),
      stream: new SessionUIStream({
        sessionId,
        turnId,
        initialModel: { providerId: settings.providerId, model: settings.model },
        keepOpenWhileWaiting: true,
        localWorkspaceRoot: workspace,
        providerForRevision: (revision) => this.journal.settings(sessionId, revision).providerId,
        resolveUserFileUrl: (part) => (part.ref ? pathToFileURL(part.ref).href : undefined),
        write: (chunk) => {
          if (this.segments.get(sessionId) === segment) this.write(sessionId, chunk);
        },
      }),
    };
    this.segments.set(sessionId, segment);
    return segment;
  }

  write(sessionId: string, chunk: UIMessageChunk, statusKey?: string) {
    const segment = this.segments.get(sessionId);
    if (!segment) return;
    segment.projection.apply(chunk);
    if (statusKey) {
      // Reconnect also restores the current transient indicators, in emission order.
      segment.statusFrames.delete(statusKey);
      segment.statusFrames.set(statusKey, chunk);
    }
    const index = segment.nextIndex++;
    this.emit({
      type: "stream",
      sessionId,
      segmentId: segment.id,
      index,
      chunk,
    });
  }
  publishSettings(id: string, settings: ReturnType<LocalJournal["settings"]>) {
    const segment = this.segments.get(id);
    if (!segment) return;
    segment.settings = settings;
    this.write(
      id,
      SessionUIStream.settingsChunk({ ...settings, reasoningEffort: settings.reasoningEffort ?? "none" }, "next-step"),
    );
  }
  open(sessionSnapshot: LocalSessionSnapshot): LocalStream {
    const { id } = sessionSnapshot;
    let segment = this.segments.get(id);
    if (!segment && sessionSnapshot.status === "waiting") {
      segment = this.create(sessionSnapshot);
      try {
        segment.stream.attach(this.journal.loadProjection(id), sessionSnapshot.turnId!);
      } catch (error) {
        this.segments.delete(id);
        throw error;
      }
    }
    return {
      sessionSnapshot: segment
        ? {
            ...sessionSnapshot,
            messages: segment.initialPage.messages,
            branches: segment.initialPage.branches,
            historyCursor: segment.initialPage.historyCursor,
          }
        : sessionSnapshot,
      segment: segment
        ? {
            id: segment.id,
            chunks: [...segment.projection.snapshot(), ...segment.statusFrames.values()],
            nextIndex: segment.nextIndex,
          }
        : null,
    };
  }
}
