import { withExtensions } from "@repo/runtime-core";

import type { TurnHost } from "../application/agent/runs/turn-host.js";
import { getServerSettings } from "../config/server.js";
import {
  attachPlatformMcpCredential,
  bindAppReadGrants,
  bindTurnPluginGrants,
} from "../infrastructure/clients/plugin-capabilities.js";
import { resolveStepProvider, renewTurnCapabilities } from "../infrastructure/clients/step-provider.js";
import { CloudKernelHost } from "../infrastructure/host/runs/cloud-kernel-host.js";
import { browser, ToolCatalog } from "../infrastructure/host/tools/catalog.js";
import { logger } from "../infrastructure/observability/logger.js";

export function createTurnHost(): TurnHost {
  const tools = new ToolCatalog();
  return {
    open: (input) => CloudKernelHost.create(input, tools),
    resolveProvider: resolveStepProvider,
    renew: (sessionId, providerId, signal, userId) =>
      renewTurnCapabilities(sessionId, providerId, signal, fetch, userId),
    authorizeTurn: (plugins, token) =>
      withExtensions(bindTurnPluginGrants(attachPlatformMcpCredential(plugins, getServerSettings()), token), [browser]),
    authorizeApp: (plugins, requestId) =>
      bindAppReadGrants(attachPlatformMcpCredential(plugins, getServerSettings()), requestId),
    logger,
  };
}
