import * as api from "@repo/api/chat";
import { render } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";

import { ConversationProductContext, type ConversationProduct } from "../lib/product";

const product: ConversationProduct = { product: "chat", api };
export function ChatTestHost({ children }: { children: ReactNode }) {
  return <ConversationProductContext.Provider value={product}>{children}</ConversationProductContext.Provider>;
}

export function renderConversation(element: ReactElement) {
  return render(element, { wrapper: ChatTestHost });
}
