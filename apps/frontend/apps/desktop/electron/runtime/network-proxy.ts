import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, isIP } from "node:net";
import type { Duplex } from "node:stream";

import {
  canonicalNetworkEndpoint,
  type NetworkEndpointAuthority,
  type NetworkSandboxPolicy,
  type SandboxViolation,
} from "@repo/agent-runtime";
import { isSafeIpAddress } from "guarded-fetch";

async function resolveHost(host: string): Promise<string> {
  const addresses = await lookup(host, { all: true, verbatim: true });
  if (addresses.length === 0) throw new Error("network target did not resolve");
  return addresses[0]!.address;
}

function targetKey(endpoint: NetworkEndpointAuthority): string {
  return `${endpoint.environmentId}\0${endpoint.protocol}\0${endpoint.host}\0${endpoint.port}`;
}

function proxyAuthorization(token: string): string {
  return `Basic ${Buffer.from(`sandbox:${token}`).toString("base64")}`;
}

function closeResponse(response: ServerResponse, status: 403 | 407 | 502): void {
  response.writeHead(status, { connection: "close", "content-length": "0" });
  response.end();
}

/** Command-scoped trusted proxy. Seatbelt permits only this random loopback
 * listener; the proxy resolves and connects the exact frozen endpoint. */
export class ManagedNetworkProxy {
  private readonly token = randomBytes(24).toString("hex");
  private readonly sockets = new Set<Duplex>();
  private readonly allowed: ReadonlySet<string>;
  private readonly server = createServer((request, response) => void this.handleHttp(request, response));
  private reviewTail = Promise.resolve();
  private violationValue?: SandboxViolation;

  private constructor(
    private readonly environmentId: string,
    private readonly policy: NetworkSandboxPolicy,
    private readonly onDenied: () => void,
    private readonly reviewNetwork?: (endpoint: NetworkEndpointAuthority, signal: AbortSignal) => Promise<boolean>,
  ) {
    this.allowed = new Set(
      policy.type === "managed"
        ? policy.endpoints.map((endpoint) => {
            const canonical = canonicalNetworkEndpoint(endpoint);
            if (canonical.environmentId !== environmentId) {
              throw new Error("network endpoint belongs to a different execution environment");
            }
            return targetKey(canonical);
          })
        : [],
    );
    this.server.on("connect", (request, socket, head) => void this.handleConnect(request, socket, head));
    this.server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.once("close", () => this.sockets.delete(socket));
    });
  }

  static async open(
    environmentId: string,
    policy: NetworkSandboxPolicy,
    onDenied: () => void,
    reviewNetwork?: (endpoint: NetworkEndpointAuthority, signal: AbortSignal) => Promise<boolean>,
  ): Promise<ManagedNetworkProxy> {
    const proxy = new ManagedNetworkProxy(environmentId, policy, onDenied, reviewNetwork);
    await new Promise<void>((resolve, reject) => {
      proxy.server.once("error", reject);
      proxy.server.listen(0, "127.0.0.1", () => {
        proxy.server.off("error", reject);
        resolve();
      });
    });
    return proxy;
  }

  get port(): number {
    const address = this.server.address();
    if (!address || typeof address === "string") throw new Error("managed network proxy is not listening");
    return address.port;
  }

  get url(): string {
    return `http://sandbox:${this.token}@127.0.0.1:${this.port}`;
  }

  get violation(): SandboxViolation | undefined {
    return this.violationValue;
  }

  private authorized(request: IncomingMessage): boolean {
    return request.headers["proxy-authorization"] === proxyAuthorization(this.token);
  }

  private endpoint(host: string, port: number, protocol: "http" | "https"): NetworkEndpointAuthority {
    return canonicalNetworkEndpoint({ environmentId: this.environmentId, host, port, protocol });
  }

  private permits(endpoint: NetworkEndpointAuthority): boolean {
    return this.policy.type === "public" || this.allowed.has(targetKey(endpoint));
  }

  private deny(endpoint: NetworkEndpointAuthority): void {
    this.violationValue ??= { type: "network", ...endpoint };
    this.onDenied();
  }

  private async destination(endpoint: NetworkEndpointAuthority, signal: AbortSignal): Promise<string> {
    if (this.permits(endpoint)) return resolveHost(endpoint.host);
    if (
      this.reviewNetwork &&
      this.policy.type === "managed" &&
      endpoint.host !== "localhost" &&
      !endpoint.host.endsWith(".localhost") &&
      (!isIP(endpoint.host) || isSafeIpAddress(endpoint.host))
    ) {
      // One Bash card can present one decision at a time, including parallel curl processes.
      const review = this.reviewTail.then(() => {
        signal.throwIfAborted();
        return this.reviewNetwork!(endpoint, signal);
      });
      this.reviewTail = review.then(
        () => undefined,
        () => undefined,
      );
      if (await review) {
        signal.throwIfAborted();
        const address = await resolveHost(endpoint.host);
        signal.throwIfAborted();
        if (isSafeIpAddress(address)) return address;
      }
    }
    signal.throwIfAborted();
    this.deny(endpoint);
    throw new Error("network endpoint is not authorized");
  }

  private async handleHttp(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!this.authorized(request)) return closeResponse(response, 407);
    const disconnected = new AbortController();
    response.once("close", () => disconnected.abort());
    try {
      const url = new URL(request.url ?? "");
      if (url.protocol !== "http:") throw new Error("plain proxy request must use http");
      const endpoint = this.endpoint(url.hostname, url.port ? Number(url.port) : 80, "http");
      const address = await this.destination(endpoint, disconnected.signal);
      const headers: Record<string, string | string[] | undefined> = { ...request.headers, host: url.host };
      delete headers["proxy-authorization"];
      delete headers["proxy-connection"];
      const upstream = httpRequest(
        {
          host: address,
          port: endpoint.port,
          method: request.method,
          path: `${url.pathname}${url.search}`,
          headers,
        },
        (upstreamResponse) => {
          response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
          upstreamResponse.pipe(response);
        },
      );
      upstream.once("error", () => {
        if (!response.headersSent && !response.destroyed) closeResponse(response, 502);
      });
      request.pipe(upstream);
    } catch {
      if (!response.headersSent) closeResponse(response, this.violationValue ? 403 : 502);
    }
  }

  private async handleConnect(request: IncomingMessage, client: Duplex, head: Buffer): Promise<void> {
    if (!this.authorized(request)) {
      client.end("HTTP/1.1 407 Proxy Authentication Required\r\nConnection: close\r\n\r\n");
      return;
    }
    const disconnected = new AbortController();
    client.once("close", () => disconnected.abort());
    client.once("error", () => client.destroy());
    try {
      const target = request.url ?? "";
      const separator = target.lastIndexOf(":");
      if (separator <= 0) throw new Error("CONNECT target has no port");
      const endpoint = this.endpoint(target.slice(0, separator), Number(target.slice(separator + 1)), "https");
      const address = await this.destination(endpoint, disconnected.signal);
      const upstream = connect({ host: address, port: endpoint.port });
      this.sockets.add(upstream);
      upstream.once("close", () => this.sockets.delete(upstream));
      upstream.once("connect", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        client.pipe(upstream).pipe(client);
      });
      upstream.once("error", () => client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n"));
    } catch {
      client.end(
        this.violationValue
          ? "HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"
          : "HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n",
      );
    }
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
  }
}
