import type { DesktopBridge } from "@repo/runtime/desktop";
import { createContext } from "react";

export type ConversationHost =
  | { kind: "cloud" }
  | { kind: "local"; bridge: Pick<DesktopBridge, "getDelegatedTaskTrace"> };
export const ConversationHostContext = createContext<ConversationHost | null>(null);
export const SessionGeneratingContext = createContext(false);
