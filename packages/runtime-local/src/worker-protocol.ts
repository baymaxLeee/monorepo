import type { RemoteMediaRequest } from "@repo/platform-client/tools";
import type { ModelNetworkFailureReason, PluginActivation, WebSearchInput } from "@repo/runtime-core";
import { z } from "zod";

import type { LocalEvent } from "../contracts/bridge.generated";
import type { LocalSessionOptions } from "./runtime/session-manager";
import type { SessionCommand, SessionResults } from "./session-commands";

export const openSettings = z.strictObject({
  directory: z.string(),
  principalId: z.string().min(1),
  controlDirectories: z.array(z.string()).min(1),
  supervisor: z.string(),
  executable: z.string(),
  fileWorker: z.string(),
});
export type OpenSettings = z.infer<typeof openSettings>;
type ControlCommand = { method: "open"; payload: OpenSettings } | { method: "close"; payload: undefined };
export type WorkerCommand = ControlCommand | SessionCommand;
export type CommandResults = SessionResults & { open: null; close: null };
export type WorkerCall = { type: "call"; id: string } & WorkerCommand;
export type WorkerResult = { type: "result"; id: string } & (
  | { error: string }
  | { [M in keyof CommandResults]: { method: M; result: CommandResults[M] } }[keyof CommandResults]
);

export type PlatformRequest =
  | { method: "config"; payload: { providerId: string } }
  | { method: "plugins"; payload: { activations: readonly PluginActivation[] } }
  | { method: "media"; payload: RemoteMediaRequest }
  | { method: "web-search"; payload: WebSearchInput };
// Platform JSON stays untrusted until the worker's capability-specific decoder.
export type PlatformResponse = { type: "response"; id: string } & (
  | { error: string; capabilityStatus?: number }
  | { result: unknown }
);
export type ModelFrame =
  | { failure: ModelNetworkFailureReason }
  | { status: number; body?: true; contentType?: string | null; retryAfter?: string | null }
  | { done: true }
  | { done: false; value: Uint8Array };
export type TransportRequest =
  | ({ type: "request"; id: string } & PlatformRequest)
  | { type: "model-start"; id: string; providerId: string; binding: string; body: string }
  | { type: "model-read"; id: string }
  | { type: "request-cancel"; id: string };
export type TransportResponse = PlatformResponse | ({ type: "model-response"; id: string } & ModelFrame);
export type HostMessage = WorkerCall | TransportResponse;
export type WorkerMessage =
  | WorkerResult
  | TransportRequest
  | { type: "event"; event: LocalEvent }
  | ({ type: "task-error"; reason: ModelNetworkFailureReason | null } & Parameters<
      LocalSessionOptions["reportTaskError"]
    >[1]);
