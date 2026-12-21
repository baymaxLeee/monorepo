import type { MemoryBinding } from "../../memory/backend.js";
import { memoryHint } from "../../memory/maintenance.js";
import { memoryTools } from "../../memory/tools.js";
import { AgentToolRegistry, type ToolRoutingOptions } from "../router.js";
import type { AgentToolManifest } from "./types.js";

/** Freeze one host's declarations into the settings consumed by the SDK loop. */
export function buildAgentToolRouter(
  manifests: AgentToolManifest[],
  { memory, ...options }: ToolRoutingOptions & { memory?: MemoryBinding } = {},
) {
  const registry = new AgentToolRegistry();
  registry.registerAll(manifests);
  if (!memory) return registry.finalize(options);
  registry.registerAll(memoryTools(memory.backend, memory.topics));
  return registry.finalize({ ...options, contextHints: [...(options.contextHints ?? []), memoryHint] });
}
