import { scheduleRefresh, sessionScope, TransientAuthError, type Session } from "@repo/runtime-local/auth";
import type { DesktopRefreshResult, LocalEvent } from "@repo/runtime-local/bridge";
import type { LocalClient } from "@repo/runtime-local/client";
import { type nativeLogin, WorkspaceDenied } from "@repo/runtime-local/native-login";
import type { LocalMethod } from "@repo/runtime-local/protocol";

type Client = Pick<LocalClient, "authorize" | "connected" | "close" | "call">;
type Login = { origin: string; accessToken: string; expiresAt: string };
type Connect = (login: Login, scope: string, emit: (event: LocalEvent) => void) => Promise<Client>;
type Connection = {
  client?: Client;
  authorized?: Login;
  pending?: Promise<Client>;
};
type Identity = {
  scope: string;
  login: Login;
  connection?: Connection;
};

export class PlatformSession {
  private identity?: Identity;
  private pending?: Promise<Session>;
  private cancelRefresh?: () => void;
  private rejected?: string;

  constructor(
    private readonly origin: string,
    private readonly native: ReturnType<typeof nativeLogin>,
    private readonly connect: Connect,
    private readonly emit: (event: LocalEvent) => void,
    private readonly clearPreviews: () => void,
  ) {}

  private valid(identity?: Identity): identity is Identity {
    return (
      !!identity &&
      this.identity === identity &&
      this.rejected !== identity.login.accessToken &&
      Date.parse(identity.login.expiresAt) > Date.now()
    );
  }

  private disconnect(identity: Identity, connection: Connection) {
    if (identity.connection !== connection) return;
    identity.connection = undefined;
    this.clearPreviews();
    return connection.client?.close().catch(() => undefined);
  }

  clear() {
    this.cancelRefresh?.();
    this.pending = undefined;
    const previous = this.identity;
    this.identity = undefined;
    this.rejected = undefined;
    return previous?.connection ? this.disconnect(previous, previous.connection) : undefined;
  }

  async logout() {
    await Promise.all([this.clear(), this.native.logout()]);
  }

  private update(load: () => Promise<Session>, replace = false) {
    this.cancelRefresh?.();
    const operation: Promise<Session> = load()
      .then((session) => {
        if (this.pending !== operation) throw new Error("登录身份已改变");
        const { accessToken, expiresAt, user } = session;
        const scope = sessionScope(this.origin, user);
        if (!scope || accessToken === this.rejected || Date.parse(expiresAt) <= Date.now())
          throw new Error("请先登录并选择有效团队");
        const login = { origin: this.origin, accessToken, expiresAt };
        const previous = this.identity;
        if (replace || !previous || previous.scope !== scope) {
          if (previous?.connection) void this.disconnect(previous, previous.connection);
          this.identity = { scope, login };
        } else if (previous.login.accessToken !== accessToken || previous.login.expiresAt !== expiresAt) {
          previous.login = login;
          // Renew a live subscription even when the renderer is idle. Local
          // availability has no bearing on platform sign-in or token rotation.
          if (previous.connection) void this.ready(previous).catch(() => {});
        }
        this.rejected = undefined;
        return session;
      })
      .catch((error: unknown) => {
        if (
          this.pending === operation &&
          !((error instanceof TransientAuthError || error instanceof WorkspaceDenied) && this.valid(this.identity))
        )
          void this.clear();
        throw error;
      })
      .finally(() => {
        if (this.pending !== operation) return;
        this.pending = undefined;
        if (this.valid(this.identity))
          this.cancelRefresh = scheduleRefresh(Date.parse(this.identity.login.expiresAt), () => void this.refresh());
      });
    this.pending = operation;
    return operation;
  }

  login(open: (url: string) => Promise<void>, signal: AbortSignal) {
    return this.update(() => this.native.authenticate(open, undefined, signal), true);
  }

  switchWorkspace(id: string) {
    return this.update(() => this.native.switchWorkspace(id), true);
  }

  async refresh(rejectedToken?: string): Promise<DesktopRefreshResult> {
    if (rejectedToken && this.identity?.login.accessToken === rejectedToken) this.rejected = rejectedToken;
    try {
      const session = await (this.pending ?? this.update(() => this.native.authenticate(undefined, rejectedToken)));
      return { status: "ok", session };
    } catch (error) {
      return { status: error instanceof TransientAuthError ? "transient" : "signed-out" };
    }
  }

  private async establish(identity: Identity, connection: Connection) {
    const active = () => this.valid(identity) && identity.connection === connection;
    const publish = (event: LocalEvent) => {
      if (!active() || !connection.client) return;
      if (!connection.client.connected) void this.disconnect(identity, connection);
      this.emit(event);
    };
    try {
      while (active()) {
        const login = identity.login;
        if (!connection.client) {
          const client = await this.connect(login, identity.scope, publish);
          if (!active()) {
            void client.close().catch(() => undefined);
            break;
          }
          connection.client = client;
        } else if (connection.authorized !== login) {
          await connection.client.authorize(login);
        }
        if (!connection.client.connected) throw new Error("本地服务已断开，请重试");
        connection.authorized = login;
        if (active() && identity.login === login) return connection.client;
      }
      throw new Error("登录身份已改变，请重试");
    } catch (error) {
      const notify = active() && connection.client;
      void this.disconnect(identity, connection);
      if (notify) this.emit({ type: "runtime-error", message: "本地服务授权失败，请重新打开本地会话" });
      throw error;
    }
  }

  private ready(identity: Identity) {
    const connection: Connection = (identity.connection ??= {});
    if (connection.pending) return connection.pending;
    if (connection.client?.connected && connection.authorized === identity.login)
      return Promise.resolve(connection.client);
    connection.pending = this.establish(identity, connection).finally(() => {
      connection.pending = undefined;
    });
    return connection.pending;
  }

  async local() {
    const identity = this.identity;
    await this.pending?.catch(() => undefined);
    if (!this.valid(identity)) throw new Error("请先登录并选择组织工作区");
    // Keep this lease across native dialogs. A later login, even as the same
    // person, cannot inherit a path or result accepted under the old lease.
    const check = () => {
      if (!this.valid(identity)) throw new Error("登录身份已改变，请重试");
    };
    return async <T = unknown>(method: LocalMethod, input?: unknown): Promise<T> => {
      check();
      const client = await this.ready(identity);
      check();
      const result = await client.call<T>(method, input);
      check();
      return result;
    };
  }
}
