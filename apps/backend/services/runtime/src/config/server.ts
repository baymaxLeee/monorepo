import { parseDatabaseSettings, type DatabaseSettings } from "@backend/platform-node/database";
import { envOr, nonNegativeInt, parseEnvironment, positiveInt, type Environment } from "@backend/platform-node/env";

const DEV_INTERNAL_TOKEN = "dev-runtime-internal-token";

export interface ServerSettings extends DatabaseSettings {
  environment: Environment;
  port: number;
  redisHost: string;
  redisPort: number;
  redisDb: number;
  chatRpcTarget: string;
  storageRpcTarget: string;
  knowledgeServiceUrl: string;
  chatServiceUrl: string;
  canvasServiceUrl: string;
  toolsServiceUrl: string;
  storageServiceUrl: string;
  sandboxRoleUrl: string;
  internalApiToken: string;
  productTokens: Readonly<Partial<Record<"chat" | "canvas", string>>>;
  toolApprovalSecret: string;
  inspectionReport?: { sessionId: string; appId: string; appSecret: string };
}

function serviceUrl(env: NodeJS.ProcessEnv, key: string, fallback: string): string {
  const value = envOr(env, key, fallback);
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${key} must be an absolute HTTP URL`);
  }
  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error(`${key} must be an absolute HTTP URL without credentials, query, or fragment`);
  }
  return parsed.toString().replace(/\/$/, "");
}

function inspectionReport(env: NodeJS.ProcessEnv): ServerSettings["inspectionReport"] {
  const sessionId = env.RUNTIME_I18N_SESSION_ID?.trim();
  const appId = env.RUNTIME_I18N_APP_ID?.trim();
  const appSecret = env.RUNTIME_I18N_APP_SECRET?.trim();
  if (!sessionId && !appId && !appSecret) return;
  if (!appId || !appSecret) throw new Error("Configure both Feishu app credentials together.");
  if (!sessionId) return;
  return { sessionId, appId, appSecret };
}

export function parseServerSettings(env: NodeJS.ProcessEnv): ServerSettings {
  const environment = parseEnvironment(env);
  const database = parseDatabaseSettings("runtime", environment, env);
  const redisHost = envOr(env, "REDIS_HOST", "localhost");
  if (environment !== "development" && ["localhost", "127.0.0.1"].includes(redisHost)) {
    throw new Error("REDIS_HOST must be set explicitly outside development");
  }
  const toolApprovalSecret = envOr(env, "TOOL_APPROVAL_SECRET", "");
  if (environment !== "development" && (toolApprovalSecret.length < 32 || toolApprovalSecret.startsWith("dev-"))) {
    throw new Error("TOOL_APPROVAL_SECRET must be a strong secret outside development");
  }
  const internalApiToken = envOr(env, "INTERNAL_API_TOKEN", DEV_INTERNAL_TOKEN);
  let internalServiceTokens: unknown;
  try {
    internalServiceTokens = JSON.parse(
      envOr(env, "INTERNAL_SERVICE_TOKENS", '{"chat":"dev-chat-internal-token","canvas":"dev-canvas-internal-token"}'),
    );
  } catch {
    throw new Error("INTERNAL_SERVICE_TOKENS must be a JSON object");
  }
  if (
    !internalServiceTokens ||
    typeof internalServiceTokens !== "object" ||
    Array.isArray(internalServiceTokens) ||
    !Object.keys(internalServiceTokens).length
  ) {
    throw new Error("INTERNAL_SERVICE_TOKENS requires at least one product");
  }
  const productTokens: Partial<Record<"chat" | "canvas", string>> = {};
  for (const [product, token] of Object.entries(internalServiceTokens)) {
    if (
      (product !== "chat" && product !== "canvas") ||
      typeof token !== "string" ||
      !token.trim() ||
      (environment !== "development" && (token.length < 32 || token.startsWith("dev-")))
    ) {
      throw new Error("INTERNAL_SERVICE_TOKENS contains an invalid product credential");
    }
    if (Object.values(productTokens).includes(token))
      throw new Error("INTERNAL_SERVICE_TOKENS requires distinct product credentials");
    productTokens[product] = token;
  }
  if (environment !== "development" && (internalApiToken.length < 32 || internalApiToken.startsWith("dev-"))) {
    throw new Error("INTERNAL_API_TOKEN must be a strong workload credential outside development");
  }
  return {
    environment,
    port: positiveInt(env, "PORT", 8015),
    ...database,
    redisHost,
    redisPort: positiveInt(env, "REDIS_PORT", 6379),
    redisDb: nonNegativeInt(env, "REDIS_DB", 2),
    chatRpcTarget: envOr(env, "CHAT_RPC_TARGET", "localhost:9009"),
    storageRpcTarget: envOr(env, "STORAGE_RPC_TARGET", "localhost:9013"),
    knowledgeServiceUrl: serviceUrl(env, "KNOWLEDGE_SERVICE_URL", "http://localhost:8010"),
    chatServiceUrl: serviceUrl(env, "CHAT_SERVICE_URL", "http://localhost:8009"),
    canvasServiceUrl: serviceUrl(env, "CANVAS_SERVICE_URL", "http://localhost:8012"),
    toolsServiceUrl: serviceUrl(env, "TOOLS_SERVICE_URL", "http://localhost:8011"),
    storageServiceUrl: serviceUrl(env, "STORAGE_SERVICE_URL", "http://localhost:8013"),
    sandboxRoleUrl: envOr(env, "RUNTIME_SANDBOX_URL", "http://localhost:8014"),
    internalApiToken,
    productTokens,
    toolApprovalSecret: toolApprovalSecret || DEV_INTERNAL_TOKEN,
    inspectionReport: inspectionReport(env),
  };
}

let cached: ServerSettings | undefined;

export function getServerSettings(): ServerSettings {
  cached ??= parseServerSettings(process.env);
  return cached;
}
