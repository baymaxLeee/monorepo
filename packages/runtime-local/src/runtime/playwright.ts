import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import type { MCPClient, MCPTransport } from "@ai-sdk/mcp";
import { StdioMCPTransport } from "@ai-sdk/mcp/mcp-stdio";

// The official extension grants access to tabs selected in Chrome. Never launch
// a second Chrome with a user's personal profile or read its cookies.
const extensionId = "mmlmfjhmonkocbjadbfplnigmagldckm";

export function chromeProfile(home: string): string | undefined {
  const root = join(home, "Library/Application Support/Google/Chrome");
  const installed = (profile: string) => existsSync(join(root, profile, "Extensions", extensionId));
  if (installed("Default")) return "Default";
  try {
    const profiles = readdirSync(root).filter((name) => /^Profile \d+$/u.test(name) && installed(name));
    return profiles.length === 1 ? profiles[0] : undefined;
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
    throw error;
  }
}

export function browserArguments(profile: string | undefined, dataDir: string) {
  return [
    "--browser",
    "chrome",
    "--no-webmcp",
    "--caps",
    "vision",
    "--image-responses",
    "only",
    "--redact-url-params",
    "code,access_token,id_token,refresh_token,token",
    ...(profile
      ? ["--extension", "--profile-dir-name", profile, "--session-name", "Comer"]
      : ["--user-data-dir", dataDir, "--config", "launch.json"]),
  ];
}

export const browserReads = new Set([
  "browser_snapshot",
  "browser_take_screenshot",
  "browser_find",
  "browser_wait_for",
]);

function validateRead(name: string, input: unknown) {
  if (!browserReads.has(name) || !input || typeof input !== "object" || "filename" in input)
    throw new Error("Only inline browser observations are allowed. Omit filename.");
}

export class PlaywrightTransport extends StdioMCPTransport {
  private readonly output: string;
  disconnected = false;

  constructor(executable: string, cli: string, directory: string, profile: string | undefined, dataDir?: string) {
    const output = mkdtempSync(join(directory, "browser-"));
    // Discovery uses a temporary profile. The runtime passes its private identity directory.
    const userData = dataDir ?? join(output, "profile");
    if (!profile) {
      // Chrome otherwise discards non-persistent cookies when the last client exits.
      writeFileSync(
        join(output, "launch.json"),
        JSON.stringify({ browser: { launchOptions: { args: ["--restore-last-session"] } } }),
        { mode: 0o600 },
      );
    }
    super({
      command: executable,
      args: [cli, ...browserArguments(profile, userData), "--output-dir", output],
      cwd: output,
      env: { HOME: homedir(), PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
      stderr: "ignore",
    });
    this.output = output;
  }

  override async start() {
    const notify = this.onclose;
    this.onclose = () => {
      this.disconnected = true;
      notify?.();
    };
    await super.start();
  }

  async clearOutput() {
    for (const file of await readdir(this.output)) {
      if (file !== "launch.json") await rm(join(this.output, file), { recursive: true, force: true });
    }
  }

  override async close() {
    try {
      await super.close();
    } finally {
      await rm(this.output, { recursive: true, force: true });
    }
  }
}

// One manager per authenticated platform/user/tenant/workspace partition. Chrome
// locks a profile for one browser instance. Do not interleave two agents' actions.
export class LocalBrowser {
  readonly approvalNotice = "允许这次浏览器操作吗？操作成功后，本轮可读取页面并截图，内容可能发送给模型。";
  private active = false;
  private current?: { client: MCPClient; transport: PlaywrightTransport };
  private closed = false;

  constructor(
    private readonly executable: string,
    private readonly directory: string,
    private readonly partition: string,
    private readonly home = homedir(),
  ) {}

  async acquire(pluginId: string, serverName: string, connect: (transport: MCPTransport) => Promise<MCPClient>) {
    if (pluginId !== "playwright@local" || serverName !== "playwright") throw new Error("Unknown bundled MCP server");
    if (this.closed) throw new Error("本机浏览器已关闭");
    if (this.active) throw new Error("另一个任务正在操作浏览器，请等它结束后再走查");
    this.active = true;
    try {
      if (this.current?.transport.disconnected) await this.disconnect();
      const profile = chromeProfile(this.home);
      if (profile && this.current) await this.disconnect();
      if (!this.current) {
        const dataDir = join(this.partition, "browser-profile");
        if (!profile) {
          mkdirSync(dataDir, { recursive: true, mode: 0o700 });
          const stat = lstatSync(dataDir);
          if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
            throw new Error("本机浏览器配置必须使用当前用户的私有目录");
        }
        const transport = new PlaywrightTransport(
          this.executable,
          join(this.directory, "playwright-mcp/cli.js"),
          this.directory,
          profile,
          dataDir,
        );
        try {
          this.current = { client: await connect(transport), transport };
        } catch (error) {
          await transport.close();
          throw error;
        }
      }
      const held = this.current;
      let released = false;
      return {
        client: held.client,
        validateRead,
        release: async (discard: boolean) => {
          if (released) return;
          released = true;
          try {
            // A personal tab grant is never inherited by another Turn.
            if (profile || discard || held.transport.disconnected) await this.disconnect();
            else {
              try {
                await held.transport.clearOutput();
              } catch (error) {
                await this.disconnect();
                throw error;
              }
            }
          } finally {
            this.active = false;
          }
        },
      };
    } catch (error) {
      this.active = false;
      throw error;
    }
  }

  private async disconnect() {
    const previous = this.current;
    this.current = undefined;
    // The SDK marks a disconnected client closed before it can run transport cleanup.
    if (previous?.transport.disconnected) await previous.transport.close();
    else await previous?.client.close();
  }

  async close() {
    this.closed = true;
    await this.disconnect();
  }
}
