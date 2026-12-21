// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import {
  connectAgentBrowserMcp,
  type AgentBrowserMcpClient,
  type AgentBrowserMcpProcess,
} from "@agent-browser/sandbox";
import { z } from "zod";

import manifest from "../plugin.json" with { type: "json" };
import { publishScreenshot } from "./screenshot.js";

const cli = manifest.extensions["com.comer"].clis.find(({ bin }) => bin === "agent-desktop");
if (!cli) throw new Error("Missing agent-desktop CLI declaration");
export const DESKTOP_VERSION = cli.version;
export const CALL_DEADLINE_MS = 300_000;

const permission = z.object({ state: z.enum(["granted", "denied"]) });
type Permission = "accessibility" | "screenRecording";
const statusSchema = z.object({
  platform: z.literal("macos"),
  permissions: z.object({ accessibility: permission, screen_recording: permission }),
});
const accessibilityHelp =
  "In System Settings → Privacy & Security, enable Accessibility for Comer or the terminal running the CLI. On macOS 27 or later, look for Device Control and Data Access. Then check permissions again.";
const screenHelp =
  "To capture a window, enable Screen & System Audio Recording for Comer or the terminal running the CLI in System Settings → Privacy & Security. Restart it if requested.";

/** Never send local state paths, other session identifiers or raw diagnostic output to the model. */
function macStatus(data: unknown) {
  const parsed = statusSchema.safeParse(data);
  if (!parsed.success) throw new Error("Could not verify the native macOS permission status.");
  const { platform, permissions } = parsed.data;
  const accessibility = permissions.accessibility.state;
  const screenRecording = permissions.screen_recording.state;
  return {
    platform,
    accessibility,
    screenRecording,
    ...(accessibility === "granted" ? {} : { accessibilityHelp }),
  };
}

export interface DesktopProcess extends AgentBrowserMcpProcess {
  kill(): Promise<void>;
}

export interface DesktopHost {
  start(signal: AbortSignal): Promise<DesktopProcess>;
  publishScreenshot(bytes: Uint8Array, signal: AbortSignal): Promise<{ workspace_path: string }>;
  permissionRequired?(permission: Permission): void;
}

/** One control connection per attempt. Focus, refs and clipboard operations must stay ordered. */
export class DesktopSession {
  private readonly shutdown = new AbortController();
  private pending = Promise.resolve();
  private access?: ReturnType<typeof macStatus>;
  private readonly prompted = new Set<Permission>();
  private process?: DesktopProcess;
  private client?: Promise<AgentBrowserMcpClient>;
  private stopping?: Promise<void>;

  constructor(
    private readonly host: DesktopHost,
    private readonly lifetime: AbortSignal,
  ) {}

  call(name: string, args: Record<string, unknown>, signal: AbortSignal) {
    return this.run(signal, (call) => call(name, args));
  }

  run<T>(
    signal: AbortSignal,
    execute: (
      call: (name: string, args: Record<string, unknown>) => Promise<unknown>,
      active: AbortSignal,
    ) => Promise<T>,
  ) {
    const active = AbortSignal.any([
      this.shutdown.signal,
      this.lifetime,
      signal,
      AbortSignal.timeout(CALL_DEADLINE_MS),
    ]);
    const result = this.pending.then(async () => {
      active.throwIfAborted();
      if (this.stopping) throw new Error("The Mac control session ended. Start a new turn.");
      const client = await (this.client ??= this.connect(active));
      active.throwIfAborted();
      return execute((name, args) => this.invoke(client, name, args, active), active);
    });
    this.pending = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async invoke(
    client: AgentBrowserMcpClient,
    name: string,
    args: Record<string, unknown>,
    active: AbortSignal,
  ) {
    active.throwIfAborted();
    const capture = name === "screenshot";
    const missing = await this.checkAccess(client, active, capture, name === "status");
    if (name === "status") return this.access;
    if (missing) throw new Error(missing === "accessibility" ? accessibilityHelp : screenHelp);
    active.throwIfAborted();
    const response = await this.dispatch(client, name, args, active);
    const envelope = response.structuredContent as Envelope | undefined;
    // A permission can be revoked after preflight. A generic refusal alone cannot identify a settings pane.
    if (envelope?.ok === false && envelope.error?.code === "PERM_DENIED" && !active.aborted)
      await this.checkAccess(client, active, capture, true);
    const data = parseEnvelope(envelope, name, response.content[0]?.text);
    return capture ? publishScreenshot(this.host, data, response.content, active) : data;
  }

  private async checkAccess(client: AgentBrowserMcpClient, active: AbortSignal, capture: boolean, refresh: boolean) {
    // A denial can change while the user is in System Settings. Never reject a new action from a cached denial.
    if (refresh || this.access?.accessibility !== "granted" || (capture && this.access.screenRecording !== "granted")) {
      this.access = undefined;
      const response = await this.dispatch(client, "status", {}, active);
      active.throwIfAborted();
      this.access = macStatus(parseEnvelope(response.structuredContent, "status", response.content[0]?.text));
    }
    const missing =
      this.access.accessibility === "denied"
        ? "accessibility"
        : capture && this.access.screenRecording === "denied"
          ? "screenRecording"
          : undefined;
    if (missing && !this.prompted.has(missing)) {
      this.prompted.add(missing);
      this.host.permissionRequired?.(missing);
    }
    return missing;
  }

  private dispatch(client: AgentBrowserMcpClient, name: string, args: Record<string, unknown>, active: AbortSignal) {
    return client
      .callTool("desktop_" + name, args, { signal: active, timeout: CALL_DEADLINE_MS })
      .catch(async (cause: unknown) => {
        await this.stop();
        active.throwIfAborted();
        throw new Error(
          "Desktop connection lost. This action may have landed. Check the live state before repeating it.",
          { cause },
        );
      });
  }

  private async connect(signal: AbortSignal) {
    const process = (this.process = await this.host.start(signal));
    const abort = () => {
      void this.stop().catch(() => {});
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      signal.throwIfAborted();
      const client = await connectAgentBrowserMcp(process, {
        clientInfo: { name: "desktop", version: DESKTOP_VERSION },
        timeout: 30000,
      });
      if (client.serverInfo.name !== "agent-desktop" || client.serverInfo.version !== DESKTOP_VERSION)
        throw new Error("Desktop CLI version mismatch. Rebuild or reinstall the local app.");
      return client;
    } catch (error) {
      await this.stop();
      signal.throwIfAborted();
      throw error;
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  private stop() {
    return (this.stopping ??= this.process?.kill() ?? Promise.resolve());
  }

  async dispose() {
    this.shutdown.abort();
    await this.pending;
    await this.stop();
  }
}

interface Envelope {
  readonly ok: boolean;
  readonly data?: unknown;
  readonly error?: {
    readonly code: string;
    readonly message: string;
    readonly suggestion?: string;
    readonly disposition?: { readonly delivery?: string; readonly retry?: string };
    readonly details?: { readonly kind?: string; readonly retryable?: boolean };
  };
}

function parseEnvelope(value: unknown, name: string, message?: string) {
  const envelope = value as Envelope | undefined;
  if (typeof envelope?.ok !== "boolean")
    throw new Error("Desktop command refused: " + (message?.slice(0, 2000) || name));
  if (envelope.ok) return envelope.data ?? null;
  const error = envelope.error;
  if (error === undefined) throw new Error(`agent-desktop ${name} failed without an error.`);
  const retry = error.disposition?.retry ?? "unknown";
  const delivery = error.disposition?.delivery ?? "unknown";
  const kind = typeof error.details?.kind === "string" ? error.details.kind : undefined;
  throw new Error(
    [
      `agent-desktop ${name} failed: ${error.code}: ${error.message}`,
      kind ? `Kind: ${kind}.` : undefined,
      error.suggestion ? `Suggestion: ${error.suggestion}` : undefined,
      error.details?.retryable === false
        ? "Repeating the same call returns the same refusal; change the target or take a new snapshot first."
        : undefined,
      `Delivery: ${delivery}; retry: ${retry}.${retry === "safe" ? "" : " Do not repeat this action blindly: read the live state first."}`,
    ]
      .filter(Boolean)
      .join("\n"),
  );
}
