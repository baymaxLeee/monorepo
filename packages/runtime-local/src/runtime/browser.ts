import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

import type { BrowserProcess, BrowserSandbox, ScreenshotPublication } from "@repo/agent-plugins/browser";
import { browser } from "@repo/agent-product/local";

import { resolveAttachmentReference } from "./attachments";
import { acquireChrome, chromeExecutable } from "./chrome";
import { observeChromeTabs } from "./chrome-tabs";
import { publishWorkspaceScreenshot } from "./screenshots";

// Follow agent-browser's dashboard kill_session for an interrupted command.
// A second CLI "close" would queue behind the stuck command. Check the private
// working directory before signalling, including after the grace period.
async function stopDaemon(root: string) {
  const pid = Number(await readFile(join(root, "sock/browser.pid"), "utf8").catch(() => ""));
  if (!Number.isSafeInteger(pid) || pid <= 1) return;
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    const owned = await promisify(execFile)("/usr/sbin/lsof", ["-nP", "-a", "-p", String(pid), "-d", "cwd", "-Fn"])
      .then(({ stdout }) => stdout.split("\n").includes("n" + root))
      .catch(() => false);
    if (!owned) return;
    try {
      process.kill(pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
      throw error;
    }
    if (signal === "SIGTERM") {
      // Chrome has its own process group on macOS. Ask only this daemon's
      // Chrome child to exit before a forced daemon shutdown can orphan it.
      await promisify(execFile)("/usr/bin/pkill", ["-TERM", "-P", String(pid), "-x", "Google Chrome"]).catch(
        (error: NodeJS.ErrnoException) => {
          if (Number(error.code) !== 1) throw error;
        },
      );
      await delay(500);
    }
  }
}

interface LocalBrowserOptions {
  binary: string;
  supervisor: string;
  workspace: string;
  controlDirectories: string[];
  findChrome?: () => Promise<string | undefined>;
  headless?: boolean;
}

/** The controller is private to this attempt, even when Chrome belongs to the user. */
export class LocalBrowserSandbox implements BrowserSandbox {
  private root?: string;
  private chrome?: Awaited<ReturnType<typeof acquireChrome>>;
  private connection?: Awaited<ReturnType<typeof observeChromeTabs>>;

  constructor(private readonly options: LocalBrowserOptions) {}

  get headed() {
    return Boolean(this.chrome) || !this.options.headless;
  }

  async start(signal: AbortSignal, { isolated = false } = {}): Promise<BrowserProcess> {
    signal.throwIfAborted();
    if (this.root) await this.dispose();
    const root = (this.root = await realpath(await mkdtemp(join(tmpdir(), "browser-"))));
    const config = join(root, "config.json");
    await writeFile(config, "{}", { mode: 0o600 });
    if (!isolated && this.options.findChrome) this.chrome = await acquireChrome(this.options.findChrome);
    if (this.chrome) {
      try {
        this.connection = await observeChromeTabs(this.chrome.endpoint, signal);
      } catch (error) {
        await this.dispose();
        throw error;
      }
    }
    const env = {
      HOME: root,
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      TMPDIR: root,
      AGENT_BROWSER_SOCKET_DIR: join(root, "sock"),
      ...(this.connection
        ? { AGENT_BROWSER_CDP: this.connection.endpoint, AGENT_BROWSER_NO_AUTO_DIALOG: "1" }
        : {
            AGENT_BROWSER_PROFILE: join(root, "profile"),
            AGENT_BROWSER_EXECUTABLE_PATH: chromeExecutable,
            ...(this.headed ? { AGENT_BROWSER_HEADED: "1" } : {}),
          }),
      AGENT_BROWSER_NO_VERSION_CHECK: "1",
      // The supervisor owns this attempt, including user input and approval waits.
      AGENT_BROWSER_IDLE_TIMEOUT_MS: "0",
      AGENT_BROWSER_NO_WEBMCP: "1",
      AGENT_BROWSER_CONTENT_BOUNDARIES: "1",
      AGENT_BROWSER_SCREENSHOT_DIR: root,
    };
    const binary = this.options.binary;
    const options = { cwd: root, env };
    signal.throwIfAborted();
    // Chrome installs its own renderer sandbox and must run outside a nested Seatbelt profile.
    const child = spawn(
      this.options.supervisor,
      ["browser", "--native", binary, ...browser.server("browser").args, "--config", config],
      { ...options, stdio: ["pipe", "pipe", "ignore"] },
    );
    const exited = new Promise<{ exitCode: number }>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => resolve({ exitCode: code ?? 1 }));
    });
    void exited.catch(() => {});
    const connection = this.connection;
    return {
      cdpEndpoint: connection?.endpoint,
      observeTabs: connection?.observeTabs,
      get disconnected() {
        return connection?.closed;
      },
      stdin: Writable.toWeb(child.stdin),
      stdout: Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
      wait: () => exited,
      kill: async () => {
        child.stdin.end();
        await exited.catch(() => {});
        await this.dispose();
      },
    };
  }

  publishScreenshot(input: ScreenshotPublication, signal: AbortSignal) {
    return publishWorkspaceScreenshot(this.options, input, signal);
  }

  async uploadFiles(files: string[], signal: AbortSignal) {
    if (!this.root) throw new Error("Browser is not open");
    const attachmentRoot = join(this.root, "uploads");
    const { workspace, controlDirectories } = this.options;
    return Promise.all(
      files.map(async (ref) => {
        signal.throwIfAborted();
        return resolveAttachmentReference({ workspace, protectedPaths: controlDirectories, attachmentRoot, ref });
      }),
    );
  }

  async dispose() {
    if (!this.root) return;
    try {
      await stopDaemon(this.root);
    } finally {
      this.connection?.close();
      this.connection = undefined;
      this.chrome?.release();
      this.chrome = undefined;
      await rm(this.root, { recursive: true, force: true });
      this.root = undefined;
    }
  }
}
