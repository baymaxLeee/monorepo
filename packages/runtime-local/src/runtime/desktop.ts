import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";

import type { DesktopHost, DesktopProcess } from "@repo/agent-plugins/desktop";
import { desktop } from "@repo/agent-product/local";

import { publishWorkspaceScreenshot, type ScreenshotWorkspace } from "./screenshots";

/** The worker owns the control process and transient refs. The user owns the Mac and its applications. */
export class MacDesktopHost implements DesktopHost {
  constructor(
    private readonly directory: string,
    private readonly scope: ScreenshotWorkspace,
    readonly permissionRequired: NonNullable<DesktopHost["permissionRequired"]>,
  ) {}

  publishScreenshot(bytes: Uint8Array, signal: AbortSignal) {
    return publishWorkspaceScreenshot(this.scope, { filename: "screenshot-" + randomUUID() + ".png", bytes }, signal);
  }

  async start(signal: AbortSignal): Promise<DesktopProcess> {
    signal.throwIfAborted();
    if (process.platform !== "darwin") throw new Error("Mac control requires macOS.");
    const state = await mkdtemp(join(tmpdir(), "comer-desktop-"));
    const cleanup = () => rm(state, { force: true, recursive: true });
    try {
      signal.throwIfAborted();
      const server = desktop.server("desktop");
      const child = spawn(
        join(this.directory, "supervisor"),
        ["desktop", "--native", join(this.directory, server.command), ...server.args],
        {
          cwd: state,
          stdio: ["pipe", "pipe", "ignore"],
          env: {
            HOME: homedir(),
            PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
            TMPDIR: state,
            AGENT_DESKTOP_HOME: state,
            AGENT_DESKTOP_MACOS_HELPER_PATH: join(this.directory, "agent-desktop-macos-helper"),
          },
        },
      );
      const exited = new Promise<{ exitCode: number }>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code) => resolve({ exitCode: code ?? 1 }));
      }).finally(cleanup);
      void exited.catch(() => {});
      return {
        stdin: Writable.toWeb(child.stdin),
        stdout: Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
        wait: () => exited,
        async kill() {
          // EOF tells our supervisor to reap the CLI and its helper, even when a call is blocked.
          child.stdin.end();
          await exited;
        },
      };
    } catch (error) {
      await cleanup();
      throw error;
    }
  }
}
