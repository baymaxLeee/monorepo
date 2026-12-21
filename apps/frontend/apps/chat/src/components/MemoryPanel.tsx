import { deleteMemoryDocument } from "@repo/api/chat";
import { Button } from "@repo/design-system";
import { getErrorMessage } from "@repo/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { chatQueries, chatQueryKeys } from "../queries/chat";

export function MemoryPanel({ open }: { open: boolean }) {
  const client = useQueryClient();
  const documents = useQuery({ ...chatQueries.memory(), enabled: open, staleTime: 0 });
  const [confirming, setConfirming] = useState<string | null>(null);
  const clear = useMutation({
    mutationFn: (version: string) => deleteMemoryDocument(version, { skipErrorNotify: true }),
    onSuccess: () => setConfirming(null),
    onSettled: () => client.invalidateQueries({ queryKey: chatQueryKeys.memory }),
  });
  if (documents.isPending) return <p className="px-4 text-sm text-muted-foreground">正在读取记忆…</p>;
  if (documents.isError)
    return (
      <div className="space-y-2 px-4">
        <p role="alert">{getErrorMessage(documents.error)}</p>
        <Button onClick={() => void documents.refetch()}>重新读取</Button>
      </div>
    );
  const groups = documents.data.memories
    .map((doc) => ({ ...doc, lines: doc.content.split("\n").slice(1).filter(Boolean) }))
    .filter((doc) => doc.lines.length);
  return (
    <div className="space-y-4 px-4 pb-4">
      {clear.isError && (
        <p role="alert" className="text-sm text-destructive">
          清除失败，请核对最新内容。{getErrorMessage(clear.error)}
        </p>
      )}
      {!groups.length && <p className="text-sm text-muted-foreground">还没有云端记忆。</p>}
      {groups.map(({ slot, version, lines }) => {
        const title = slot === "personal" ? "个人记忆" : slot;
        return (
          <section className="space-y-2 rounded-lg border p-3" key={version}>
            <h3 className="text-sm font-medium wrap-anywhere">{title}</h3>
            <ul className="space-y-2 text-sm">
              {lines.map((line) => (
                <li key={line} className="whitespace-pre-wrap wrap-anywhere">
                  {line}
                </li>
              ))}
            </ul>
            <div className="flex items-center justify-end gap-2">
              {confirming === version ? (
                <>
                  <Button size="sm" variant="ghost" disabled={clear.isPending} onClick={() => setConfirming(null)}>
                    取消
                  </Button>
                  <Button
                    size="sm"
                    variant="destructive"
                    disabled={clear.isPending}
                    onClick={() => clear.mutate(version)}
                  >
                    确认清除本组
                  </Button>
                </>
              ) : (
                <Button
                  aria-label={`清除${title}`}
                  size="sm"
                  variant="outline"
                  disabled={clear.isPending}
                  onClick={() => {
                    clear.reset();
                    setConfirming(version);
                  }}
                >
                  清除本组
                </Button>
              )}
            </div>
          </section>
        );
      })}
    </div>
  );
}
