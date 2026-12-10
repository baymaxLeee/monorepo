import type { DesktopBridge } from "@repo/runtime/desktop";
import { createContext } from "react";

import type { SubmitInteractionResponse } from "../hooks/useInteractionResponseController";

export type ConversationHost =
  | { kind: "cloud"; submitInteractionResponse: SubmitInteractionResponse }
  | {
      kind: "local";
      bridge: Pick<DesktopBridge, "openDelegatedTaskStream" | "closeDelegatedTaskStream" | "subscribe">;
      submitInteractionResponse: SubmitInteractionResponse;
    };
export const ConversationHostContext = createContext<ConversationHost | null>(null);
export const SessionGeneratingContext = createContext(false);
