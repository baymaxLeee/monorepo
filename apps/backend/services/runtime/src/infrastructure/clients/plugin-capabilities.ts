import { createHmac } from "node:crypto";

import { type McpConnectionGrant, type ResolvedTurnPluginSnapshot } from "@repo/agent-plugins";
import type { BrowserSandbox } from "@repo/agent-plugins/browser";
import { reportParentToken, type ReportHost } from "@repo/agent-plugins/doubaowork-i18n";
import larkCli from "@repo/agent-plugins/doubaowork-i18n/binary";
import { cloudCatalog as catalog, inspection } from "@repo/agent-product/cloud";
import { canonicalDigest } from "@repo/runtime-core";

import type { RunLeaseToken } from "../../application/agent/runs/ports.js";
import type { ResourceGrants } from "../../application/capability.js";
import { CapabilityBindingError } from "../../application/errors.js";
import { isCanvasSession } from "../../application/product.js";
import type { getServerSettings } from "../../config/server.js";

type Settings = Pick<
  ReturnType<typeof getServerSettings>,
  "internalApiToken" | "knowledgeServiceUrl" | "canvasServiceUrl" | "inspectionReport"
>;
type Execution =
  | { kind: "turn"; id: string; epoch: string; sessionId: string }
  | { kind: "app"; id: string; epoch: "" };

// Only this host can route a package's logical endpoint to a deployed service.
// The product request supplies no URL, manifest, headers, tool policy or executable.
export function createCloudPlugins(settings: Settings) {
  // A delegated Turn inherits product grants, but never its parent's Feishu identity.
  const report = settings.inspectionReport;
  function reportAuthority(sessionId: string) {
    if (!report || report.sessionId !== sessionId || isCanvasSession(sessionId)) return;
    return "sha256:" + canonicalDigest({ sessionId, appId: report.appId, parent: reportParentToken });
  }
  const endpoints = new Map([
    ["knowledge", settings.knowledgeServiceUrl],
    ["canvas", settings.canvasServiceUrl],
  ]);
  function resolve(grants: ResourceGrants, sessionId: string, execution: Execution) {
    for (const [name, grant] of Object.entries(grants)) {
      if (
        !endpoints.has(name) ||
        (name === "canvas" && !isCanvasSession(sessionId)) ||
        !(Date.parse(grant.expiresAt) > Date.now())
      )
        throw new CapabilityBindingError("Invalid or expired product resource grant");
    }
    return catalog.select({
      allows: (name) => Object.hasOwn(grants, name),
      authorityDigest: (manifest) =>
        manifest.id === inspection.manifest.id && execution.kind === "turn"
          ? reportAuthority(execution.sessionId)
          : undefined,
      bind(manifest) {
        const bindings: Record<string, string> = {};
        const routes: Record<string, string> = {};
        const connections: McpConnectionGrant[] = [];
        for (const { name, url } of manifest.mcpServers) {
          const origin = endpoints.get(name);
          if (!origin || url !== "http://" + name + "/mcp")
            throw new CapabilityBindingError("Unconfigured product MCP endpoint: " + name);
          routes[name] = new URL("/mcp", origin).href;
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
        return { connections, endpoints: routes, ...(Object.keys(bindings).length && { bindings }) };
      },
    });
  }
  return {
    mount(
      snapshot: ResolvedTurnPluginSnapshot,
      browser: BrowserSandbox,
      source?: { sessionId: string; read: ReportHost["read"] },
    ) {
      const selected = snapshot.plugins.find(({ manifest }) => manifest.id === inspection.manifest.id);
      const authority = source && reportAuthority(source.sessionId);
      if (selected && selected.activation.authorityDigest !== authority)
        throw new CapabilityBindingError("Inspection report authority changed. Start a new Turn.");
      return catalog.mount(snapshot, {
        browser,
        get report(): ReportHost | undefined {
          if (!source || !report || !selected?.activation.authorityDigest) return;
          return {
            binary: larkCli.path,
            read: source.read,
            identity: { as: "bot", appId: report.appId, appSecret: report.appSecret },
          };
        },
      });
    },
    authorizeTurn(grants: ResourceGrants, lease: RunLeaseToken, rootSessionId: string) {
      if (!lease.runId || lease.attemptEpoch < 1n) throw new CapabilityBindingError("Invalid Runtime Turn fence");
      return resolve(grants, rootSessionId, {
        kind: "turn",
        id: lease.runId,
        epoch: String(lease.attemptEpoch),
        sessionId: lease.sessionId,
      });
    },
    authorizeApp(grants: ResourceGrants, sessionId: string, requestId: string) {
      return resolve(grants, sessionId, { kind: "app", id: requestId, epoch: "" });
    },
  };
}
