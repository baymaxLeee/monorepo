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
  | { type: "file"; mediaType: string; filename?: string; url: string };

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

export interface LocalInteractionBinding {
  assistantMessageId: string;
  toolCallId: string;
  interactionId: string;
  subjectRevision: number;
  idempotencyKey: string;
  status: "open" | "settled";
  approvalOptions?: { acceptOptionId: string; declineOptionId: string };
}

export type LocalJsonValue = null | boolean | number | string | LocalJsonValue[] | { [key: string]: LocalJsonValue };

export interface LocalInteractionResponseCommand {
  interactionId: string;
  subjectRevision: number;
  idempotencyKey: string;
  value: { optionId?: string; text?: string; data?: LocalJsonValue };
}

export type LocalThreadSummary = Pick<LocalThread, "id" | "title" | "workspace" | "updatedAt">;
export interface ThreadListQuery {
  workspace?: string;
  cursor?: { updatedAt: string; id: string };
}
export interface LocalThreadPage {
  items: LocalThreadSummary[];
  nextCursor: NonNullable<ThreadListQuery["cursor"]> | null;
}
export interface LocalThread {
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
  | { kind: "binary"; contentBase64: string; hash: string; mediaType: string };
export interface LocalDirectoryEntry {
  name: string;
  directory: boolean;
  symlink: boolean;
}
export interface LocalStream {
  thread: LocalThread;
  segment: { id: string; chunks: UIMessageChunk[]; nextIndex: number } | null;
}
export type LocalThreadState = Omit<LocalThread, "messages" | "branches" | "historyCursor">;

export type DesktopEvent =
  | { type: "stream"; threadId: string; segmentId: string; index: number; chunk: UIMessageChunk | null }
  | { type: "thread"; thread: LocalThreadState }
  | { type: "files"; threadId: string; paths: string[] }
  | { type: "runtime-ready" }
  | { type: "runtime-error"; message: string };

// Only these capabilities cross preload. No arbitrary channel, path grant,
// process spawn, fetch URL or provider credential is exposed to page code.
export interface DesktopBridge {
  readonly version: 12;
  info(): Promise<{ platform: string; localAvailable: boolean; origin: string }>;
  bindSession(accessToken: string, expiresAt: string): Promise<void>;
  clearSession(): Promise<void>;
  refreshSession(): Promise<unknown>;
  listLocalPlugins(): Promise<InstalledLocalPlugin[]>;
  importLocalPlugin(): Promise<InstalledLocalPlugin | null>;
  listThreads(query?: ThreadListQuery): Promise<LocalThreadPage>;
  listProjects(): Promise<string[]>;
  selectWorkspace(): Promise<string | null>;
  createThread(
    workspace: string,
    providerId: string,
    reasoningEffort: LocalReasoningEffort,
    authorizationMode: LocalAuthorizationMode,
    pluginActivations: LocalPluginActivation[],
  ): Promise<LocalThread>;
  referenceFile(id: string, file: File): Promise<string>;
  getFeedbackTarget(
    id: string,
    target: string,
  ): Promise<{ turn_id: string | null; provider_id: string | null; model: string | null }>;
  getThread(id: string, cursor?: string): Promise<LocalThread>;
  forkThread(id: string, target: string): Promise<string>;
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
  submitInteractionResponse(id: string, command: LocalInteractionResponseCommand): Promise<string | null>;
  submitRunInput(
    id: string,
    expectedTurnId: string,
    parts: LocalUserMessagePart[],
    messageId: string,
    mode: "follow-up" | "next-turn",
  ): Promise<{ admission: "accepted" | "duplicate"; turnId: string }>;
  setAuthorizationMode(id: string, authorizationMode: LocalAuthorizationMode): Promise<void>;
  setModelBinding(id: string, providerId: string, reasoningEffort: LocalReasoningEffort): Promise<void>;
  stop(id: string): Promise<void>;
  removeThread(id: string): Promise<boolean>;
  listFiles(id: string, path: string): Promise<LocalDirectoryEntry[]>;
  readFile(id: string, path: string): Promise<LocalFile>;
  writeFile(id: string, path: string, content: string, expectedHash: string | null): Promise<{ hash: string }>;
  subscribe(listener: (event: DesktopEvent) => void): () => void;
}
