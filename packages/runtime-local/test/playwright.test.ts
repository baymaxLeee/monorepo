import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import type { MCPClient, MCPTransport } from "@ai-sdk/mcp";
import { discoverInstalledMcpServer } from "@repo/runtime-core";
import { afterEach, expect, it } from "vitest";

import { defaultLocalPlugins } from "../src/runtime/local-plugins";
import { browserArguments, LocalBrowser, chromeProfile, PlaywrightTransport } from "../src/runtime/playwright";

const directories: string[] = [];
async function temporaryDirectory() {
  const path = await mkdtemp(join(tmpdir(), "browser-test-"));
  directories.push(path);
  return path;
}
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

it("keeps a private profile without the extension and lets Chrome authorize an installed profile", async () => {
  const home = await temporaryDirectory();
  const root = join(home, "Library/Application Support/Google/Chrome");
  const install = (name: string) =>
    mkdir(join(root, name, "Extensions/mmlmfjhmonkocbjadbfplnigmagldckm"), { recursive: true });
  expect(chromeProfile(home)).toBeUndefined();
  expect(browserArguments(undefined, root)).toContain("--user-data-dir");
  expect(browserArguments(undefined, root)).toContain(root);
  expect(browserArguments(undefined, root)).not.toContain("--extension");
  await install("Profile 1");
  expect(chromeProfile(home)).toBe("Profile 1");
  await install("Profile 2");
  expect(chromeProfile(home)).toBeUndefined();
  await install("Default");
  expect(chromeProfile(home)).toBe("Default");
  const args = browserArguments(chromeProfile(home), root);
  expect(args).toEqual(expect.arrayContaining(["--extension", "--profile-dir-name", "Default", "--no-webmcp"]));
  expect(args).not.toContain("--user-data-dir");
  expect(args.slice(args.indexOf("--image-responses"), args.indexOf("--image-responses") + 2)).toEqual([
    "--image-responses",
    "only",
  ]);
  for (const unsafe of ["--isolated", "--close-tabs-on-disconnect", "--resume-session", "--port"])
    expect(args).not.toContain(unsafe);
});

async function browserFixture() {
  const dir = await temporaryDirectory();
  const scope = join(dir, "scope");
  const browser = new LocalBrowser(process.execPath, dir, scope, dir);
  const opened: MCPTransport[] = [];
  const closed: MCPTransport[] = [];
  const connect = async (transport: MCPTransport) => {
    opened.push(transport);
    return {
      close: async () => {
        closed.push(transport);
        await transport.close();
      },
    } as MCPClient;
  };
  const acquire = () => browser.acquire("playwright@local", "playwright", connect);
  return { browser, dir, scope, acquire, opened, closed };
}

it("keeps the dedicated browser between turns but releases temporary files and exclusive ownership", async () => {
  const { browser, dir, scope, acquire, opened, closed } = await browserFixture();
  const first = await acquire();
  const profile = join(scope, "browser-profile");
  expect((await lstat(profile)).mode & 0o777).toBe(0o700);
  const temp = join(
    dir,
    (await readdir(dir)).find((name) => name.startsWith("browser-"))!,
  );
  const config = JSON.parse(await readFile(join(temp, "launch.json"), "utf8"));
  expect(config.browser.launchOptions.args).toContain("--restore-last-session");
  await writeFile(join(temp, "snapshot.txt"), "transient");
  await writeFile(join(profile, "saved"), "persistent");
  expect(() => first.validateRead("browser_take_screenshot", { type: "png" })).not.toThrow();
  expect(() => first.validateRead("browser_take_screenshot", { filename: "copy.png" })).toThrow(/filename/);
  expect(() => first.validateRead("browser_evaluate", {})).toThrow(/inline/);
  await expect(acquire()).rejects.toThrow(/另一个任务/);
  await first.release(false);
  expect(await readdir(temp)).toEqual(["launch.json"]);
  const second = await acquire();
  expect(second.client).toBe(first.client);
  expect(opened).toHaveLength(1);
  await first.release(true);
  await expect(acquire()).rejects.toThrow(/另一个任务/);
  expect(closed).toHaveLength(0);
  await second.release(true);
  expect(closed).toHaveLength(1);
  const third = await acquire();
  expect(third.client).not.toBe(first.client);
  await third.release(false);
  await browser.close();
  expect(closed).toEqual(opened);
  expect(await readdir(dir)).toEqual(["scope"]);
  expect(await readFile(join(profile, "saved"), "utf8")).toBe("persistent");
  await expect(acquire()).rejects.toThrow(/已关闭/);
});

it("releases the connection after each personal-tab grant, even when the extension was just installed", async () => {
  const { browser, dir, acquire, closed } = await browserFixture();
  const dedicated = await acquire();
  await dedicated.release(false);
  await mkdir(
    join(dir, "Library/Application Support/Google/Chrome/Default/Extensions/mmlmfjhmonkocbjadbfplnigmagldckm"),
    { recursive: true },
  );
  const first = await acquire();
  expect(closed).toHaveLength(1);
  await first.release(false);
  expect(closed).toHaveLength(2);
  const next = await acquire();
  expect(next.client).not.toBe(first.client);
  await next.release(false);
  await browser.close();
  expect(closed).toHaveLength(3);
});

it("replaces a disconnected transport and keeps simultaneous identities separate", async () => {
  const first = await browserFixture();
  const other = await browserFixture();
  const held = await first.acquire();
  const separate = await other.acquire();
  expect(held.client).not.toBe(separate.client);
  await held.release(false);
  (first.opened[0] as PlaywrightTransport).disconnected = true;
  const fresh = await first.acquire();
  expect(fresh.client).not.toBe(held.client);
  await fresh.release(false);
  await first.browser.close();
  expect(await readdir(first.dir)).toEqual(["scope"]);
  expect(other.closed).toHaveLength(0);
  await separate.release(false);
  await other.browser.close();
});

it("refuses redirected profiles and cleans up a failed handshake before allowing another turn", async () => {
  const { browser, dir, scope, acquire, opened } = await browserFixture();
  await mkdir(scope);
  const profile = join(scope, "browser-profile");
  await symlink(dir, profile);
  await expect(acquire()).rejects.toThrow(/私有目录/);
  expect(opened).toHaveLength(0);
  await rm(profile);
  await expect(
    browser.acquire("playwright@local", "playwright", async () => {
      throw new Error("failed handshake");
    }),
  ).rejects.toThrow(/failed handshake/);
  expect(await readdir(dir)).toEqual(["scope"]);
  const next = await acquire();
  await next.release(false);
  await browser.close();
});

it("does not accept a client-supplied command or another plugin's identity", async () => {
  const dir = await temporaryDirectory();
  const browser = new LocalBrowser(process.execPath, dir, dir);
  await expect(
    browser.acquire("other@local", "playwright", async () => {
      throw new Error("unexpected");
    }),
  ).rejects.toThrow(/Unknown/);
  await expect(
    browser.acquire("playwright@local", "command", async () => {
      throw new Error("unexpected");
    }),
  ).rejects.toThrow(/Unknown/);
  expect(await readdir(dir)).toEqual([]);
});

it.skipIf(process.platform !== "darwin")(
  "both browser modes advertise the pinned inventory over private stdio and remove temporary output",
  async () => {
    const dir = await temporaryDirectory();
    const dist = resolve(import.meta.dirname, "../dist");
    const signal = AbortSignal.timeout(15000);
    const snapshot = await defaultLocalPlugins(signal);
    for (const profile of [undefined, "Default"]) {
      const transport = new PlaywrightTransport(join(dist, "node"), join(dist, "playwright-mcp/cli.js"), dir, profile);
      const live = await discoverInstalledMcpServer("playwright", transport, signal);
      const expected = snapshot.plugins[0]!.manifest.mcpServers[0]!;
      expect(live.url).toEqual(expected.url);
      expect(live.tools.map((t) => [t.name, t.inputSchema, t.outputSchema])).toEqual(
        expected.tools.map((t) => [t.name, t.inputSchema, t.outputSchema]),
      );
      expect(await readdir(dir)).toEqual([]);
    }
  },
  20000,
);
