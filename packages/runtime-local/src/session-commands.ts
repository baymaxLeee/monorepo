import { z } from "zod";

import { stopLocalTurn, type LocalMethod } from "../contracts/app-server.generated";
import { appToolCall, cancelAppCall } from "./local-app-call";
import {
  delegatedTaskStreamRequest,
  delegatedTaskStreamSubscription,
  historyRequest,
  interactionResponseRequest,
  messageReference,
  messageTargetRequest,
  parseLocalUserMessageParts,
} from "./local-user-message";
import { importAttachmentRequest, workspaceFileRequest } from "./runtime/attachments";
import type { LocalSessionManager } from "./runtime/session-manager";

type SessionMethod = Exclude<
  LocalMethod,
  "initialize" | "authorize" | "disconnect" | "listLocalPlugins" | "importLocalPlugin" | "grantWorkspace"
>;
const id = z.uuid();
const workspace = z.string().min(1).max(4096);
const authorizationMode = z.enum(["ask-for-approval", "risk-based-approval", "full-access"]);
const modelBinding = {
  providerId: z.string().min(1).max(32),
  reasoningEffort: z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]),
};
const file = z.strictObject({ id, path: z.string().max(4096) });
const parts = z.unknown().transform(parseLocalUserMessageParts);
export const pluginActivation = z.strictObject({
  pluginId: z
    .string()
    .min(3)
    .max(129)
    .regex(/^[a-z0-9._-]+@[a-z0-9._-]+$/),
  bindings: z
    .record(
      z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
      z
        .string()
        .min(1)
        .max(256)
        .refine((value) => !/[\u0000-\u001f\u007f]/u.test(value)),
    )
    .optional(),
});

function operation<P, R>(schema: z.ZodType<P>, handler: (runtime: LocalSessionManager, params: P) => R) {
  return { schema, execute: (runtime: LocalSessionManager, input: unknown) => handler(runtime, schema.parse(input)) };
}

// Socket admission and worker execution share the schema. The worker validates
// independently, including commands issued directly by the partition.
const commands = {
  list: operation(
    z.strictObject({
      workspace: workspace.optional(),
      cursor: z.strictObject({ updatedAt: z.iso.datetime(), id }).optional(),
    }),
    (runtime, input) => runtime.store.list(input),
  ),
  projects: operation(z.undefined(), (runtime) => runtime.store.projects()),
  create: operation(
    z.strictObject({
      workspace,
      ...modelBinding,
      authorizationMode,
      pluginActivations: z.array(pluginActivation.extend({ origin: z.literal("local").optional() })).max(16),
    }),
    (runtime, input) =>
      runtime.create(
        input.workspace,
        input.providerId,
        input.reasoningEffort,
        input.authorizationMode,
        input.pluginActivations,
      ),
  ),
  workspaceFilePath: operation(workspaceFileRequest, (runtime, input) =>
    runtime.workspaceFilePath(input.id, input.path),
  ),
  importAttachment: operation(importAttachmentRequest, (runtime, input) =>
    runtime.importAttachment(input.id, input.filename, input.bytes),
  ),
  callAppTool: operation(appToolCall, (runtime, input) =>
    runtime.callAppTool(input.id, input.requestId, input.toolCallId, input.name, input.args),
  ),
  cancelAppCall: operation(cancelAppCall, (runtime, input) => {
    runtime.cancelAppCall(input.id, input.requestId);
    return null;
  }),
  openStream: operation(id, (runtime, id) => runtime.openStream(id)),
  get: operation(z.strictObject({ id, cursor: z.string().min(1).max(128).optional() }), (runtime, input) =>
    runtime.store.snapshot(input.id),
  ),
  openDelegatedTaskStream: operation(delegatedTaskStreamRequest, (runtime, input) =>
    runtime.openDelegatedTaskStream(input.id, input.taskId, input.parentSessionId),
  ),
  closeDelegatedTaskStream: operation(delegatedTaskStreamSubscription, (runtime, id) => {
    runtime.closeDelegatedTaskStream(id);
    return null;
  }),
  listFeedback: operation(id, (runtime, id) => runtime.listFeedback(id)),
  setFeedback: operation(
    messageTargetRequest.extend({ rating: z.enum(["up", "down"]).nullable() }),
    (runtime, input) => {
      runtime.setFeedback(input.id, input.target, input.rating);
      return null;
    },
  ),
  forkSession: operation(messageTargetRequest, (runtime, input) => runtime.forkSession(input.id, input.target)),
  changeHistory: operation(historyRequest, async (runtime, input) => {
    await runtime.changeHistory(input.id, input.expectedLeaf, input.action, input.clientCapabilities);
    return null;
  }),
  send: operation(
    z.strictObject({
      id,
      messageId: id,
      parts,
      clientCapabilities: z.strictObject({ uiAgent: z.literal("ui-sdk").optional() }).optional(),
    }),
    (runtime, input) => runtime.send(input.id, input.parts, input.messageId, input.clientCapabilities),
  ),
  submitInteractionResponse: operation(interactionResponseRequest, (runtime, input) =>
    runtime.submitInteractionResponse(input.id, input.command),
  ),
  submitRunInput: operation(
    z.strictObject({
      id,
      expectedTurnId: messageReference,
      messageId: id,
      parts,
      mode: z.enum(["follow-up", "next-turn"]),
    }),
    (runtime, input) =>
      runtime.submitRunInput(input.id, input.expectedTurnId, input.parts, input.messageId, input.mode),
  ),
  setAuthorizationMode: operation(z.strictObject({ id, authorizationMode }), async (runtime, input) => {
    await runtime.setAuthorizationMode(input.id, input.authorizationMode);
    return null;
  }),
  setModelBinding: operation(z.strictObject({ id, ...modelBinding }), async (runtime, input) => {
    await runtime.setModelBinding(input.id, input.providerId, input.reasoningEffort);
    return null;
  }),
  stop: operation(stopLocalTurn, async (runtime, input) => {
    await runtime.stop(input.id, "user-cancelled", input.expectedTurnId);
    return null;
  }),
  discardEmpty: operation(id, (runtime, id) => runtime.discardEmpty(id)),
  remove: operation(id, async (runtime, id) => {
    await runtime.remove(id);
    return null;
  }),
  listFiles: operation(file, (runtime, input) => runtime.file(input.id, { operation: "list", path: input.path })),
  readFile: operation(file, (runtime, input) => runtime.file(input.id, { operation: "read", path: input.path })),
  writeFile: operation(
    file.extend({ content: z.string().max(2 * 1024 * 1024), expectedHash: z.string().max(64).nullable() }),
    (runtime, input) =>
      runtime.file(input.id, {
        operation: "write",
        path: input.path,
        content: input.content,
        expectedHash: input.expectedHash,
      }),
  ),
} satisfies Record<SessionMethod, object>;

export type SessionCommand<M extends SessionMethod = SessionMethod> = {
  [K in M]: { method: K; payload: z.output<(typeof commands)[K]["schema"]> };
}[M];
export type SessionResults = { [K in SessionMethod]: Awaited<ReturnType<(typeof commands)[K]["execute"]>> };

export function sessionCommand<M extends SessionMethod>(method: M, input: unknown): SessionCommand<M> {
  // The indexed lookup loses the relation between the key and its parsed payload.
  return { method, payload: commands[method].schema.parse(input) } as SessionCommand<M>;
}

export function executeSessionCommand(runtime: LocalSessionManager, command: SessionCommand) {
  if (!Object.hasOwn(commands, command.method)) throw new Error("未知本地能力");
  return commands[command.method].execute(runtime, command.payload);
}
