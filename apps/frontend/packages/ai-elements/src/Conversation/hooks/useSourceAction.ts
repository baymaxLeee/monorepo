import type { SourceItem } from "@repo/ai-elements";
import { authorizeDocumentDelivery } from "@repo/api/knowledge";
import { getDesktopBridge } from "@repo/runtime/desktop";
import { useCallback } from "react";

export function useSourceAction(_conversationId: string) {
  return useCallback((source: SourceItem): (() => Promise<void>) | undefined => {
    const value = source as Record<string, unknown>;
    if (value.type !== "source-document" && value.sourceType !== "document") return;
    const metadata = value.providerMetadata;
    const chat = metadata && typeof metadata === "object" ? (metadata as Record<string, unknown>).chat : undefined;
    if (!chat || typeof chat !== "object" || (chat as Record<string, unknown>).resolver !== "knowledge-document")
      return;
    const id =
      typeof value.sourceId === "string" ? value.sourceId : typeof value.id === "string" ? value.id : undefined;
    if (!id) return;
    return async () => {
      // Reserve a tab during the click; awaiting authorization first triggers popup blockers.
      const desktop = getDesktopBridge();
      const tab = desktop ? null : window.open("about:blank", "_blank");
      if (!desktop && !tab) throw new Error("请允许浏览器打开新标签页后重试。");
      if (tab) tab.opener = null;
      try {
        const delivery = await authorizeDocumentDelivery(id);
        const url = new URL(delivery.url, window.location.href);
        const sameHost = url.protocol === window.location.protocol && url.host === window.location.host;
        const desktopApi = desktop && sameHost && url.protocol === "app:" && url.pathname.startsWith("/api/");
        if (!desktopApi && url.protocol !== "https:" && url.protocol !== "http:") throw new Error("文档访问链接无效。");
        if (tab) tab.location.replace(url.href);
        else if (!sameHost) window.location.assign(url.href);
        else {
          const link = document.createElement("a");
          link.href = url.href;
          link.download = "";
          link.click();
        }
      } catch (error) {
        tab?.close();
        throw error;
      }
    };
  }, []);
}
