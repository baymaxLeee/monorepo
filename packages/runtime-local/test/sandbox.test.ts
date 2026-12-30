import { execFile, spawn } from "node:child_process";
import { copyFile, mkdtemp, mkdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

import { cliDirectory } from "@repo/agent-plugins/cli";
import resources from "@repo/agent-product/resources";
import {
  type SandboxAttempt,
  type SandboxAttemptResult,
  SandboxManager,
  compilePermissionProfile,
  type PermissionProfile,
} from "@repo/runtime-core";
import { applyAdditionalPermissions } from "@repo/runtime-core/testing";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { LocalSandbox } from "../src/sandbox";
import { seatbeltProfile } from "../src/sandboxing/seatbelt";

const executeFile = promisify(execFile);

describe.skipIf(process.platform !== "darwin")("macOS OS boundary and process ownership", () => {
  let directory: string, sandbox: LocalSandbox, profile: PermissionProfile;
  let processId = 0;
  const attempt = (): SandboxAttempt => ({
    attempt: 1,
    environmentId: "local:test",
    permissionProfile: profile,
    process: { processId: ++processId, entryId: `desktop-test-${processId}` },
    abortSignal: new AbortController().signal,
  });
  const run = (
    command: string,
    args: string[],
    input?: string,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<SandboxAttemptResult> => sandbox.execute(attempt(), command, args, input, signal, timeoutMs);
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "desktop-isolation-"));
    const root = join(directory, "workspace"),
      scratch = join(directory, "scratch");
    await mkdir(root);
    await mkdir(join(root, "control"));
    await writeFile(join(root, "control", "secret"), "control state");
    await copyFile(resolve(import.meta.dirname, "../dist/file-worker.cjs"), join(root, "control", "file-worker.cjs"));
    await mkdir(scratch);
    await writeFile(join(directory, "secret"), "must stay outside tools");
    sandbox = new LocalSandbox({
      root: await import("node:fs/promises").then((fs) => fs.realpath(root)),
      scratch: await import("node:fs/promises").then((fs) => fs.realpath(scratch)),
      executable: process.execPath,
      supervisor: resolve(import.meta.dirname, "../dist/supervisor"),
      fileWorker: await realpath(join(root, "control", "file-worker.cjs")),
      protectedPaths: [await realpath(join(root, "control")), await realpath(join(directory, "secret"))],
      runtimePaths: [dirname(process.execPath)],
    });
    await sandbox.initialize();
    profile = compilePermissionProfile(":workspace", { workspaceRoots: [sandbox.options.root] }).profile;
  }, 60_000);
  afterAll(async () => {
    sandbox?.cancel();
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it("checks isolation at startup but captures the shell only for commands and reuses a successful snapshot", async () => {
    const fresh = new LocalSandbox(sandbox.options);
    const execute = vi.spyOn(fresh, "execute");
    try {
      await fresh.initialize();
      expect(execute.mock.calls.map(([, command]) => command)).toEqual(["/usr/bin/true"]);
      const signal = new AbortController().signal;
      execute.mockRejectedValueOnce(new Error("capture interrupted"));
      await expect(fresh.prepareShell(signal)).rejects.toThrow("capture interrupted");
      await fresh.prepareShell(signal);
      await fresh.prepareShell(signal);
      expect(execute.mock.calls.filter(([, , args]) => args[0] === "-ilc")).toHaveLength(2);
    } finally {
      fresh.cancel();
    }
  });

  it("exposes the installed CLI through Bash without exposing private host executables", async () => {
    const cli = resources.shared["doubaowork-i18n"].source.clis![0]!;
    const key = cliDirectory(cli);
    const bin = join(dirname(sandbox.options.fileWorker), "bin", key);
    await mkdir(bin, { recursive: true });
    await copyFile(resolve(import.meta.dirname, "../dist/bin", key, cli.bin), join(bin, cli.bin));
    const fresh = new LocalSandbox(sandbox.options);
    try {
      await fresh.initialize();
      await fresh.prepareShell(new AbortController().signal);
      const selected = { ...attempt(), shellClis: [key] };
      const inactive = () =>
        fresh.execute(attempt(), "/bin/bash", ["-c", 'test ! -r "$1"', "check", join(bin, cli.bin)]);
      expect(await inactive()).toMatchObject({ exitCode: 0 });
      const result = await fresh.execute(selected, "/bin/bash", [
        "--noprofile",
        "--norc",
        "-c",
        "command -v lark-cli && lark-cli --version",
      ]);
      expect(result).toMatchObject({ type: "exit", exitCode: 0 });
      expect(result.stdout.split("\n")[0]).toBe(join(bin, "lark-cli"));
      expect(result.stdout).toContain(cli.version);
      expect(await inactive()).toMatchObject({ exitCode: 0 });
      await expect(
        fresh.execute({ ...attempt(), shellClis: ["lark-cli@0.0.0"] }, "/bin/bash", ["-c", "true"]),
      ).rejects.toThrow("ENOENT");
      const write = await fresh.execute(selected, "/usr/bin/touch", [join(bin, "other")]);
      expect(write).not.toMatchObject({ type: "exit", exitCode: 0 });
      const denied = await fresh.execute(selected, "/bin/cat", [sandbox.options.fileWorker]);
      expect(denied).not.toMatchObject({ type: "exit", exitCode: 0 });
    } finally {
      fresh.cancel();
    }
  });

  it("accepts desktop runtime resources inside the selected workspace", async () => {
    const nestedRoot = join(directory, "self-hosted-workspace");
    const runtimeDirectory = join(nestedRoot, "desktop-runtime");
    const scratch = join(directory, "self-hosted-scratch");
    await mkdir(runtimeDirectory, { recursive: true });
    await mkdir(scratch);
    const executable = join(runtimeDirectory, "node");
    const supervisor = join(runtimeDirectory, "supervisor");
    const fileWorker = join(runtimeDirectory, "file-worker.cjs");
    await Promise.all([
      copyFile(process.execPath, executable),
      copyFile(resolve(import.meta.dirname, "../dist/supervisor"), supervisor),
      copyFile(resolve(import.meta.dirname, "../dist/file-worker.cjs"), fileWorker),
    ]);
    const selfHosted = new LocalSandbox({
      root: await realpath(nestedRoot),
      scratch: await realpath(scratch),
      executable,
      supervisor,
      fileWorker,
      protectedPaths: [],
    });
    try {
      await selfHosted.initialize();
    } finally {
      selfHosted.cancel();
    }
  });

  it("returns stream metadata for a binary file above the former preview limit", async () => {
    const bytes = Buffer.alloc(12 * 1024 * 1024, 0xaa);
    await writeFile(join(sandbox.options.root, "preview.png"), bytes);
    const result = (await sandbox.file(profile, { operation: "read", path: "preview.png" })) as {
      kind: string;
      path: string;
      mediaType: string;
    };
    expect(result).toEqual({
      kind: "binary",
      path: join(sandbox.options.root, "preview.png"),
      device: expect.any(Number),
      inode: expect.any(Number),
      mediaType: "image/png",
    });
  });

  it("protects workspace metadata before creation and after a linked worktree is reopened", async () => {
    const root = sandbox.options.root;
    const project = join(root, ".agents");
    const fresh = new LocalSandbox(sandbox.options);
    await fresh.initialize();
    try {
      const result = await fresh.execute(attempt(), "/bin/mkdir", [project]);
      expect(result).not.toMatchObject({ type: "exit", exitCode: 0 });
      await expect(realpath(project)).rejects.toMatchObject({ code: "ENOENT" });
      const gitdir = join(root, "worktree-metadata");
      await mkdir(gitdir);
      await writeFile(join(root, ".git"), "gitdir: worktree-metadata\n");
      const target = join(gitdir, "config");
      await writeFile(target, "original");
      const linked = await fresh.execute(attempt(), "/bin/sh", ["-c", 'echo updated > "$1"', "test", target]);
      expect(linked).not.toMatchObject({ type: "exit", exitCode: 0 });
      expect(await readFile(target, "utf8")).toBe("original");
    } finally {
      fresh.cancel();
      await rm(project, { force: true, recursive: true });
      await rm(join(root, ".git"), { force: true });
    }
  });

  it("reviews the live workspace without writing to it or inheriting a terminal", async () => {
    const target = join(sandbox.options.root, "review-target");
    await writeFile(target, "current");
    const signal = new AbortController().signal;
    const inspected = await sandbox.runReviewCommand("cat review-target", profile, signal);
    expect(inspected).toMatchObject({ stdout: "current", exitCode: 0 });
    const write = await sandbox.runReviewCommand("printf replaced > review-target", profile, signal);
    expect(write).not.toMatchObject({ type: "exit", exitCode: 0 });
    expect(await readFile(target, "utf8")).toBe("current");
    await expect(sandbox.runReviewCommand("true", profile, AbortSignal.abort())).rejects.toMatchObject({
      name: "AbortError",
    });
  });

  it("binds TMPDIR on the executor only when the active profile grants temporary writes", async () => {
    const path = join(sandbox.options.scratch, "temp-authority");
    const readonly = compilePermissionProfile(":read-only", { workspaceRoots: [] }).profile;
    const denied = await sandbox.execute({ ...attempt(), permissionProfile: readonly }, "/usr/bin/touch", [path]);
    expect(denied).not.toMatchObject({ type: "exit", exitCode: 0 });
    await expect(realpath(path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await sandbox.execute(attempt(), "/usr/bin/touch", [path])).toMatchObject({ type: "exit", exitCode: 0 });
  });

  it("enforces a read-only subtree inside a writable sandbox root", async () => {
    const path = join(sandbox.options.root, "readonly-subtree");
    await mkdir(path);
    const protectedFile = join(path, "value");
    await writeFile(protectedFile, "original");
    if (profile.type !== "managed" || profile.fileSystem.type !== "restricted")
      throw new Error("expected workspace profile");
    const reply = await sandbox.execute(
      {
        ...attempt(),
        permissionProfile: {
          ...profile,
          fileSystem: { type: "restricted", entries: [...profile.fileSystem.entries, { path, access: "read" }] },
        },
      },
      "/bin/sh",
      ["-c", 'cat "$1" && echo changed > "$1"', "test", protectedFile],
    );
    expect(reply.stdout).toBe("original");
    expect(reply).not.toMatchObject({ exitCode: 0 });
    expect(await readFile(protectedFile, "utf8")).toBe("original");
  });

  it("runs terminal input and output through a real sandboxed PTY", async () => {
    let text = "";
    const result = await sandbox.execute(
      attempt(),
      "/bin/sh",
      ["-c", 'test -t 0 && test -t 1 && read -r line && printf "answer=%s" "$line"'],
      undefined,
      undefined,
      5000,
      {
        tty: true,
        signal: new AbortController().signal,
        output(chunk) {
          text += chunk;
        },
        retainOutput() {},
        started(write) {
          if (!write) throw new Error("interactive command did not register stdin");
          void write("hello\n", "request");
        },
      },
    );
    expect(result).toMatchObject({ type: "exit", exitCode: 0 });
    expect(text).toContain("answer=hello");
  });

  it("retains complete streamed bytes in a session-private read-only output file", async () => {
    const attachmentRoot = join(sandbox.options.root, "control", "attachments", "retained-session");
    const complete = "x".repeat(100000);
    await mkdir(attachmentRoot, { recursive: true });
    let preview = "";
    let retainedPath: string | undefined;
    const result = await sandbox.execute(
      { ...attempt(), attachmentRoot },
      "/bin/sh",
      ["-c", "python3 -c 'import sys; sys.stdout.write(\"x\" * 100000)'"],
      undefined,
      undefined,
      5000,
      {
        tty: false,
        signal: new AbortController().signal,
        output(chunk) {
          preview += chunk;
        },
        retainOutput({ path }) {
          retainedPath = path;
        },
        started(write) {
          expect(write).toBeUndefined();
        },
      },
    );
    expect(result).toMatchObject({ type: "exit", exitCode: 0 });
    expect(preview).toBe(complete);
    expect(retainedPath).toMatch(/\/\.runtime-output\/[a-f0-9-]+\.log$/u);
    expect(await readFile(retainedPath!)).toEqual(Buffer.from(complete));

    const read = await sandbox.execute({ ...attempt(), attachmentRoot }, "/bin/cat", [retainedPath!]);
    expect(read).toMatchObject({ type: "exit", exitCode: 0, stdout: complete });
    const write = await sandbox.execute({ ...attempt(), attachmentRoot }, "/bin/sh", [
      "-c",
      'printf corrupt > "$1"',
      "sh",
      retainedPath!,
    ]);
    expect(write.type === "exit" && write.exitCode !== 0).toBe(true);
    expect(await readFile(retainedPath!, "utf8")).toBe(complete);
  });

  it("allows authorized writes and rejects outside reads, writes and symlink escapes", async () => {
    const file = join(sandbox.options.root, "demo.txt");
    const secret = join(directory, "secret");
    const result = await run("/bin/sh", ["-c", `printf hello > demo.txt; cat '${secret}'`]);
    expect(await readFile(file, "utf8")).toBe("hello");
    expect(result).toMatchObject({ type: "exit" });
    if (result.type !== "exit") throw new Error(`unexpected result: ${result.type}`);
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).not.toContain("must stay outside");
    await symlink(secret, join(sandbox.options.root, "escape"));
    await expect(sandbox.file(profile, { operation: "read", path: "escape" })).rejects.toThrow();
    const writeOutside = await run("/bin/sh", ["-c", `printf corrupt > '${secret}'`]);
    expect(writeOutside).toMatchObject({ type: "exit" });
    if (writeOutside.type !== "exit") throw new Error(`unexpected result: ${writeOutside.type}`);
    expect(writeOutside.exitCode).not.toBe(0);
    expect(await readFile(secret, "utf8")).toBe("must stay outside tools");
  });

  it("keeps writable files literal and rejects a mutable link anywhere in a writable root", async () => {
    const { root, scratch } = sandbox.options;
    const path = join(root, "literal-file");
    await writeFile(path, "file");
    const policy = (path: string) =>
      seatbeltProfile(scratch, [], [], { type: "restricted", entries: [{ path, access: "write" }] });
    expect(await policy(path)).toContain(`(allow file-read* file-write* (literal ${JSON.stringify(path)}))`);
    const link = join(root, "writable-link");
    await symlink(scratch, link);
    for (const candidate of [link, join(link, "not-created")]) {
      await expect(policy(candidate)).rejects.toThrow(/symlink/);
    }
    const alias = "/tmp/desktop-write-test";
    expect(await policy(alias)).toContain(`(subpath "/private${alias}")`);
  });

  it("allows an explicit metadata write grant on the intended directory", async () => {
    const path = join(sandbox.options.root, ".agents");
    const granted = applyAdditionalPermissions(profile, { file_system: { write: [path] } });
    const result = await sandbox.execute({ ...attempt(), permissionProfile: granted }, "/bin/sh", [
      "-c",
      'mkdir -p "$1" && printf granted > "$1/agent-write"',
      "test",
      path,
    ]);
    expect(result).toMatchObject({ type: "exit", exitCode: 0 });
    await expect(readFile(join(path, "agent-write"), "utf8")).resolves.toBe("granted");
  });

  it("uses the effective profile for working directories outside the selected workspace", async () => {
    const external = await realpath(await mkdir(join(directory, "external")).then(() => join(directory, "external")));
    const granted = applyAdditionalPermissions(profile, { file_system: { write: [external] } });
    const restricted = await sandbox.execute(
      attempt(),
      "/bin/sh",
      ["-c", "pwd; printf denied > result.txt"],
      undefined,
      undefined,
      5000,
      undefined,
      external,
    );
    expect(restricted.type === "exit" && restricted.exitCode !== 0).toBe(true);
    expect(await readFile(join(external, "result.txt"), "utf8").catch(() => null)).toBeNull();

    const approved = await sandbox.execute(
      { ...attempt(), permissionProfile: granted },
      "/bin/sh",
      ["-c", "pwd; printf approved > result.txt"],
      undefined,
      undefined,
      5000,
      undefined,
      external,
    );
    expect(approved).toMatchObject({ type: "exit", exitCode: 0, stdout: `${external}\n` });
    expect(await readFile(join(external, "result.txt"), "utf8")).toBe("approved");

    const unrestricted = await sandbox.execute(
      { ...attempt(), permissionProfile: { type: "disabled" } },
      "/bin/pwd",
      [],
      undefined,
      undefined,
      5000,
      undefined,
      external,
    );
    expect(unrestricted).toMatchObject({ type: "exit", exitCode: 0, stdout: `${external}\n` });
  });

  it("inherits the local user identity while keeping managed temporary files isolated", async () => {
    const result = await run("/bin/sh", ["-c", 'printf "%s\\n%s\\n%s" "$PATH" "$HOME" "$TMPDIR"']);
    expect(result).toMatchObject({ type: "exit", exitCode: 0 });
    if (result.type !== "exit") throw new Error("expected exit");
    expect(result.stdout.split("\n")[0]).toContain(process.env.PATH?.split(":")[0]);
    expect(result.stdout.split("\n")[1]).toBe(process.env.HOME);
    expect(result.stdout.split("\n")[2]).toBe(sandbox.options.scratch);

    const fullAccess = await sandbox.execute({ ...attempt(), permissionProfile: { type: "disabled" } }, "/bin/sh", [
      "-c",
      'printf "%s\\n%s\\n%s" "$PATH" "$HOME" "$TMPDIR"',
    ]);
    expect(fullAccess).toMatchObject({ type: "exit", exitCode: 0 });
    if (fullAccess.type !== "exit") throw new Error("expected exit");
    const [path, home, temporaryDirectory] = fullAccess.stdout.split("\n");
    expect(path?.split(":")).not.toContain(join(sandbox.options.scratch, "bin"));
    expect([home, temporaryDirectory]).toEqual([process.env.HOME, process.env.TMPDIR || tmpdir()]);
  });

  it("publishes full-access CLI installations to the host user", async () => {
    const bin = join(directory, "user-bin");
    const cli = join(bin, "desktop-installed-cli");
    const installed = await sandbox.execute({ ...attempt(), permissionProfile: { type: "disabled" } }, "/bin/sh", [
      "-c",
      'mkdir -p "$1"; printf \'#!/bin/sh\\nprintf installed\' > "$2"; chmod +x "$2"',
      "sh",
      bin,
      cli,
    ]);
    expect(installed).toMatchObject({ type: "exit", exitCode: 0 });
    await expect(executeFile(cli)).resolves.toMatchObject({ stdout: "installed" });
  });

  it("runs file helpers outside the selected workspace under the effective profile", async () => {
    const external = await realpath(
      await mkdir(join(directory, "external-files")).then(() => join(directory, "external-files")),
    );
    const target = join(external, "result.txt");
    const granted = applyAdditionalPermissions(profile, { file_system: { write: [external] } });
    const written = await sandbox.file(
      granted,
      { operation: "write", path: target, content: "approved", expectedHash: null },
      undefined,
      undefined,
      "/",
    );
    expect(written).toMatchObject({ hash: expect.stringMatching(/^[a-f0-9]{64}$/u) });
    expect(await readFile(target, "utf8")).toBe("approved");
  });

  it("executes file helpers under the same OS policy and rejects stale saves and deletes", async () => {
    const first = (await sandbox.file(profile, {
      operation: "write",
      path: "edit.txt",
      content: "first",
      expectedHash: null,
    })) as { hash: string };
    expect(await sandbox.file(profile, { operation: "read", path: "edit.txt" })).toEqual({
      kind: "text",
      content: "first",
      hash: first.hash,
      mediaType: "text/plain; charset=utf-8",
    });
    await writeFile(join(sandbox.options.root, "edit.txt"), "external");
    await expect(
      sandbox.file(profile, { operation: "write", path: "edit.txt", content: "stale", expectedHash: first.hash }),
    ).rejects.toThrow("文件已改变");
    expect(await readFile(join(sandbox.options.root, "edit.txt"), "utf8")).toBe("external");
    await expect(
      sandbox.file(profile, { operation: "delete", path: "edit.txt", expectedHash: first.hash }),
    ).rejects.toThrow("文件已改变");
    const current = (await sandbox.file(profile, { operation: "read", path: "edit.txt" })) as { hash: string };
    await expect(
      sandbox.file(profile, { operation: "delete", path: "edit.txt", expectedHash: current.hash }),
    ).resolves.toEqual({ deleted: true });
    await expect(readFile(join(sandbox.options.root, "edit.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("returns binary preview metadata instead of decoding bytes as UTF-8", async () => {
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff]);
    await writeFile(join(sandbox.options.root, "generated.png"), bytes);

    await expect(sandbox.file(profile, { operation: "read", path: "generated.png" })).resolves.toEqual({
      kind: "binary",
      path: join(sandbox.options.root, "generated.png"),
      device: expect.any(Number),
      inode: expect.any(Number),
      mediaType: "image/png",
    });

    const workbook = Buffer.from("PK spreadsheet fixture", "utf8");
    await writeFile(join(sandbox.options.root, "report.xlsx"), workbook);
    await expect(sandbox.file(profile, { operation: "read", path: "report.xlsx" })).resolves.toMatchObject({
      kind: "binary",
      path: join(sandbox.options.root, "report.xlsx"),
      mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
  });

  it("can run the system Git toolchain inside the authorized workspace", async () => {
    const result = await run("/usr/bin/git", ["--version"]);
    expect(result).toMatchObject({ type: "exit", exitCode: 0 });
    expect(result.stdout).toContain("git version");
  });

  it("denies command network access unless the permission profile grants it", async () => {
    let hits = 0;
    const server = createServer((_request, response) => {
      hits++;
      response.end("reachable");
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("missing port");
      const url = `http://127.0.0.1:${address.port}`;
      expect(await (await fetch(url)).text()).toBe("reachable");
      const result = await run("/usr/bin/curl", ["--max-time", "2", url]);
      expect(result).toMatchObject({
        type: "sandbox-violation",
        violation: {
          type: "network",
          environmentId: "local:test",
          host: "127.0.0.1",
          port: address.port,
          protocol: "http",
        },
      });
      expect(result.stdout).not.toContain("reachable");
      expect(hits).toBe(1);

      const endpoint = applyAdditionalPermissions(profile, {
        network: {
          endpoints: [
            {
              environmentId: "local:test",
              host: "127.0.0.1",
              port: address.port,
              protocol: "http",
            },
          ],
        },
      });
      const granted = await sandbox.execute({ ...attempt(), permissionProfile: endpoint }, "/usr/bin/curl", [
        "--max-time",
        "2",
        url,
      ]);
      expect(granted).toMatchObject({ type: "exit", exitCode: 0, stdout: "reachable" });
      expect(hits).toBe(2);
      const fileEscape = await sandbox.execute({ ...attempt(), permissionProfile: endpoint }, "/bin/cat", [
        join(directory, "secret"),
      ]);
      expect(fileEscape).toMatchObject({ type: "exit", exitCode: 1, stdout: "" });

      const unrestricted = await sandbox.execute(
        { ...attempt(), permissionProfile: { type: "disabled" } },
        "/usr/bin/curl",
        ["--max-time", "2", url],
      );
      expect(unrestricted).toMatchObject({ type: "exit", exitCode: 0, stdout: "reachable" });
      expect(hits).toBe(3);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });

  it("keeps session sources isolated in managed mode and removes file restrictions in full-access mode", async () => {
    const control = join(sandbox.options.root, "control");
    const root = join(control, "attachments", "session-a");
    const sibling = join(control, "attachments", "session-b");
    await Promise.all([mkdir(root, { recursive: true }), mkdir(sibling, { recursive: true })]);
    const source = join(root, "source.txt");
    const other = join(sibling, "source.txt");
    await Promise.all([writeFile(source, "selected"), writeFile(other, "private")]);
    const managed = (cmd: string, ...args: string[]) =>
      sandbox.execute({ ...attempt(), attachmentRoot: root }, cmd, args);
    expect(await managed("/bin/cat", source)).toMatchObject({ exitCode: 0, stdout: "selected" });
    for (const blocked of [other, join(control, "secret")]) {
      expect(await managed("/bin/cat", blocked)).toMatchObject({ exitCode: 1, stdout: "" });
    }
    const managedWrite = await managed("/bin/sh", "-c", 'printf changed > "$1"', "sh", source);
    expect(managedWrite.type === "exit" && managedWrite.exitCode !== 0).toBe(true);
    expect(await readFile(source, "utf8")).toBe("selected");

    const fullAccess = (cmd: string, ...args: string[]) =>
      sandbox.execute({ ...attempt(), permissionProfile: { type: "disabled" }, attachmentRoot: root }, cmd, args);
    expect(await fullAccess("/bin/cat", other)).toMatchObject({ exitCode: 0, stdout: "private" });
    expect(await fullAccess("/bin/cat", join(control, "secret"))).toMatchObject({
      exitCode: 0,
      stdout: "control state",
    });
  });

  it("keeps concurrent full-access commands isolated during descendant cleanup", async () => {
    const started = join(sandbox.options.scratch, "concurrent-command-started");
    const longRunning = sandbox.execute({ ...attempt(), permissionProfile: { type: "disabled" } }, "/bin/sh", [
      "-c",
      'printf started > "$1"; sleep 1; printf survived',
      "sh",
      started,
    ]);
    await expect.poll(async () => readFile(started, "utf8").catch(() => ""), { timeout: 3000 }).toBe("started");

    const quick = await sandbox.execute({ ...attempt(), permissionProfile: { type: "disabled" } }, "/usr/bin/true", []);
    expect(quick).toMatchObject({ type: "exit", exitCode: 0 });
    expect(await longRunning).toMatchObject({ type: "exit", exitCode: 0, stdout: "survived" });
  });

  it("preserves macOS user services in full-access mode", async () => {
    const result = await sandbox.execute(
      { ...attempt(), permissionProfile: { type: "disabled" } },
      "/usr/bin/security",
      ["list-keychains", "-d", "user"],
    );
    expect(result).toMatchObject({ type: "exit", exitCode: 0 });
  });

  it("runs full-access commands without an inherited Seatbelt policy", async () => {
    const result = await sandbox.execute(
      { ...attempt(), permissionProfile: { type: "disabled" } },
      "/usr/bin/sandbox-exec",
      ["-p", "(version 1)(allow default)", "/usr/bin/true"],
    );
    expect(result).toMatchObject({ type: "exit", exitCode: 0 });
  });

  it("lets full-access commands reach host Unix sockets directly", async () => {
    const socket = join(directory, "host-service.sock");
    const server = createServer((_request, response) => response.end("host-service"));
    await new Promise<void>((resolve) => {
      server.listen(socket, resolve);
    });
    try {
      const result = await sandbox.execute({ ...attempt(), permissionProfile: { type: "disabled" } }, "/usr/bin/curl", [
        "--unix-socket",
        socket,
        "--max-time",
        "2",
        "http://localhost",
      ]);
      expect(result).toMatchObject({ type: "exit", exitCode: 0, stdout: "host-service" });
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });

  it("runs full-access file helpers with current-user filesystem authority", async () => {
    const target = join(sandbox.options.root, "control", "native-file-tool.txt");
    const result = await sandbox.file(
      { type: "disabled" },
      { operation: "write", path: target, content: "native", expectedHash: null },
      undefined,
      undefined,
      "/",
    );
    expect(result).toMatchObject({ hash: expect.stringMatching(/^[a-f0-9]{64}$/u) });
    await expect(readFile(target, "utf8")).resolves.toBe("native");
  });

  it("protects control data even inside an authorized directory", async () => {
    const result = await run("/bin/cat", [join(sandbox.options.root, "control/secret")]);
    expect(result).toMatchObject({ type: "exit" });
    if (result.type !== "exit") throw new Error(`unexpected result: ${result.type}`);
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).not.toContain("control state");
    expect(await run("/bin/cat", [sandbox.options.fileWorker])).toMatchObject({ type: "exit", exitCode: 1 });
    await expect(sandbox.file(profile, { operation: "read", path: "control/secret" })).rejects.toThrow();
  });

  it("rejects a replacement directory before starting another command", async () => {
    const root = sandbox.options.root,
      original = `${root}-original`;
    await rename(root, original);
    await mkdir(root);
    try {
      await expect(run("/usr/bin/true", [])).rejects.toThrow("移动或替换");
    } finally {
      await rm(root, { recursive: true });
      await rename(original, root);
    }
  });

  it("kills detached descendants when their command completes", async () => {
    const script = `const {spawn}=require('node:child_process');const c=spawn('/bin/sleep',['60'],{detached:true,stdio:'ignore'});console.log(c.pid);c.unref()`;
    const result = await run(process.execPath, ["-e", script]);
    expect(result).toMatchObject({ type: "exit", exitCode: 0 });
    const pid = Number(result.stdout.trim());
    expect(pid).toBeGreaterThan(0);
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it("cannot replace an inherited Seatbelt policy", async () => {
    const result = await run("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"]);
    expect(result).toMatchObject({ type: "exit" });
    if (result.type !== "exit") throw new Error(`unexpected result: ${result.type}`);
    expect(result.exitCode).not.toBe(0);
  });

  it("cleans detached children after the runtime parent is killed", async () => {
    const { root, scratch, supervisor, executable, fileWorker } = sandbox.options;
    const marker = `com.comer.local.death.${Date.now()}`;
    if (profile.type !== "managed") throw new Error("expected managed permission profile");
    const { sandbox: launch } = new SandboxManager("macos-seatbelt", scratch).transform(profile, {
      operation: "command",
      env: {},
      command: [executable],
      cwd: root,
    });
    if (launch.type !== "macos-seatbelt") throw new Error("expected Seatbelt");
    const seatbelt = await seatbeltProfile(
      scratch,
      [dirname(executable), dirname(fileWorker)],
      [],
      launch.fileSystem,
      marker,
    );
    const childCode = `const {spawn}=require('node:child_process'); const c=spawn('/bin/sleep',['60'],{detached:true,stdio:'ignore'});console.log(c.pid);setInterval(()=>{},1000)`;
    const code = `const {spawn}=require('node:child_process');const c=spawn(${JSON.stringify(supervisor)},${JSON.stringify([marker, seatbelt, executable, "-e", childCode])},{cwd:${JSON.stringify(root)},stdio:['pipe','inherit','inherit']});setInterval(()=>{},1000)`;
    const parent = spawn(executable, ["-e", code], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: "/usr/bin:/bin" },
    });
    let pid = 0;
    try {
      parent.stdout.on("data", (data: Buffer) => {
        pid = Number(data.toString().trim());
      });
      await expect.poll(() => pid, { timeout: 3000 }).toBeGreaterThan(0);
      parent.kill("SIGKILL");
      await expect
        .poll(
          () => {
            try {
              process.kill(pid, 0);
              return true;
            } catch {
              return false;
            }
          },
          { timeout: 3000 },
        )
        .toBe(false);
    } finally {
      parent.kill("SIGKILL");
      if (pid) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* already reaped */
        }
      }
    }
  });

  it("waits for cleanup when cancelled", async () => {
    const abort = new AbortController();
    const running = run("/bin/sleep", ["60"], undefined, abort.signal);
    setTimeout(() => abort.abort(), 100);
    await expect(running).rejects.toThrow("取消");
  });

  it("returns a distinct timeout with partial output", async () => {
    // Leave enough startup time for the Seatbelt supervisor under the aggregate
    // Vitest worker load; the command still cannot finish before this deadline.
    const result = await run("/bin/sh", ["-c", "printf before; sleep 60"], undefined, undefined, 1_000);
    expect(result).toMatchObject({ type: "timeout", timeoutMs: 1_000 });
    expect(result.stdout).toBe("before");
  });
});
