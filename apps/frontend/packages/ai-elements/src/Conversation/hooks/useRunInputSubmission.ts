import { randomId } from "@repo/shared";
import { useCallback, useRef } from "react";

/** Keep a draft's admission ID across repeated submits and lost acknowledgements. */
export function useRunInputSubmission() {
  const draft = useRef<{ key: string; id: string; pending?: Promise<void> } | null>(null);
  return useCallback((key: string, send: (id: string) => Promise<void>) => {
    const current = draft.current?.key === key ? draft.current : { key, id: randomId() };
    draft.current = current;
    if (!current.pending) {
      current.pending = send(current.id)
        .then(() => {
          if (draft.current === current) draft.current = null;
        })
        .finally(() => {
          current.pending = undefined;
        });
    }
    return current.pending;
  }, []);
}
