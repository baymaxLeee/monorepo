import { createHmac } from "node:crypto";

import { definePlugin, createPluginSnapshot, type McpConnectionGrant } from "@repo/agent-plugins";
import { browser } from "@repo/agent-product";
import resources from "@repo/agent-product/resources";

import type { ResourceGrants } from "../../application/capability.js";
import { CapabilityBindingError } from "../../application/errors.js";
import { isCanvasSession } from "../../application/product.js";
import type { getServerSettings } from "../../config/server.js";

type Settings = Pick<
  ReturnType<typeof getServerSettings>,
  "internalApiToken" | "knowledgeServiceUrl" | "canvasServiceUrl"
>;
type Execution = { kind: "turn"; id: string; epoch: string } | { kind: "app"; id: string; epoch: "" };

const packages = resources.cloud;

// Only this host can route a package's logical endpoint to a deployed service.
// The product request supplies no URL, manifest, headers, tool policy or executable.
export function createCloudPlugins(settings: Settings) {
  const endpoints = new Map([
    ["knowledge", settings.knowledgeServiceUrl],
    ["canvas", settings.canvasServiceUrl],
  ]);
  const plugins = packages.map((input) =>
    definePlugin({
      ...input,
      mcpServers: input.mcpServers?.map((server) => {
        const origin = endpoints.get(server.name);
        if (server.transport !== "streamable-http" || !origin || server.url !== "http://" + server.name + "/mcp")
          throw new CapabilityBindingError("Unconfigured product MCP endpoint: " + server.name);
        return { ...server, url: new URL("/mcp", origin).href };
      }),
    }),
  );

  function resolve(grants: ResourceGrants, sessionId: string, execution: Execution) {
    const connections: McpConnectionGrant[] = [];
    const selected = [];
    for (const [name, grant] of Object.entries(grants)) {
      if (
        !endpoints.has(name) ||
        (name === "canvas" && !isCanvasSession(sessionId)) ||
        !(Date.parse(grant.expiresAt) > Date.now())
      )
        throw new CapabilityBindingError("Invalid or expired product resource grant");
    }
    for (const { manifest } of plugins) {
      if (!manifest.mcpServers.every((server) => Object.hasOwn(grants, server.name))) continue;
      const bindings: Record<string, string> = {};
      for (const { name } of manifest.mcpServers) {
        const grant = grants[name]!;
        for (const [key, value] of Object.entries(grant.bindings ?? {})) {
          if (Object.hasOwn(bindings, key) && bindings[key] !== value)
            throw new CapabilityBindingError("Conflicting resource bindings");
          bindings[key] = value;
        }
        const { kind, id, epoch } = execution;
        const proof = createHmac("sha256", settings.internalApiToken)
          .update(["v2", name, kind, id, epoch, grant.token].join("\n"))
          .digest("base64url");
        connections.push({
          pluginId: manifest.id,
          serverName: name,
          expiresAt: grant.expiresAt,
          headers: {
            "X-MCP-Resource-Grant": grant.token,
            "X-Internal-Token": settings.internalApiToken,
            "X-Caller-Service": "runtime",
            ...(kind === "turn"
              ? { "X-Runtime-Turn-ID": id, "X-Runtime-Attempt-Epoch": epoch }
              : { "X-MCP-App-Call-ID": id }),
            "X-Runtime-Scope-Credential": "v2." + proof,
          },
        });
      }
      selected.push({ manifest, ...(Object.keys(bindings).length && { bindings }) });
    }
    return createPluginSnapshot([browser, ...selected], connections);
  }
  return {
    extensions: plugins.map((plugin) => plugin.mount()),
    authorizeTurn(grants: ResourceGrants, lease: { runId: string; attemptEpoch: bigint }, rootSessionId: string) {
      if (!lease.runId || lease.attemptEpoch < 1n) throw new CapabilityBindingError("Invalid Runtime Turn fence");
      return resolve(grants, rootSessionId, { kind: "turn", id: lease.runId, epoch: String(lease.attemptEpoch) });
    },
    authorizeApp(grants: ResourceGrants, sessionId: string, requestId: string) {
      return resolve(grants, sessionId, { kind: "app", id: requestId, epoch: "" });
    },
  };
}
