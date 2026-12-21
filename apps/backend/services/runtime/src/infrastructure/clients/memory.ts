import { InnerApiCaller, insecureChannelCredentials } from "@backend/inner-api/client";
import {
  MemoryServiceClient,
  type ReadMemoryResponse,
  type WriteMemoryResponse,
} from "@backend/inner-api/gen/chat/v1/memory";
import { MemoryDocumentConflictError, type MemoryDocumentBackend } from "@repo/agent-product";

import { getServerSettings } from "../../config/server.js";

export function chatMemory(sessionId: string): MemoryDocumentBackend {
  // Credentials stay in the server process. Each RPC rechecks the session's owner.
  const connect = () => {
    const settings = getServerSettings();
    const client = new MemoryServiceClient(settings.chatRpcTarget, insecureChannelCredentials);
    const caller = new InnerApiCaller("runtime", settings.internalApiToken);
    return { client, caller };
  };
  return {
    async read({ key, signal }) {
      signal.throwIfAborted();
      const { client, caller } = connect();
      try {
        const doc = await caller.unary<ReadMemoryResponse>(
          (metadata, options, callback) => client.readMemory({ sessionId, slot: key }, metadata, options, callback),
          { signal },
        );
        return doc.version ? doc : null;
      } finally {
        client.close();
      }
    },
    async write({ key, content, expectedVersion, signal }) {
      signal.throwIfAborted();
      const { client, caller } = connect();
      try {
        const { applied } = await caller.unary<WriteMemoryResponse>(
          (metadata, options, callback) =>
            client.writeMemory(
              { sessionId, slot: key, content: content ?? "", expectedVersion: expectedVersion ?? "" },
              metadata,
              options,
              callback,
            ),
          { signal },
        );
        if (!applied) throw new MemoryDocumentConflictError(key);
      } finally {
        client.close();
      }
    },
  };
}
