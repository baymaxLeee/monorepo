import { ChatSession, type ExternalChatRequest } from "@repo/ai-elements/conversation";
import { listMessageFeedback, setMessageFeedback } from "@repo/api/chat";
import { useEffect, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";

import { useForkConversation } from "../../hooks/useForkConversation";

export function Chat() {
  const { id } = useParams<{ id: string }>();
  return id ? <CloudChat key={id} id={id} /> : null;
}
function CloudChat({ id }: { id: string }) {
  const onFork = useForkConversation(id);
  const location = useLocation();
  const navigate = useNavigate();
  const [request] = useState<ExternalChatRequest | undefined>(location.state?.externalRequest);
  useEffect(() => {
    if (location.state?.externalRequest) void navigate(location.pathname, { replace: true });
  }, [location.pathname, location.state, navigate]);
  return (
    <ChatSession
      conversationId={id}
      externalRequest={request}
      onFork={onFork}
      feedbackStore={{
        list: (signal) => listMessageFeedback(id, { signal, skipErrorNotify: true }),
        set: async (messageId, rating) => {
          await setMessageFeedback(id, { message_id: messageId, rating: rating ?? "clear" }, { skipErrorNotify: true });
        },
      }}
    />
  );
}
