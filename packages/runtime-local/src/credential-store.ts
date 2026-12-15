import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

import { z } from "zod";

import { sessionSchema, TransientAuthError } from "./auth";
import { ensureRuntimeHome, holdRuntimeDirectory, resolveRuntimeHome } from "./runtime-home";

// Adapted from the Apache-2.0 credential storage transactions. See NOTICE.
const owner = z.object({ origin: z.string(), generation: z.uuid() });
export const credential = owner.extend({
  session: sessionSchema,
  cookie: z.string().regex(/^[\w.-]+=[\w-]+$/),
});
export type Credential = z.infer<typeof credential>;
// A pending login owns no credentials. Removing its generation on logout
// prevents a delayed browser callback from signing the user back in.
const record = z.union([credential, owner.extend({ pending: z.literal(true) }).strict()]);
export type LoginRecord = z.infer<typeof record>;

async function privateDirectory(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
    throw new Error("请检查登录目录权限");
}

async function locked<T>(dir: string, signal: AbortSignal, run: (waited: boolean) => Promise<T>, timeout = 5_000) {
  const deadline = performance.now() + timeout;
  let release;
  let waited = false;
  while (!release) {
    signal.throwIfAborted();
    try {
      release = holdRuntimeDirectory(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error;
      if (performance.now() >= deadline) throw new TransientAuthError();
      waited = true;
      await delay(10, undefined, { signal });
    }
  }
  try {
    return await run(waited);
  } finally {
    release();
  }
}

async function read(path: string, origin: string, forLogout = false) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw new Error("请检查登录凭据权限");
    },
  );
  if (!file) return;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 || stat.nlink !== 1)
      throw new Error("请检查登录凭据权限");
    const raw = await file.readFile("utf8");
    let current: LoginRecord;
    try {
      current = record.parse(JSON.parse(raw));
    } catch {
      if (forLogout) return;
      throw new Error("无法读取登录凭据，请检查 " + path);
    }
    if (current.origin !== origin) throw new Error("登录平台不匹配");
    return current;
  } finally {
    await file.close();
  }
}

async function save(path: string, value: LoginRecord, signal: AbortSignal) {
  const temp = path + "." + randomUUID();
  try {
    await writeFile(temp, JSON.stringify(value), { mode: 0o600, flag: "wx", flush: true });
    signal.throwIfAborted();
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

export async function credentialStore(origin: string, signal: AbortSignal) {
  const { directory } = ensureRuntimeHome(resolveRuntimeHome());
  const auth = join(directory, "auth");
  const dir = join(auth, createHash("sha256").update(origin).digest("hex"));
  const path = join(dir, "session.json");
  await privateDirectory(auth);
  await privateDirectory(dir);

  return {
    load: () => locked(dir, signal, () => read(path, origin)),
    // No commit lock is held during browser consent. An abandoned lock is
    // released by the OS if the initiating process exits.
    async consent<T>(cancel: AbortSignal, run: (waited: boolean) => Promise<T>) {
      const guard = join(dir, "consent");
      await privateDirectory(guard);
      return locked(guard, cancel, run, Infinity);
    },
    async rotate<T>(run: () => Promise<T>) {
      const guard = join(dir, "refresh");
      await privateDirectory(guard);
      return locked(guard, signal, run, Infinity);
    },
    async compareAndSave(expected: LoginRecord | undefined, next?: LoginRecord, commitSignal = signal) {
      return locked(dir, commitSignal, async () => {
        if (!isDeepStrictEqual(await read(path, origin), expected)) return false;
        commitSignal.throwIfAborted();
        if (next) await save(path, next, commitSignal);
        else await rm(path, { force: true });
        return true;
      });
    },
    async deleteForLogout(check: (current: Credential) => void) {
      return locked(dir, signal, async () => {
        const current = await read(path, origin, true);
        const grant = current && "session" in current ? current : undefined;
        if (grant) check(grant);
        await rm(path, { force: true });
        return grant;
      });
    },
  };
}
