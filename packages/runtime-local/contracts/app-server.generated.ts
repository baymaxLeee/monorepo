// Generated from schemas/desktop/app-server.ts by just sync. Do not edit.
import { z } from "zod";

// Private local socket. A connection has exactly one authenticated platform scope.
// Bump on incompatible method or payload changes, independently of client releases.
export const localProtocol = 4;
export type LocalAuthFailure = "rejected" | "transient";
export const localInitialize = z.strictObject({
  version: z.literal(localProtocol),
  origin: z.string().url(),
  accessToken: z.string().min(1).max(16384),
  expiresAt: z.iso.datetime({ offset: true }),
});
export const localRequest = z.strictObject({
  id: z.uuid(),
  method: z.enum([
    "initialize",
    "authorize",
    "disconnect",
    "list",
    "projects",
    "listLocalPlugins",
    "importLocalPlugin",
    "grantWorkspace",
    "create",
    "workspaceFilePath",
    "importAttachment",
    "callAppTool",
    "cancelAppCall",
    "openStream",
    "get",
    "openDelegatedTaskStream",
    "closeDelegatedTaskStream",
    "listFeedback",
    "setFeedback",
    "forkSession",
    "changeHistory",
    "send",
    "submitInteractionResponse",
    "submitRunInput",
    "setAuthorizationMode",
    "setModelBinding",
    "stop",
    "discardEmpty",
    "remove",
    "listFiles",
    "readFile",
    "writeFile",
  ]),
  params: z.unknown().optional(),
});
export type LocalMethod = z.infer<typeof localRequest>["method"];
export type LocalInitialize = z.infer<typeof localInitialize>;
export const stopLocalTurn = z.strictObject({ id: z.uuid(), expectedTurnId: z.string().min(1).max(128) });
