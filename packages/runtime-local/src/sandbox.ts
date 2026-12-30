import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, createWriteStream, type WriteStream } from "node:fs";
import { access, mkdir, realpath, rm } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { finished } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";

import {
  type SandboxAttempt,
  type SandboxAttemptResult,
  type ProcessIO,
  ProcessManager,
  SandboxManager,
  type SandboxOperation,
  compilePermissionProfile,
  reviewPermissionProfile,
  type PermissionProfile,
} from "@repo/runtime-core";

import { ManagedNetworkProxy } from "./runtime/network-proxy";
import { seatbeltProfile } from "./sandboxing/seatbelt";
import { bindWorkspaceDirectory, type WorkspaceDirectory } from "./workspace-grants";

const NATIVE_EXECUTION = "--native";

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
  private directory?: WorkspaceDirectory;
  private active = new Set<() => void>();
  private readonly environment: NodeJS.ProcessEnv = { ...process.env };
  private shellEnvironment?: NodeJS.ProcessEnv;
  readonly shell = userInfo().shell || process.env.SHELL || "/bin/zsh";
  readonly processes = new ProcessManager();
  constructor(readonly options: SandboxOptions) {
    this.manager = new SandboxManager("macos-seatbelt", options.scratch);
  }

  get workspace() {
    if (!this.directory) throw new Error("工作目录尚未授权");
    return this.directory;
  }

  async initialize() {
    if (process.platform !== "darwin") throw new Error("本地执行目前仅支持 macOS + Seatbelt");
    this.directory = await bindWorkspaceDirectory(this.options.root);
    const profile = compilePermissionProfile(":workspace", { workspaceRoots: [this.options.root] }).profile;
    const result = await this.processes.run((process, abortSignal) =>
      this.execute(
        {
          attempt: 1,
          environmentId: "local:initialize",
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
  }

  // Called under the workspace queue, after command authorization. Only a
  // successful capture is shared by later commands in this workspace.
  async prepareShell(signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.shellEnvironment) return;
    const profile = compilePermissionProfile(":workspace", { workspaceRoots: [this.options.root] }).profile;
    const marker = `COMER_ENV_${randomUUID().replaceAll("-", "")}`;
    const snapshot = await this.processes.run((process, abortSignal) =>
      this.execute(
        {
          attempt: 1,
          environmentId: "local:shell",
          permissionProfile: profile,
          process,
          abortSignal,
        },
        this.shell,
        ["-ilc", `/usr/bin/printf '\\0${marker}\\0'; /usr/bin/env -0; /usr/bin/printf '\\0${marker}\\0'`],
        undefined,
        signal,
        10_000,
      ),
    );
    signal.throwIfAborted();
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
    this.shellEnvironment = {
      ...loginEnvironment,
      PATH: loginEnvironment.PATH || "/usr/bin:/bin:/usr/sbin:/sbin",
      TMPDIR: this.environment.TMPDIR || tmpdir(),
    };
  }

  async runReviewCommand(command: string, parent: PermissionProfile, signal: AbortSignal) {
    signal.throwIfAborted();
    const permissionProfile = reviewPermissionProfile(parent);
    return this.processes.run((process, abortSignal) =>
      this.execute(
        {
          process,
          abortSignal,
          permissionProfile,
          attempt: 1,
          environmentId: "local:review",
          env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
        },
        "/bin/bash",
        ["--noprofile", "--norc", "-c", command],
        undefined,
        signal,
      ),
    );
  }

  async execute(
    attempt: SandboxAttempt & {
      operation?: SandboxOperation;
      env?: NodeJS.ProcessEnv;
      attachmentRoot?: string;
      shellClis?: readonly string[];
      maxOutputBytes?: number;
    },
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
    await this.workspace.verify();
    const workingDirectory = cwd
      ? await realpath(isAbsolute(cwd) ? cwd : resolve(this.options.root, cwd))
      : this.options.root;
    const marker = `com.comer.local.run.${randomUUID()}`;
    const env =
      attempt.env ??
      (attempt.operation === "file-system-helper" ? this.environment : (this.shellEnvironment ?? this.environment));
    const shellBins: string[] = [];
    for (const key of attempt.shellClis ?? []) {
      const directory = join(dirname(this.options.fileWorker), "bin", key);
      if (directory.includes(delimiter) || !/^[a-z0-9][a-z0-9._-]*@[0-9][a-zA-Z0-9.+-]*$/u.test(key))
        throw new Error("插件命令目录无效");
      await access(join(directory, key.split("@")[0]!), constants.X_OK);
      shellBins.push(directory);
    }
    const wrapped = this.manager.transform(attempt.permissionProfile, {
      operation: attempt.operation ?? "command",
      command: [command, ...args],
      env: shellBins.length ? { ...env, PATH: [...shellBins, env.PATH].join(delimiter) } : env,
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
              [this.options.executable, ...(this.options.runtimePaths ?? [])],
              attempt.permissionProfile.type === "disabled" ? [] : this.options.protectedPaths,
              launch.fileSystem,
              marker,
              attempt.attachmentRoot,
              networkProxy?.port,
              attempt.operation === "file-system-helper" ? this.options.fileWorker : undefined,
              shellBins,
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
        if (io)
          child.once("spawn", () => {
            io.started(
              io.tty
                ? (chars) =>
                    new Promise<void>((accept, fail) => {
                      child.stdin.write(chars, (error) => (error ? fail(error) : accept()));
                    })
                : undefined,
            );
          });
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
          environmentId: "local:file",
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
