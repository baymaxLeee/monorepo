import type { TurnHost } from "../application/agent/runs/turn-host.js";
import { getServerSettings } from "../config/server.js";
import { createCloudPlugins } from "../infrastructure/clients/plugin-capabilities.js";
import { resolveStepProvider, renewTurnCapabilities } from "../infrastructure/clients/step-provider.js";
import { CloudKernelHost } from "../infrastructure/host/runs/cloud-kernel-host.js";
import { ToolCatalog } from "../infrastructure/host/tools/catalog.js";
import { logger } from "../infrastructure/observability/logger.js";

export function createTurnHost(): TurnHost {
  const plugins = createCloudPlugins(getServerSettings());
  const tools = new ToolCatalog();
  return {
    open: (input) => CloudKernelHost.create(input, tools, plugins.extensions),
    resolveProvider: resolveStepProvider,
    renew: (sessionId, providerId, signal, userId) =>
      renewTurnCapabilities(sessionId, providerId, signal, fetch, userId),
    authorizeTurn: plugins.authorizeTurn,
    authorizeApp: plugins.authorizeApp,
    logger,
  };
}
