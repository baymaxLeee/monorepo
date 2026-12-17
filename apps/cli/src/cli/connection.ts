import { scheduleRefresh, TransientAuthError, withAccessRecovery } from "@repo/runtime-local/auth";
import type { LocalEvent, LocalStream } from "@repo/runtime-local/bridge";
import { LocalClient } from "@repo/runtime-local/client";
import { resolveRuntimeHome } from "@repo/runtime-local/home";

import { providers } from "../core/model-registry.ts";
import { platformLogin, type CliLogin } from "./auth-login.ts";

export function sessionConnection(
  origin: string,
  signal: AbortSignal,
  needsConnection: boolean,
  emit: (event: LocalEvent & { source?: symbol }) => void,
) {
  const grant = ({ accessToken, expiresAt }: CliLogin) => ({ origin, accessToken, expiresAt });
  // Ignore late frames from the previous socket when navigating.
  async function open(auth: CliLogin) {
    const source = Symbol();
    const opened = await LocalClient.open(
      __dirname,
      resolveRuntimeHome(),
      grant(auth),
      (event) => emit({ ...event, source }),
      { expectedScope: auth.expectedScope, signal },
    );
    return { source, auth, opened };
  }
  type Connection = Awaited<ReturnType<typeof open>>;
  let active: Connection | undefined;
  async function syncAuthorization(connection: Connection, login: CliLogin) {
    if (connection.auth.accessToken !== login.accessToken || connection.auth.expiresAt !== login.expiresAt) {
      await connection.opened.authorize(grant(login));
      connection.auth = login;
    }
  }
  async function restore(auth: CliLogin) {
    active = await open(auth);
  }
  const { authenticate, logout } = platformLogin(origin, signal, needsConnection ? restore : undefined);

  let login: CliLogin;
  let renewal: Promise<CliLogin> | undefined;
  let cancelRefresh: (() => void) | undefined;

  async function start(interactive: boolean) {
    login = await authenticate(interactive);
    // A peer may rotate the token during the handshake.
    if (active) await syncAuthorization(active, login);
    if (!signal.aborted) schedule();
  }

  function schedule() {
    cancelRefresh = scheduleRefresh(Date.parse(login.expiresAt), () => {
      void refresh().catch((error: unknown) => {
        if (signal.aborted) return;
        if (error instanceof TransientAuthError && Date.parse(login.expiresAt) > Date.now()) return schedule();
        emit({
          type: "runtime-error",
          message: error instanceof Error ? error.message : "登录续期失败，请重新登录并恢复会话",
        });
      });
    });
  }

  function refresh(rejectedToken?: string) {
    if (renewal) return renewal;
    cancelRefresh?.();
    renewal = authenticate(false, rejectedToken)
      .then(async (next) => {
        if (active) await syncAuthorization(active, next);
        login = next;
        if (!signal.aborted) schedule();
        return next;
      })
      .finally(() => {
        renewal = undefined;
      });
    return renewal;
  }

  function recover({ accessToken }: CliLogin) {
    return login.accessToken === accessToken ? refresh(accessToken) : Promise.resolve(login);
  }

  function load(cancel?: AbortSignal) {
    const request = cancel ? AbortSignal.any([cancel, signal]) : signal;
    return withAccessRecovery(login, (current) => providers(origin, current.accessToken, request), recover);
  }

  // Prepare and authorize a candidate before switching the source accepted by the event queue.
  async function replace(id?: string, notice?: (message: string) => void) {
    const candidate = await withAccessRecovery(login, open, recover);
    const next = candidate.opened;
    try {
      const stream = id ? await next.call<LocalStream>("openStream", id) : undefined;
      await renewal;
      signal.throwIfAborted();
      await syncAuthorization(candidate, login);
      if (!next.connected || signal.aborted) throw new Error("本地连接已关闭");
      const previous = active?.opened;
      active = candidate;
      await previous?.close().catch(() => notice?.("旧会话连接已断开"));
      return { client: next, stream };
    } catch (error) {
      await next.close().catch(() => {});
      throw error;
    }
  }

  let opening: Promise<LocalClient> | undefined;
  function connection() {
    if (active) return Promise.resolve(active.opened);
    opening ??= replace()
      .then(({ client }) => client)
      .finally(() => {
        opening = undefined;
      });
    return opening;
  }

  async function close() {
    cancelRefresh?.();
    await Promise.allSettled([opening, renewal]);
    await active?.opened.close();
  }
  return {
    start,
    logout,
    load,
    connection,
    replace,
    close,
    get source() {
      return active?.source;
    },
  };
}
