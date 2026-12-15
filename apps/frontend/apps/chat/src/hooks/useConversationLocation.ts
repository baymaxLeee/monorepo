import { useMatch, useSearchParams } from "react-router-dom";

export function useConversationLocation() {
  const local = useMatch("/platform/chat/local/:id/*");
  const draft = useMatch("/platform/chat/conversations");
  const [params] = useSearchParams();
  return local || (draft && params.get("location") === "local") ? "local" : "cloud";
}
