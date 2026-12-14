// Generated from schemas/desktop/bridge.ts by just sync. Do not edit.
import type { UIMessage, UIMessageChunk } from "ai";

export type LocalReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type LocalAuthorizationMode = "ask-for-approval" | "risk-based-approval" | "full-access";

export interface LocalClientCapabilities {
  uiAgent?: "ui-sdk";
}

export interface InstalledLocalPlugin {
  pluginId: string;
  displayName: string;
}

export interface LocalPluginActivation {
  origin?: "local";
  pluginId: string;
  bindings?: Record<string, string>;
}

export type LocalUserMessagePart =
  | { type: "text"; text: string }
  | { type: "file"; mediaType: string; filename?: string; ref: string };

export interface LocalPendingInput {
  id: string;
  turnId: string;
  text: string;
  parts?: LocalUserMessagePart[];
  mode: "follow-up" | "next-turn";
  state: "accepted" | "delivered" | "not_delivered";
  stepNumber?: number;
  reason?: string;
}

export type LocalContextUsageCategoryId = "system" | "tools" | "rules" | "skills" | "mcp" | "memory" | "conversation";

export interface LocalContextUsage {
  contextWindow: number;
  autoCompactAt: number;
  usedTokens: number;
  estimated: boolean;
  compacted: boolean;
  categories: Array<{ id: LocalContextUsageCategoryId; tokens: number }>;
}

export interface LocalInteractionRequest {
  kind: "approval" | "network-approval" | "permission-grant" | "question" | "client-result" | "sign-in" | "budget";
  prompt: string;
  title?: string;
  options?: ReadonlyArray<{
    id: string;
    label: string;
    description?: string;
    style?: "primary" | "danger" | "default";
  }>;
  allowFreeform?: boolean;
  display?: "confirmation" | "select" | "text";
  initialOptionId?: string;
  link?: { url: string; label?: string };
  signIn?: {
    name: string;
    displayName?: string;
    url?: string;
    userCode?: string;
    expiresAt?: string;
    instructions?: string;
    callbackUrl?: string;
    grant?: string;
    principal?: { type: string; id?: string; issuer?: string };
    waitsOn?: string;
  };
}

export interface LocalInteractionBinding {
  sourceSessionId: string;
  assistantMessageId: string;
  toolCallId: string;
  interactionId: string;
  subjectRevision: number;
  idempotencyKey: string;
  status: "open" | "settled";
  request: LocalInteractionRequest;
  approvalOptions?: { acceptOptionId: string; declineOptionId: string; sessionOptionId?: string };
}

export type LocalJsonValue = null | boolean | number | string | LocalJsonValue[] | { [key: string]: LocalJsonValue };

export interface LocalInteractionResponseCommand {
  sourceSessionId: string;
  interactionId: string;
  subjectRevision: number;
  idempotencyKey: string;
  value: { optionId?: string; text?: string; data?: LocalJsonValue };
}

export type LocalSessionSummary = Pick<LocalSessionSnapshot, "id" | "title" | "workspace" | "updatedAt">;
export interface SessionListQuery {
  workspace?: string;
  cursor?: { updatedAt: string; id: string };
}
export interface LocalSessionPage {
  items: LocalSessionSummary[];
  nextCursor: NonNullable<SessionListQuery["cursor"]> | null;
}
export interface LocalSessionSnapshot {
  historyCursor: string | null;
  branches: Array<{
    parent_message_id: string | null;
    selected_message_id: string;
    candidates: Array<{ message_id: string; leaf_message_id: string; role: UIMessage["role"]; created_at: string }>;
  }>;
  id: string;
  mode: "local";
  title: string;
  workspace: string;
  providerId: string;
  reasoningEffort: LocalReasoningEffort;
  authorizationMode: LocalAuthorizationMode;
  pluginActivations: LocalPluginActivation[];
  clientCapabilities?: LocalClientCapabilities;
  status: "idle" | "running" | "waiting" | "interrupted" | "cancelled" | "error";
  turnId: string | null;
  error: string | null;
  updatedAt: string;
  pendingInputs: LocalPendingInput[];
  contextUsage: LocalContextUsage | null;
  interactionBindings: LocalInteractionBinding[];
  messages: UIMessage[];
}
export type LocalFile =
  | { kind: "text"; content: string; hash: string; mediaType: string }
  | { kind: "binary"; previewUrl: string; mediaType: string };
export interface LocalDirectoryEntry {
  name: string;
  directory: boolean;
  symlink: boolean;
}
export interface LocalStream {
  sessionSnapshot: LocalSessionSnapshot;
  segment: { id: string; chunks: UIMessageChunk[]; nextIndex: number } | null;
}
export interface DelegatedTaskStreamFrame {
  readonly childSessionId: string;
  readonly cursor: number;
  readonly status: "working" | "idle" | "ended";
  readonly latestTurnOutcome?: "completed" | "failed" | "cancelled";
  readonly messages: UIMessage[];
  readonly interactionBindings: LocalInteractionBinding[];
}
export interface LocalDelegatedTaskStream {
  subscriptionId: string;
  frame: DelegatedTaskStreamFrame;
}
export type LocalSessionState = Omit<
  LocalSessionSnapshot,
  "messages" | "branches" | "historyCursor" | "interactionBindings"
>;

export type LocalEvent =
  | { type: "session-changed"; sessionId: string }
  | { type: "session-removed"; sessionId: string }
  | { type: "stream"; sessionId: string; segmentId: string; index: number; chunk: UIMessageChunk | null }
  | { type: "delegated-task-stream"; subscriptionId: string; frame: DelegatedTaskStreamFrame | null }
  | { type: "session-updated"; sessionSnapshot: LocalSessionState }
  | { type: "files"; sessionId: string; paths: string[] }
  | { type: "runtime-ready" }
  | { type: "runtime-error"; message: string };

export interface LocalSessionCommands {
  openDelegatedTaskStream(
    sessionId: string,
    taskId: string,
    parentSessionId?: string,
  ): Promise<LocalDelegatedTaskStream>;
  closeDelegatedTaskStream(subscriptionId: string): Promise<void>;
  getFeedbackTarget(
    id: string,
    target: string,
  ): Promise<{ turn_id: string | null; provider_id: string | null; model: string | null }>;
  getSession(id: string, cursor?: string): Promise<LocalSessionSnapshot>;
  forkSession(id: string, target: string): Promise<string>;
  changeHistory(
    id: string,
    expectedLeaf: string,
    action:
      | { type: "edit"; target: string; parts: LocalUserMessagePart[] }
      | { type: "regenerate" | "select"; target: string },
    clientCapabilities?: LocalClientCapabilities,
  ): Promise<void>;
  callAppTool(
    id: string,
    requestId: string,
    toolCallId: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<unknown>;
  cancelAppCall(id: string, requestId: string): Promise<void>;
  openStream(id: string): Promise<LocalStream>;
  send(
    id: string,
    parts: LocalUserMessagePart[],
    messageId: string,
    clientCapabilities?: LocalClientCapabilities,
  ): Promise<string>;
  submitInteractionResponse(rootSessionId: string, command: LocalInteractionResponseCommand): Promise<string | null>;
  submitRunInput(
    id: string,
    expectedTurnId: string,
    parts: LocalUserMessagePart[],
    messageId: string,
    mode: "follow-up" | "next-turn",
  ): Promise<{ admission: "accepted" | "duplicate"; turnId: string }>;
  setAuthorizationMode(id: string, authorizationMode: LocalAuthorizationMode): Promise<void>;
  setModelBinding(id: string, providerId: string, reasoningEffort: LocalReasoningEffort): Promise<void>;
  stop(id: string, expectedTurnId: string): Promise<void>;
}

export const desktopBridgeVersion = 18;

export type DesktopRefreshResult = { status: "ok"; session: unknown } | { status: "transient" | "signed-out" };

// Only these capabilities cross preload. No arbitrary channel, path grant,
// process spawn, fetch URL or provider credential is exposed to page code.
export interface DesktopBridge extends LocalSessionCommands {
  readonly version: typeof desktopBridgeVersion;
  info(): Promise<{ platform: string; localAvailable: boolean; origin: string }>;
  login(): Promise<unknown>;
  cancelLogin(): Promise<void>;
  logout(): Promise<void>;
  switchWorkspace(workspaceId: string): Promise<unknown>;
  discardEmpty(id: string): Promise<boolean>;
  refreshSession(rejectedToken?: string): Promise<DesktopRefreshResult>;
  listLocalPlugins(): Promise<InstalledLocalPlugin[]>;
  importLocalPlugin(): Promise<InstalledLocalPlugin | null>;
  listSessions(query?: SessionListQuery): Promise<LocalSessionPage>;
  listProjects(): Promise<string[]>;
  selectWorkspace(): Promise<string | null>;
  createSession(
    workspace: string,
    providerId: string,
    reasoningEffort: LocalReasoningEffort,
    authorizationMode: LocalAuthorizationMode,
    pluginActivations: LocalPluginActivation[],
  ): Promise<LocalSessionSnapshot>;
  referenceFile(id: string, file: File): Promise<string>;
  removeSession(id: string): Promise<boolean>;
  listFiles(id: string, path: string): Promise<LocalDirectoryEntry[]>;
  readFile(id: string, path: string): Promise<LocalFile>;
  writeFile(id: string, path: string, content: string, expectedHash: string | null): Promise<{ hash: string }>;
  subscribe(listener: (event: LocalEvent) => void): () => void;
}
