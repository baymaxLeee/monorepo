import { getMyDocument, updateMyDocument } from "@repo/api/knowledge";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  ErrorBoundary,
  Input,
  Skeleton,
  toast,
} from "@repo/design-system";
import { MarkdownEditor } from "@repo/editors/markdown-editor";
import { useEffect, useRef, useState } from "react";

export interface KnowledgeDocumentDialogProps {
  /** Non-null id opens the dialog and loads that document. */
  documentId: string | null;
  onOpenChange: (open: boolean) => void;
  onSaved: () => void;
}

/**
 * View + edit a knowledge document. The body is rendered/edited as Markdown via
 * the shared MarkdownEditor; saving re-indexes the RAG store server-side.
 */
export function KnowledgeDocumentDialog({ documentId, onOpenChange, onSaved }: KnowledgeDocumentDialogProps) {
  return (
    <Dialog open={Boolean(documentId)} onOpenChange={onOpenChange}>
      {documentId && (
        <DocumentEditor key={documentId} documentId={documentId} onOpenChange={onOpenChange} onSaved={onSaved} />
      )}
    </Dialog>
  );
}

function DocumentEditor({ documentId, onOpenChange, onSaved }: KnowledgeDocumentDialogProps & { documentId: string }) {
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [attempt, setAttempt] = useState(0);
  const request = useRef<AbortController | null>(null);
  const [saving, setSaving] = useState(false);
  const [title, setTitle] = useState("");
  const [filename, setFilename] = useState("");
  const [content, setContent] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    request.current = controller;
    getMyDocument(documentId, { signal: controller.signal, skipErrorNotify: true })
      .then((doc) => {
        if (controller.signal.aborted) {
          return;
        }
        setTitle(doc.title);
        setFilename(doc.filename);
        setContent(doc.content_md ?? "");
        setStatus("ready");
      })
      .catch(() => {
        if (!controller.signal.aborted) setStatus("error");
      });
    return () => controller.abort();
  }, [documentId, attempt]);

  async function save() {
    setSaving(true);
    try {
      await updateMyDocument(documentId, {
        title: title.trim() || filename,
        content_md: content,
      });
      toast.add({ type: "success", title: "文档已保存，知识库索引已更新" });
      onSaved();
      if (request.current && !request.current.signal.aborted) onOpenChange(false);
    } catch {
      // The API transport reports save failures. Keep the draft available for retry.
    } finally {
      setSaving(false);
    }
  }

  return (
    <DialogContent className="flex h-[85vh] w-fit min-w-[60vw] max-w-[80vw] flex-col sm:max-w-[80vw]">
      <DialogHeader>
        <DialogTitle>阅览 / 编辑文档</DialogTitle>
        <DialogDescription>正文以 Markdown 呈现与编辑；保存后知识库会自动重建检索索引（时效性）。</DialogDescription>
      </DialogHeader>
      <ErrorBoundary
        fallback={
          <>
            <p role="alert" className="flex-1 text-muted-foreground">
              文档预览失败
            </p>
            <DialogFooter>
              <Button variant="outline" onClick={() => onOpenChange(false)}>
                关闭
              </Button>
            </DialogFooter>
          </>
        }
      >
        {status === "loading" ? (
          <div className="flex-1 space-y-3">
            <Skeleton className="h-9 w-1/2" />
            <Skeleton className="h-full w-full" />
          </div>
        ) : status === "error" ? (
          <div className="flex-1 space-y-2">
            <p role="alert">无法加载此文档。</p>
            <Button
              variant="outline"
              onClick={() => {
                setStatus("loading");
                setAttempt((value) => value + 1);
              }}
            >
              重试
            </Button>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col gap-3">
            <Input
              aria-label="文档标题"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="文档标题"
            />
            <div className="flex min-h-0 flex-1 overflow-hidden rounded-md border">
              <MarkdownEditor
                value={content}
                contentType="markdown"
                editable
                onChange={setContent}
                className="h-full w-full"
              />
            </div>
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            关闭
          </Button>
          {status === "ready" && (
            <Button onClick={save} disabled={saving}>
              {saving ? "保存中…" : "保存"}
            </Button>
          )}
        </DialogFooter>
      </ErrorBoundary>
    </DialogContent>
  );
}
