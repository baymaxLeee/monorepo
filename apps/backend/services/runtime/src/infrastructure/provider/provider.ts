import { createProviderModelBinding, type ReasoningEffort } from "#runtime/provider-model";

import type { LanguageProviderSnapshot } from "../../application/agent/runs/capabilities.js";

export function createInferenceModel(provider: LanguageProviderSnapshot, reasoningEffort?: ReasoningEffort) {
  return createProviderModelBinding(provider, {
    parallelToolCalls: true,
    reasoningEffort,
    store: true,
  });
}
