export interface SandboxSettings {
  port: number;
  backend: "docker" | "kubernetes";
  runtimeToken: string;
  image: string;
  runtime: string;
  namespace: string;
  egressSocketVolume: string;
  egressGatewayUrl: string;
  egressAuthSecret: string;
  cpu: number;
  memoryMiB: number;
  diskMiB: number;
  pids: number;
  ttlSeconds: number;
  warmRetentionSeconds: number;
  finalizationGraceSeconds: number;
  maxTransferBytes: number;
  outputBytes: number;
  commandTimeoutMs: number;
  maxCommands: number;
  maxSandboxes: number;
  maxRequests: number;
}

export function getSandboxSettings(env: NodeJS.ProcessEnv = process.env): SandboxSettings {
  if (env.ENVIRONMENT && !["development", "staging", "single-vps", "production"].includes(env.ENVIRONMENT))
    throw new Error("unsupported ENVIRONMENT");
  const positive = (name: string, fallback: number) => {
    const n = Number(env[name] ?? fallback);
    if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`${name} must be a positive integer`);
    return n;
  };
  const backend = env.SANDBOX_BACKEND ?? "docker";
  if (backend !== "docker" && backend !== "kubernetes") throw new Error("invalid SANDBOX_BACKEND");
  const tokens = JSON.parse(env.INTERNAL_SERVICE_TOKENS ?? '{"runtime":"dev-runtime-internal-token"}') as Record<
    string,
    unknown
  >;
  const runtimeToken = tokens.runtime;
  if (typeof runtimeToken !== "string" || !runtimeToken || Object.keys(tokens).join() !== "runtime") {
    throw new Error("INTERNAL_SERVICE_TOKENS must contain only the Runtime credential");
  }
  if (env.ENVIRONMENT !== "development" && (runtimeToken.length < 32 || runtimeToken.startsWith("dev-")))
    throw new Error("strong Runtime credential required");
  const runtime = env.SANDBOX_RUNTIME ?? "runsc";
  if (runtime !== "runsc" && env.ENVIRONMENT !== "development") throw new Error("production sandboxes require runsc");
  const egressGatewayUrl = env.SANDBOX_EGRESS_GATEWAY_URL ?? "";
  const egressAuthSecret = env.SANDBOX_EGRESS_AUTH_SECRET ?? "";
  if (backend === "docker") {
    if (egressGatewayUrl && egressGatewayUrl !== "unix:///run/egress/proxy.sock") {
      throw new Error("Docker egress must use the isolated Unix socket gateway");
    }
  } else if (egressGatewayUrl) {
    try {
      const parsed = new URL(egressGatewayUrl);
      const explicitPort = /:([0-9]{1,5})$/.exec(egressGatewayUrl)?.[1];
      if (
        parsed.protocol !== "http:" ||
        !parsed.hostname ||
        parsed.username ||
        parsed.password ||
        parsed.pathname !== "/" ||
        parsed.search ||
        parsed.hash ||
        !explicitPort ||
        Number(explicitPort) < 1 ||
        Number(explicitPort) > 65535
      ) {
        throw new Error("invalid gateway URL");
      }
    } catch {
      throw new Error("invalid SANDBOX_EGRESS_GATEWAY_URL");
    }
  }
  if (env.ENVIRONMENT !== "development" && !egressGatewayUrl) throw new Error("sandbox egress gateway is required");
  if (egressGatewayUrl && egressAuthSecret.length < 32) {
    throw new Error("SANDBOX_EGRESS_AUTH_SECRET must contain at least 32 characters");
  }
  return {
    port: positive("PORT", 8014),
    backend,
    runtimeToken,
    image: env.SANDBOX_IMAGE ?? "local/sandbox-runtime:latest",
    runtime,
    namespace: env.SANDBOX_NAMESPACE ?? "monorepo-sandboxes",
    egressSocketVolume: env.SANDBOX_EGRESS_SOCKET_VOLUME ?? "monorepo-sandbox-egress",
    egressGatewayUrl,
    egressAuthSecret,
    cpu: positive("SANDBOX_CPUS", 1),
    memoryMiB: positive("SANDBOX_MEMORY_MIB", 2048),
    diskMiB: positive("SANDBOX_DISK_MIB", 512),
    pids: positive("SANDBOX_PIDS", 384),
    ttlSeconds: positive("SANDBOX_TTL_SECONDS", 1800),
    warmRetentionSeconds: positive("SANDBOX_WARM_RETENTION_SECONDS", 1800),
    finalizationGraceSeconds: positive("SANDBOX_FINALIZATION_GRACE_SECONDS", 300),
    maxTransferBytes: positive("SANDBOX_MAX_TRANSFER_BYTES", 104857600),
    outputBytes: positive("SANDBOX_OUTPUT_BYTES", 65536),
    commandTimeoutMs: positive("SANDBOX_COMMAND_TIMEOUT_MS", 1800000),
    maxCommands: positive("SANDBOX_MAX_COMMANDS", 64),
    maxSandboxes: positive("SANDBOX_MAX_SANDBOXES", 16),
    maxRequests: positive("SANDBOX_MAX_REQUESTS", 64),
  };
}
