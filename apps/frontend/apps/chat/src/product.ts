import type { ConversationProduct } from "@repo/ai-elements/conversation/lib/product";
import { useChatStore } from "@repo/ai-elements/conversation/store/useChatStore";
import * as chat from "@repo/api/chat";

export const chatProduct: ConversationProduct = {
  product: "chat",
  api: chat,
  onSummary: (id, update) => useChatStore.getState().applyConversationSummary(id, update),
};
