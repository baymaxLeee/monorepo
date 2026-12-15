import type { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import {
  turnInputs,
  turnNotice,
  projectRuntimeUserParts,
  projectSessionInteractionBindings,
  projectSessionUIMessages,
  type SessionView,
  type CreateRuntimeSessionInput,
} from "@repo/runtime-core";

import type {
  LocalClientCapabilities,
  LocalContextUsage,
  LocalPendingInput,
  LocalPluginActivation,
  LocalSessionSnapshot,
  LocalSessionPage,
  SessionListQuery,
} from "../../contracts/bridge.generated";
import type { InferenceConfig } from "../../contracts/inference.generated";
import type { LocalJournal } from "./journal.js";

export interface HostSession {
  id: string;
  title: string;
  workspace: string;
  pluginActivations: LocalPluginActivation[];
  clientCapabilities?: LocalClientCapabilities;
  contextUsage: LocalContextUsage | null;
  updatedAt: string;
}

export interface DraftSession extends HostSession {
  modelConfig?: InferenceConfig;
}

function json<T>(value: unknown): T {
  return JSON.parse(String(value)) as T;
}

export function projectPendingInputs(view: SessionView, turnId: string | undefined): LocalPendingInput[] {
  if (!turnId) return [];
  return turnInputs(view, turnId)
    .filter(({ state }) => state !== "delivered")
    .map(({ delivery, mode, state }) => ({
      id: delivery.deliveryId,
      turnId,
      mode,
      state,
      reason: delivery.reason,
      text: delivery.parts?.map((part) => (part.kind === "text" ? part.text : "")).join("\n") ?? "",
      parts: projectRuntimeUserParts(delivery.parts ?? [], {
        resolveUserFileUrl: (part) => (part.ref ? pathToFileURL(part.ref).href : undefined),
      }) as never,
    }));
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

function historyBranches(view: SessionView): LocalSessionSnapshot["branches"] {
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
  const groups: LocalSessionSnapshot["branches"] = [];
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

/** Read projection plus local project metadata. It never writes Runtime semantic state. */
export class LocalSessionStore {
  private readonly host: DatabaseSync;

  constructor(private readonly journal: LocalJournal) {
    this.host = journal.db;
    this.host.exec(`
      CREATE TABLE IF NOT EXISTS host_sessions (
        session_id TEXT PRIMARY KEY, title TEXT NOT NULL, workspace TEXT NOT NULL,
        plugin_activations_json TEXT NOT NULL CHECK(json_valid(plugin_activations_json)),
        client_capabilities_json TEXT CHECK(client_capabilities_json IS NULL OR json_valid(client_capabilities_json)),
        context_usage_json TEXT CHECK(context_usage_json IS NULL OR json_valid(context_usage_json)),
        updated_at TEXT NOT NULL
      );`);
    this.host.exec(`
      CREATE TABLE IF NOT EXISTS host_feedback(
        session_id TEXT NOT NULL REFERENCES host_sessions(session_id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL,
        rating TEXT NOT NULL CHECK(rating IN ('up','down')),
        PRIMARY KEY(session_id,turn_id)
      );
      CREATE TEMP VIEW interactive_sessions AS
      SELECT h.*, s.title AS runtime_title FROM host_sessions h JOIN sessions s ON s.id=h.session_id
      WHERE NOT EXISTS (SELECT 1 FROM session_child_sessions c WHERE c.id=h.session_id)`);
  }

  listFeedback(id: string) {
    const rows = this.host.prepare("SELECT turn_id,rating FROM host_feedback WHERE session_id=?").all(id);
    return { ratings: Object.fromEntries(rows.map((row) => [String(row.turn_id), row.rating as "up" | "down"])) };
  }
  setFeedback(id: string, turnId: string, rating: "up" | "down" | null) {
    if (rating === null)
      this.host.prepare("DELETE FROM host_feedback WHERE session_id=? AND turn_id=?").run(id, turnId);
    else
      this.host
        .prepare(
          "INSERT INTO host_feedback(session_id,turn_id,rating) VALUES(?,?,?) ON CONFLICT(session_id,turn_id) DO UPDATE SET rating=excluded.rating",
        )
        .run(id, turnId, rating);
  }
  defer(input: DraftSession & { settings: CreateRuntimeSessionInput["settings"] }) {
    const { settings, ...draft } = input;
    this.journal.deferSession({ sessionId: draft.id, settings, createdAt: draft.updatedAt }, draft, () =>
      this.insert(draft),
    );
  }

  create(input: HostSession & { settings: CreateRuntimeSessionInput["settings"] }): void {
    this.journal.createSession({ sessionId: input.id, settings: input.settings, createdAt: input.updatedAt }, () =>
      this.insert(input),
    );
  }

  private insert(input: HostSession) {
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
    const draft = this.journal.draft(id);
    if (draft) {
      Object.assign(draft, patch);
      return;
    }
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

  sessionDetails(id: string, view: SessionView) {
    const host = this.hostSession(id);
    const title = host.title === "本地会话" ? (view.session.title?.text ?? host.title) : host.title;
    return { ...host, title };
  }

  snapshot(id: string, view = this.journal.loadProjection(id).view): LocalSessionSnapshot {
    const host = this.sessionDetails(id, view);
    const settings = this.journal.settings(id);
    const allTurns = Object.values(view.turns).sort((a, b) => a.introducedAt - b.introducedAt);
    const turns = selectedTurns(view);
    const messages = projectSessionUIMessages(view, {
      localWorkspaceRoot: host.workspace,
      providerForRevision: (revision) => this.journal.settings(id, revision).providerId,
      resolveUserFileUrl: (part) => (part.ref ? pathToFileURL(part.ref).href : undefined),
    });
    const active = allTurns.findLast((turn) => turn.status === "running");
    const latest = turns.at(-1);
    const notice = latest && turnNotice(latest);
    const waiting =
      active && Object.values(view.interactions).some((entry) => entry.status === "open" && "callId" in entry.subject);
    const status: LocalSessionSnapshot["status"] = active
      ? waiting
        ? "waiting"
        : "running"
      : latest?.outcome === "cancelled"
        ? "cancelled"
        : notice?.level === "error"
          ? "error"
          : "idle";
    const projectedTurnId = active?.turnId ?? latest?.turnId;
    return {
      id,
      mode: "local",
      title: host.title,
      workspace: host.workspace,
      providerId: settings.providerId,
      model: settings.model,
      reasoningEffort: (settings.reasoningEffort ?? "none") as LocalSessionSnapshot["reasoningEffort"],
      authorizationMode: settings.authorizationMode,
      pluginActivations: host.pluginActivations,
      clientCapabilities: host.clientCapabilities,
      status,
      turnId: active?.turnId ?? latest?.turnId ?? null,
      error: notice?.level === "error" ? notice.message : null,
      updatedAt: host.updatedAt,
      pendingInputs: projectPendingInputs(view, projectedTurnId),
      contextUsage: host.contextUsage,
      messages,
      interactionBindings: projectSessionInteractionBindings(id, view),
      branches: historyBranches(view),
      historyCursor: null,
    };
  }

  sessionEntries(): { id: string; deleted: boolean }[] {
    return this.host
      .prepare(
        "SELECT h.session_id, s.id IS NULL AS deleted FROM host_sessions h LEFT JOIN sessions s ON s.id=h.session_id",
      )
      .all()
      .map((row) => ({ id: String(row.session_id), deleted: Boolean(row.deleted) }));
  }

  isInteractive(id: string): boolean {
    return this.host.prepare("SELECT 1 FROM interactive_sessions WHERE session_id=?").get(id) !== undefined;
  }

  list(query: SessionListQuery = {}): LocalSessionPage {
    const rows = this.host
      .prepare(`SELECT session_id,CASE WHEN title='本地会话' THEN coalesce(runtime_title,title) ELSE title END AS title,
        workspace,updated_at FROM interactive_sessions
      WHERE ($workspace IS NULL OR workspace=$workspace)
        AND ($updated IS NULL OR (updated_at,session_id)<($updated,$id))
      ORDER BY updated_at DESC,session_id DESC LIMIT 51`)
      .all({
        workspace: query.workspace ?? null,
        updated: query.cursor?.updatedAt ?? null,
        id: query.cursor?.id ?? null,
      });
    const items = rows.slice(0, 50).map((row) => ({
      id: String(row.session_id),
      title: String(row.title),
      workspace: String(row.workspace),
      updatedAt: String(row.updated_at),
    }));
    const last = items.at(-1);
    return {
      items,
      nextCursor: rows.length > items.length && last ? { updatedAt: last.updatedAt, id: last.id } : null,
    };
  }

  projects(): string[] {
    return this.host
      .prepare("SELECT workspace FROM interactive_sessions GROUP BY workspace ORDER BY MAX(updated_at) DESC,workspace")
      .all()
      .map((row) => String(row.workspace));
  }

  workspaceSessionIds(workspace: string): string[] {
    return this.host
      .prepare("SELECT session_id FROM interactive_sessions WHERE workspace=?")
      .all(workspace)
      .map((row) => String(row.session_id));
  }

  removeMetadata(id: string): void {
    this.host.prepare("DELETE FROM host_sessions WHERE session_id=?").run(id);
  }

  private hostSession(id: string): HostSession {
    const draft = this.journal.draft(id);
    if (draft) return draft;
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
