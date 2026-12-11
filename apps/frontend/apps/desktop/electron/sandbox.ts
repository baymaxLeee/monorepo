import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, createWriteStream, type WriteStream } from "node:fs";
import { mkdir, open, realpath, rm, stat } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { finished } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";

import {
  type SandboxAttempt,
  type SandboxAttemptResult,
  type ProcessIO,
  ProcessManager,
  SandboxManager,
  type SandboxFileSystem,
  type SandboxOperation,
  compilePermissionProfile,
  protectedMetadataNames,
  type PermissionProfile,
} from "@repo/agent-runtime";

import basePolicy from "../native/seatbelt/seatbelt_base_policy.sbpl?raw";
import networkPolicy from "../native/seatbelt/seatbelt_network_policy.sbpl?raw";
import preferencesPolicy from "../native/seatbelt/seatbelt_preferences_policy.sbpl?raw";
import platformDefaults from "../native/seatbelt/seatbelt_read_only_platform_defaults.sbpl?raw";
import { ManagedNetworkProxy } from "./runtime/network-proxy";

const NATIVE_EXECUTION = "--native";

export function within(root: string, target: string): boolean {
  const path = relative(root, target);
  return path === "" || (path !== ".." && !path.startsWith("../") && !isAbsolute(path));
}

function quote(value: string): string {
  if (/[\x00-\x1f]/.test(value)) throw new Error("目录包含不支持的控制字符");
  return JSON.stringify(value);
}

async function resolvedPolicyPaths(path: string): Promise<string[]> {
  try {
    const physical = await realpath(path);
    return physical === path ? [path] : [path, physical];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = dirname(path);
    if (parent === path) return [path];
    const ancestors = await resolvedPolicyPaths(parent);
    return ancestors.map((ancestor) => join(ancestor, basename(path)));
  }
}

async function linkedGitDirectory(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!file) return;
  try {
    if (!(await file.stat()).isFile()) return;
    const pointer = /^gitdir\s*:\s*(.+)$/u.exec((await file.readFile("utf8")).trim());
    return pointer ? resolve(dirname(path), pointer[1].trim()) : undefined;
  } finally {
    await file.close();
  }
}

export async function seatbeltProfile(
  scratch: string,
  runtimePaths: string[],
  protectedPaths: string[],
  fileSystem: SandboxFileSystem,
  marker = "com.monorepo.desktop.test",
  attachmentRoot?: string,
  networkProxyPort?: number,
  operation: SandboxOperation = "command",
): Promise<string> {
  const ownershipDenial = `${marker}.ownership-denied`;
  const protectedRules = protectedPaths.flatMap((path) => {
    const subtree = `(subpath ${quote(path)})`;
    if (attachmentRoot && within(path, attachmentRoot)) {
      return [
        `(deny file-read* (require-all ${subtree} (require-not (subpath ${quote(attachmentRoot)}))))`,
        `(deny file-write* ${subtree})`,
      ];
    }
    return [`(deny file-read* file-write* ${subtree})`];
  });
  const readPaths = [
    "/System",
    "/usr/bin",
    "/usr/lib",
    "/usr/share",
    "/bin",
    "/sbin",
    "/Library/Apple",
    "/Library/Developer/CommandLineTools",
    "/Applications/Xcode.app/Contents/Developer",
    "/private/var/db/xcode_select_link",
    "/private/var/db/dyld",
    "/private/etc/ssl",
    "/private/etc/hosts",
    "/private/etc/resolv.conf",
    "/private/etc/services",
    ...runtimePaths,
    ...(attachmentRoot ? [attachmentRoot] : []),
    scratch,
  ];
  const fileRules: string[] = [];
  const anchors = new Set<string>();
  const gitdirWriteDenials = new Set<string>();
  if (fileSystem.type === "unrestricted") fileRules.push("(allow file-read* file-write*)");
  else {
    const writableRoots = fileSystem.entries.filter((entry) => entry.access === "write").map((entry) => entry.path);
    for (const entry of fileSystem.entries) {
      const paths = await resolvedPolicyPaths(entry.path);
      if (entry.access === "read" && basename(entry.path) === ".git") {
        const pointed = await linkedGitDirectory(entry.path);
        if (pointed && !fileSystem.entries.some((candidate) => candidate.path === pointed)) {
          for (const resolved of await resolvedPolicyPaths(pointed)) {
            if (writableRoots.some((root) => within(root, resolved)) || within(scratch, resolved))
              gitdirWriteDenials.add(resolved);
          }
        }
      }
      for (const path of new Set(paths)) {
        const target = `(subpath ${quote(path)})`;
        if (entry.access === "deny") fileRules.push(`(deny file-read* file-write* ${target})`);
        else if (entry.access === "write") fileRules.push(`(allow file-read* file-write* ${target})`);
        else {
          fileRules.push(`(allow file-read* ${target})`);
          if (path !== "/" && (writableRoots.some((root) => within(root, path)) || within(scratch, path))) {
            fileRules.push(`(deny file-write* (literal ${quote(path)}) ${target})`);
          }
        }
        if (entry.access !== "write" && path !== "/") {
          for (let parent = path; writableRoots.some((root) => within(root, parent)); parent = dirname(parent)) {
            anchors.add(parent);
            if (parent === "/") break;
          }
        }
        if (entry.access === "read" && protectedMetadataNames.some((name) => name === basename(path))) {
          const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          fileRules.push(`(deny file-write* (regex #${quote(`^${escaped}(/.*)?$`)}))`);
        }
      }
    }
  }
  const fullRead =
    fileSystem.type === "unrestricted" ||
    (fileSystem.entries.some((entry) => entry.path === "/" && entry.access !== "deny") &&
      !fileSystem.entries.some((entry) => entry.access === "deny"));
  const fullWrite =
    fileSystem.type === "unrestricted" ||
    (fileSystem.entries.some((entry) => entry.path === "/" && entry.access === "write") &&
      fileSystem.entries.every((entry) => entry.access === "write"));
  return [
    basePolicy,
    ...(fullRead && !protectedPaths.length ? [preferencesPolicy] : []),
    ...(!fullRead && operation === "file-system-helper" ? [platformDefaults] : []),
    ...(networkProxyPort === undefined
      ? []
      : [
          networkPolicy,
          `(allow network-outbound (remote ip ${quote(`localhost:${networkProxyPort}`)}))`,
          // Apple's curl evaluates the server certificate through this native trust service.
          '(allow mach-lookup (global-name "com.apple.TrustEvaluationAgent"))',
        ]),

    `(allow mach-lookup (global-name ${quote(marker)}))`,
    `(deny mach-lookup (global-name ${quote(ownershipDenial)}))`,
    "(allow file-read-metadata)",
    '(allow file-read* (literal "/"))',
    `(allow file-read* ${readPaths.map((p) => `(subpath ${quote(p)})`).join(" ")})`,
    ...fileRules,
    '(allow file-read* file-write-data (literal "/dev/null") (literal "/dev/zero") (literal "/dev/random") (literal "/dev/urandom"))',
    '(allow mach-lookup (global-name "com.apple.system.logger") (global-name "com.apple.system.notification_center"))',
    ...Array.from(gitdirWriteDenials, (path) => `(deny file-write* (literal ${quote(path)}) (subpath ${quote(path)}))`),
    '(deny mach-lookup (xpc-service-name-prefix ""))',
    ...(!fullWrite || protectedPaths.length ? ["(deny system-fcntl (fcntl-command 80 110))"] : []),
    ...protectedRules,
    ...Array.from(anchors, (path) => `(deny file-write-unlink (literal ${quote(path)}))`),
  ].join("\n");
}

function commandEnvironment(
  base: NodeJS.ProcessEnv,
  scratch: string,
  native: boolean,
  proxyUrl?: string,
): NodeJS.ProcessEnv {
  const environment = { ...base };
  environment.PATH ||= "/usr/bin:/bin:/usr/sbin:/sbin";
  environment.HOME = environment.HOME || homedir();
  environment.TMPDIR = native ? environment.TMPDIR || tmpdir() : scratch;
  environment.LANG ||= "en_US.UTF-8";
  if (native) return environment;
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) {
    if (proxyUrl) environment[key] = proxyUrl;
    else delete environment[key];
  }
  environment.NO_PROXY = environment.no_proxy = "";
  delete environment.ALL_PROXY;
  delete environment.all_proxy;
  return environment;
}

function environmentSnapshot(output: string, marker: string): NodeJS.ProcessEnv {
  const boundary = `\0${marker}\0`;
  const start = output.indexOf(boundary);
  const end = output.indexOf(boundary, start + boundary.length);
  if (start < 0 || end < 0) throw new Error("登录 shell 未返回环境快照");
  const environment: NodeJS.ProcessEnv = {};
  for (const entry of output.slice(start + boundary.length, end).split("\0")) {
    const separator = entry.indexOf("=");
    if (separator > 0) environment[entry.slice(0, separator)] = entry.slice(separator + 1);
  }
  return environment;
}

export interface SandboxOptions {
  root: string;
  scratch: string;
  supervisor: string;
  executable: string;
  fileWorker: string;
  protectedPaths: string[];
  runtimePaths?: string[];
}
export class LocalSandbox {
  private readonly manager: SandboxManager<"macos-seatbelt">;
  private identity: { dev: number; ino: number } | null = null;
  private active = new Set<() => void>();
  private environment: NodeJS.ProcessEnv = { ...process.env };
  readonly shell = userInfo().shell || process.env.SHELL || "/bin/zsh";
  readonly processes = new ProcessManager();
  constructor(readonly options: SandboxOptions) {
    this.manager = new SandboxManager("macos-seatbelt", options.scratch);
  }

  async initialize() {
    if (process.platform !== "darwin") throw new Error("本地执行目前仅支持 macOS + Seatbelt");
    const root = await realpath(this.options.root);
    if (root !== this.options.root) throw new Error("工作目录授权已变化，请重新选择目录");
    this.identity = await stat(root);
    const profile = compilePermissionProfile(":workspace", { workspaceRoots: [this.options.root] }).profile;
    const result = await this.processes.run((process, abortSignal) =>
      this.execute(
        {
          attempt: 1,
          environmentId: "desktop:initialize",
          permissionProfile: profile,
          process,
          abortSignal,
        },
        "/usr/bin/true",
        [],
        undefined,
        undefined,
        10_000,
      ),
    );
    if (result.type !== "exit" || result.exitCode !== 0) {
      throw new Error(`Seatbelt 启动自检失败：${result.stderr || result.type}`);
    }
    const marker = `MONOREPO_ENV_${randomUUID().replaceAll("-", "")}`;
    const snapshot = await this.processes.run((process, abortSignal) =>
      this.execute(
        {
          attempt: 1,
          environmentId: "desktop:initialize",
          permissionProfile: profile,
          process,
          abortSignal,
        },
        this.shell,
        ["-ilc", `/usr/bin/printf '\\0${marker}\\0'; /usr/bin/env -0; /usr/bin/printf '\\0${marker}\\0'`],
        undefined,
        undefined,
        10_000,
      ),
    );
    if (snapshot.type !== "exit" || snapshot.exitCode !== 0) {
      throw new Error(`登录 shell 环境初始化失败：${snapshot.stderr || snapshot.type}`);
    }
    const loginEnvironment = environmentSnapshot(snapshot.stdout, marker);
    // The probe's short-lived proxy belongs to that process, never to the next launch.
    for (const key of [
      "http_proxy",
      "https_proxy",
      "all_proxy",
      "no_proxy",
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "NO_PROXY",
    ]) {
      if (this.environment[key] === undefined) delete loginEnvironment[key];
      else loginEnvironment[key] = this.environment[key];
    }
    this.environment = {
      ...loginEnvironment,
      TMPDIR: this.environment.TMPDIR || tmpdir(),
    };
  }

  async execute(
    attempt: SandboxAttempt & { operation?: SandboxOperation; attachmentRoot?: string; maxOutputBytes?: number },
    command: string,
    args: string[],
    input?: string,
    signal?: AbortSignal,
    timeoutMs?: number,
    io?: ProcessIO,
    cwd?: string,
  ): Promise<SandboxAttemptResult> {
    const operationSignal = signal ? AbortSignal.any([signal, attempt.abortSignal]) : attempt.abortSignal;
    operationSignal.throwIfAborted();
    const current = await stat(this.options.root);
    if (
      !this.identity ||
      current.dev !== this.identity.dev ||
      current.ino !== this.identity.ino ||
      (await realpath(this.options.root)) !== this.options.root
    )
      throw new Error("工作目录已被移动或替换，请重新授权");
    const workingDirectory = cwd
      ? await realpath(isAbsolute(cwd) ? cwd : resolve(this.options.root, cwd))
      : this.options.root;
    const marker = `com.monorepo.desktop.run.${randomUUID()}`;
    const wrapped = this.manager.transform(attempt.permissionProfile, {
      operation: attempt.operation ?? "command",
      command: [command, ...args],
      env: this.environment,
      cwd: workingDirectory,
    });
    const launch = wrapped.sandbox;
    let terminateDenied = () => {};
    const networkProxy =
      launch.type !== "none" && launch.network
        ? await ManagedNetworkProxy.open(
            attempt.environmentId,
            launch.network,
            () => terminateDenied(),
            attempt.reviewNetwork,
          )
        : undefined;
    try {
      const launchPolicy =
        launch.type === "none"
          ? NATIVE_EXECUTION
          : await seatbeltProfile(
              this.options.scratch,
              [this.options.executable, dirname(this.options.fileWorker), ...(this.options.runtimePaths ?? [])],
              attempt.permissionProfile.type === "disabled" ? [] : this.options.protectedPaths,
              launch.fileSystem,
              marker,
              attempt.attachmentRoot,
              networkProxy?.port,
              attempt.operation ?? "command",
            );
      let retainedOutput: WriteStream | undefined;
      let retainedOutputDone: Promise<void> | undefined;
      if (io && attempt.attachmentRoot) {
        const outputDirectory = join(attempt.attachmentRoot, ".runtime-output");
        await mkdir(outputDirectory, { recursive: true, mode: 0o700 });
        const outputPath = join(outputDirectory, `${randomUUID()}.log`);
        retainedOutput = createWriteStream(outputPath, { flags: "wx", mode: 0o400 });
        await new Promise<void>((accept, reject) => {
          retainedOutput!.once("open", () => accept());
          retainedOutput!.once("error", reject);
        });
        retainedOutputDone = finished(retainedOutput);
        void retainedOutputDone.catch(() => undefined);
        try {
          io.retainOutput({ path: outputPath });
        } catch (error) {
          retainedOutput.destroy();
          await retainedOutputDone.catch(() => undefined);
          await rm(outputPath, { force: true });
          throw error;
        }
      }
      return await new Promise<SandboxAttemptResult>((resolve, reject) => {
        const child = spawn(
          this.options.supervisor,
          [marker, launchPolicy, ...(io?.tty ? ["--pty"] : []), ...wrapped.command],
          {
            cwd: wrapped.cwd,
            stdio: ["pipe", "pipe", "pipe"],
            env: commandEnvironment(wrapped.env, this.options.scratch, launch.type === "none", networkProxy?.url),
          },
        );
        const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
        let stdout = "",
          stderr = "",
          diagnostic = "",
          bytes = 0,
          failure: Error | undefined,
          timedOut = false;
        const stop = (error = new Error("执行已取消")) => {
          failure ??= error;
          child.stdin.destroy();
        };
        terminateDenied = () => child.stdin.destroy();
        retainedOutput?.on("error", (error) => {
          stop(new Error(`完整命令输出保留失败：${error.message}`, { cause: error }));
        });
        retainedOutput?.on("drain", () => {
          if (!failure && !operationSignal.aborted) {
            child.stdout.resume();
            child.stderr.resume();
          }
        });
        const cancel = () => stop();
        this.active.add(cancel);
        if (io?.tty)
          io.stdin(
            (chars) =>
              new Promise<void>((accept, fail) => {
                child.stdin.write(chars, (error) => (error ? fail(error) : accept()));
              }),
          );
        const timeout =
          timeoutMs === undefined
            ? undefined
            : setTimeout(() => {
                timedOut = true;
                child.stdin.destroy();
              }, timeoutMs);
        operationSignal.addEventListener("abort", cancel, { once: true });
        let cleaned = false;
        const cleanup = async () => {
          if (cleaned) return;
          cleaned = true;
          if (timeout) clearTimeout(timeout);
          operationSignal.removeEventListener("abort", cancel);
          this.active.delete(cancel);
        };
        const collect = (chunk: Buffer, channel: "stdout" | "stderr") => {
          if (io) {
            if (retainedOutput && !retainedOutput.write(chunk)) {
              child.stdout.pause();
              child.stderr.pause();
            }
            const fragment = decoders[channel].write(chunk);
            io.output(fragment);
            if (channel === "stderr" || io.tty) diagnostic = (diagnostic + fragment).slice(-8192);
            return;
          }
          bytes += chunk.byteLength;
          if (bytes > (attempt.maxOutputBytes ?? 8 * 1024 * 1024)) {
            stop(new Error("输出超过允许大小，请将结果写入工作文件"));
            return;
          }
          if (channel === "stdout") stdout += decoders.stdout.write(chunk);
          else stderr += decoders.stderr.write(chunk);
        };
        child.stdout.on("data", (chunk: Buffer) => collect(chunk, "stdout"));
        child.stderr.on("data", (chunk: Buffer) => collect(chunk, "stderr"));
        child.stdin.on("error", () => {
          /* Closing child input is normal at command completion. */
        });
        child.once("error", (error) => {
          retainedOutput?.destroy();
          void cleanup().then(() => reject(error), reject);
        });
        child.once("close", (code) => {
          retainedOutput?.end();
          const finish = async () => {
            await cleanup();
            if (failure) {
              reject(failure);
              return;
            }
            const output = { stdout: stdout + decoders.stdout.end(), stderr: stderr + decoders.stderr.end() };
            if (io) io.output(output.stdout + output.stderr);
            const errorText = io ? diagnostic : output.stderr;
            if (timedOut) resolve({ type: "timeout", timeoutMs: timeoutMs!, ...output });
            else if (code === 70)
              resolve({ type: "sandbox-unavailable", message: errorText || "Seatbelt unavailable", ...output });
            else if (networkProxy?.violation) {
              resolve({ type: "sandbox-violation", violation: networkProxy.violation, ...output });
            } else resolve({ type: "exit", exitCode: code ?? 128, ...output });
          };
          if (retainedOutputDone) {
            void retainedOutputDone.then(
              () => finish(),
              (error) => {
                reject(new Error(`完整命令输出保留失败：${error.message}`, { cause: error }));
              },
            );
          } else void finish();
        });
        if (input) child.stdin.write(`${input}\n`);
        if (operationSignal.aborted) cancel();
      });
    } finally {
      await networkProxy?.close();
    }
  }

  async file(
    permissionProfile: PermissionProfile,
    operation: Record<string, unknown>,
    signal?: AbortSignal,
    attachmentRoot?: string,
    root = this.options.root,
  ): Promise<unknown> {
    const result = await this.processes.run((process, abortSignal) =>
      this.execute(
        {
          attempt: 1,
          environmentId: "desktop:file",
          operation: "file-system-helper",
          permissionProfile,
          attachmentRoot,
          // Text reads are capped at 2 MiB; binary reads return metadata only.
          maxOutputBytes: 2 * 1024 * 1024 + 64 * 1024,
          process,
          abortSignal,
        },
        this.options.executable,
        [this.options.fileWorker],
        JSON.stringify({ ...operation, root, attachmentRoot }),
        signal,
        30_000,
      ),
    );
    if (result.type !== "exit" || result.exitCode !== 0) {
      throw new Error(
        result.stderr.trim() || (result.type === "sandbox-violation" ? "文件操作被 sandbox 拒绝" : "文件操作被拒绝"),
      );
    }
    return JSON.parse(result.stdout);
  }
  cancel() {
    this.processes.closeAll();
    for (const stop of this.active) stop();
  }
}
