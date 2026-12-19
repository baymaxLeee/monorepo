import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, normalize, parse, resolve } from "node:path";

export const RUNTIME_HOME_ENV = "COMER_HOME";

export function resolveRuntimeHome(environment: NodeJS.ProcessEnv = process.env, userHome: string = homedir()): string {
  const configured = environment[RUNTIME_HOME_ENV]?.trim();
  const candidate = configured || join(userHome, ".comer");
  if (!isAbsolute(candidate)) throw new Error(`${RUNTIME_HOME_ENV} 必须是绝对路径`);
  const directory = normalize(resolve(candidate));
  if (directory === parse(directory).root) throw new Error(`${RUNTIME_HOME_ENV} 不能指向文件系统根目录`);
  return directory;
}

export function ensureRuntimeHome(home: string) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const directory = realpathSync(home);
  const stat = lstatSync(directory, { bigint: true });
  if (!stat.isDirectory() || Number(stat.uid) !== process.getuid?.() || (stat.mode & 0o022n) !== 0n)
    throw new Error("运行目录必须属于当前用户且不可由其他用户写入");
  return { directory, stat };
}

export function desktopProfileDirectory(runtimeHome: string): string {
  return join(runtimeHome, "desktop");
}

export function scopedSessionDirectory(runtimeHome: string, scope: string): string {
  if (!/^[a-f0-9]{64}$/.test(scope)) throw new Error("本地会话身份分区无效");
  return join(runtimeHome, "sessions", scope);
}

// Directory lock adapted under the MIT license. See LICENSE.local.
// Darwin <sys/fcntl.h>. Node does not export O_EXLOCK.
export const O_EXLOCK = 0x20;
export function holdRuntimeDirectory(directory: string): () => void {
  if (process.platform !== "darwin") throw new Error("本地执行目前仅支持 macOS");
  const path = realpathSync(directory);
  if (path === parse(path).root) throw new Error("本地运行目录不能指向文件系统根目录");
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK | O_EXLOCK,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EAGAIN")
      throw Object.assign(new Error("本地运行目录已被占用"), { code: "EAGAIN" });
    throw error;
  }
  try {
    const open = fstatSync(fd, { bigint: true });
    const named = lstatSync(path, { bigint: true });
    if (named.ino !== open.ino || named.dev !== open.dev || Number(open.uid) !== process.getuid?.())
      throw new Error("本地运行目录被替换或不属于当前用户");
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    closeSync(fd);
  };
}
