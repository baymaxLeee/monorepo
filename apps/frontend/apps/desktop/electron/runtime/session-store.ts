import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  turnInputs,
  projectRuntimeUserParts,
  projectSessionInteractionBindings,
  projectSessionUIMessages,
  type SessionView,
} from "@repo/agent-runtime";

import type {
  LocalClientCapabilities,
  LocalContextUsage,
  LocalPendingInput,
  LocalPluginActivation,
  LocalThread,
  LocalThreadPage,
  ThreadListQuery,
} from "../../contracts/bridge.generated";
import type { LocalJournal } from "./journal.js";

const HOST_DATABASE = "desktop-host.sqlite";

interface HostSession {
  id: string;
  title: string;
  workspace: string;
  pluginActivations: LocalPluginActivation[];
  clientCapabilities?: LocalClientCapabilities;
  contextUsage: LocalContextUsage | null;
  updatedAt: string;
}

function json<T>(value: unknown): T {
  return JSON.parse(String(value)) as T;
}

function selectedTurns(view: SessionView) {
  const leaf = view.selection === undefined ? view.session.latestTurnId : view.selection?.turnId;
  const path: SessionView["turns"][string][] = [];
  const seen = new Set<string>();
  let turnId = leaf;
  while (turnId && !seen.has(turnId)) {
    seen.add(turnId);
    const turn = view.turns[turnId];
    if (!turn) break;
    path.push(turn);
    turnId = turn.follows ?? undefined;
  }
  return path.reverse();
}

function initialDelivery(view: SessionView, turn: SessionView["turns"][string]) {
  if (!("deliveryId" in turn.cause)) return undefined;
  return view.deliveries[turn.cause.deliveryId];
}

function historyBranches(view: SessionView): LocalThread["branches"] {
  const selectedLeaf = view.selection === undefined ? view.session.latestTurnId : view.selection?.turnId;
  const turns = Object.values(view.turns).filter((turn) => turn.status === "settled");
  const regenerations = new Map<string, typeof turns>();
  for (const turn of turns) {
    const delivery = initialDelivery(view, turn);
    const control = delivery?.source && "control" in delivery.source ? delivery.source.control : undefined;
    const target = control?.startsWith("regenerate:") ? control.slice("regenerate:".length) : undefined;
    if (!target || !view.turns[target]) continue;
    const candidates = regenerations.get(target) ?? [];
    candidates.push(turn);
    regenerations.set(target, candidates);
  }
  const selectedCandidate = (base: (typeof turns)[number]) => {
    const candidates = [base, ...(regenerations.get(base.turnId) ?? [])];
    return candidates.find((candidate) => candidate.turnId === selectedLeaf) ?? candidates.at(-1)!;
  };
  const groups: LocalThread["branches"] = [];
  const bases = turns.filter((turn) => {
    const delivery = initialDelivery(view, turn);
    return !(delivery?.source && "control" in delivery.source && delivery.source.control.startsWith("regenerate:"));
  });
  const byParent = new Map<string | null, typeof bases>();
  for (const turn of bases) {
    const siblings = byParent.get(turn.follows) ?? [];
    siblings.push(turn);
    byParent.set(turn.follows, siblings);
  }
  for (const [parent, siblings] of byParent) {
    if (siblings.length < 2) continue;
    const candidates = siblings.flatMap((base) => {
      const delivery = initialDelivery(view, base);
      return delivery
        ? [
            {
              message_id: delivery.deliveryId,
              leaf_message_id: selectedCandidate(base).turnId,
              role: "user" as const,
              created_at: delivery.startedAt,
            },
          ]
        : [];
    });
    const selected = siblings.find((base) =>
      [base, ...(regenerations.get(base.turnId) ?? [])].some((candidate) => candidate.turnId === selectedLeaf),
    );
    const selectedDelivery = selected && initialDelivery(view, selected);
    if (candidates.length > 1 && selectedDelivery) {
      groups.push({ parent_message_id: parent, selected_message_id: selectedDelivery.deliveryId, candidates });
    }
  }
  for (const base of bases) {
    const candidates = [base, ...(regenerations.get(base.turnId) ?? [])];
    if (candidates.length < 2) continue;
    const delivery = initialDelivery(view, base);
    if (!delivery) continue;
    groups.push({
      parent_message_id: delivery.deliveryId,
      selected_message_id: selectedCandidate(base).turnId,
      candidates: candidates.map((candidate) => ({
        message_id: candidate.turnId,
        leaf_message_id: candidate.turnId,
        role: "assistant" as const,
        created_at: candidate.startedAt,
      })),
    });
  }
  return groups;
}

/** Read projection plus Desktop-only metadata. It never writes Runtime semantic state. */
export class DesktopSessionStore {
  private readonly host: DatabaseSync;

  constructor(
    directory: string,
    private readonly journal: LocalJournal,
  ) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.host = new DatabaseSync(join(directory, HOST_DATABASE));
    this.host.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS host_sessions (
        session_id TEXT PRIMARY KEY, title TEXT NOT NULL, workspace TEXT NOT NULL,
        plugin_activations_json TEXT NOT NULL CHECK(json_valid(plugin_activations_json)),
        client_capabilities_json TEXT CHECK(client_capabilities_json IS NULL OR json_valid(client_capabilities_json)),
        context_usage_json TEXT CHECK(context_usage_json IS NULL OR json_valid(context_usage_json)),
        updated_at TEXT NOT NULL
      );`);
  }

  create(input: HostSession): void {
    this.host
      .prepare(`INSERT INTO host_sessions
      (session_id,title,workspace,plugin_activations_json,client_capabilities_json,context_usage_json,updated_at)
      VALUES(?,?,?,?,?,?,?)`)
      .run(
        input.id,
        input.title,
        input.workspace,
        JSON.stringify(input.pluginActivations),
        input.clientCapabilities ? JSON.stringify(input.clientCapabilities) : null,
        input.contextUsage ? JSON.stringify(input.contextUsage) : null,
        input.updatedAt,
      );
  }

  has(id: string): boolean {
    return this.host.prepare("SELECT 1 FROM host_sessions WHERE session_id=?").get(id) !== undefined;
  }

  update(id: string, patch: Partial<Omit<HostSession, "id">>): void {
    const current = this.hostSession(id);
    const next = { ...current, ...patch, id };
    this.host
      .prepare(
        `UPDATE host_sessions SET title=?,workspace=?,plugin_activations_json=?,client_capabilities_json=?,context_usage_json=?,updated_at=? WHERE session_id=?`,
      )
      .run(
        next.title,
        next.workspace,
        JSON.stringify(next.pluginActivations),
        next.clientCapabilities ? JSON.stringify(next.clientCapabilities) : null,
        next.contextUsage ? JSON.stringify(next.contextUsage) : null,
        next.updatedAt,
        id,
      );
  }

  thread(id: string, view = this.journal.loadProjection(id).view): LocalThread {
    const host = this.hostSession(id);
    const settings = this.journal.settings(id);
    const allTurns = Object.values(view.turns).sort((a, b) => a.introducedAt - b.introducedAt);
    const turns = selectedTurns(view);
    const messages = projectSessionUIMessages(view, {
      providerForRevision: (revision) => this.journal.settings(id, revision).providerId,
    });
    const active = allTurns.findLast((turn) => turn.status === "running");
    const latest = turns.at(-1);
    const waiting =
      active && Object.values(view.interactions).some((entry) => entry.status === "open" && "callId" in entry.subject);
    const status: LocalThread["status"] = active
      ? waiting
        ? "waiting"
        : "running"
      : latest?.outcome === "cancelled"
        ? "cancelled"
        : latest?.outcome === "failed"
          ? "error"
          : "idle";
    const projectedTurnId = active?.turnId ?? latest?.turnId;
    const pendingInputs: LocalPendingInput[] = projectedTurnId
      ? turnInputs(view, projectedTurnId)
          .filter(({ delivery }) => delivery.outcome !== "handled")
          .map(({ delivery, mode, state }) => ({
            id: delivery.deliveryId,
            turnId: projectedTurnId,
            mode,
            state,
            reason: delivery.reason,
            text: delivery.parts?.map((part) => (part.kind === "text" ? part.text : "")).join("\n") ?? "",
            parts: projectRuntimeUserParts(delivery.parts ?? []) as never,
          }))
      : [];
    return {
      id,
      mode: "local",
      title: host.title,
      workspace: host.workspace,
      providerId: settings.providerId,
      reasoningEffort: (settings.reasoningEffort ?? "none") as LocalThread["reasoningEffort"],
      authorizationMode: settings.authorizationMode,
      pluginActivations: host.pluginActivations,
      clientCapabilities: host.clientCapabilities,
      status,
      turnId: active?.turnId ?? latest?.turnId ?? null,
      error: latest?.error?.message ?? null,
      updatedAt: host.updatedAt,
      pendingInputs,
      contextUsage: host.contextUsage,
      messages,
      interactionBindings: projectSessionInteractionBindings(id, view),
      branches: historyBranches(view),
      historyCursor: null,
    };
  }

  sessionIds(): string[] {
    return this.host
      .prepare("SELECT session_id FROM host_sessions")
      .all()
      .map((row) => String(row.session_id));
  }

  list(query: ThreadListQuery = {}): LocalThreadPage {
    const values = this.host
      .prepare("SELECT session_id FROM host_sessions ORDER BY updated_at DESC,session_id DESC")
      .all()
      .map((row) => this.thread(String(row.session_id)))
      .filter((thread) => !query.workspace || thread.workspace === query.workspace)
      .filter(
        (thread) =>
          !query.cursor ||
          thread.updatedAt < query.cursor.updatedAt ||
          (thread.updatedAt === query.cursor.updatedAt && thread.id < query.cursor.id),
      );
    const items = values
      .slice(0, 50)
      .map(({ id, title, workspace, updatedAt }) => ({ id, title, workspace, updatedAt }));
    const last = items.at(-1);
    return {
      items,
      nextCursor: values.length > items.length && last ? { updatedAt: last.updatedAt, id: last.id } : null,
    };
  }

  projects(): string[] {
    return [
      ...new Set(
        this.host
          .prepare("SELECT workspace FROM host_sessions ORDER BY updated_at DESC")
          .all()
          .map((row) => String(row.workspace)),
      ),
    ];
  }
  workspaceSessionIds(workspace: string): string[] {
    return this.host
      .prepare("SELECT session_id FROM host_sessions WHERE workspace=?")
      .all(workspace)
      .map((row) => String(row.session_id));
  }
  remove(id: string): void {
    this.host.prepare("DELETE FROM host_sessions WHERE session_id=?").run(id);
    this.journal.deleteSession(id);
  }
  close(): void {
    this.host.close();
  }

  private hostSession(id: string): HostSession {
    const row = this.host.prepare("SELECT * FROM host_sessions WHERE session_id=?").get(id);
    if (!row) throw new Error("本地会话不存在");
    return {
      id,
      title: String(row.title),
      workspace: String(row.workspace),
      pluginActivations: json(row.plugin_activations_json),
      clientCapabilities: row.client_capabilities_json == null ? undefined : json(row.client_capabilities_json),
      contextUsage: row.context_usage_json == null ? null : json(row.context_usage_json),
      updatedAt: String(row.updated_at),
    };
  }
}
