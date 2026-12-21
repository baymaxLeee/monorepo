import { AgentToolRegistry, type ToolRoutingOptions } from "../router.js";
import type { AgentToolManifest } from "./types.js";

/** Freeze one host's declarations into the settings consumed by the SDK loop. */
export function buildAgentToolRouter(manifests: AgentToolManifest[], options: ToolRoutingOptions = {}) {
  const registry = new AgentToolRegistry();
  registry.registerAll(manifests);
  return registry.finalize(options);
}
