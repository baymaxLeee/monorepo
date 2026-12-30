import { InputGroup } from "@repo/design-system/shadcn/input-group";
import { cn } from "@repo/shared";
import type { Editor } from "@tiptap/core";
import { EditorContent, useEditor } from "@tiptap/react";
import { type FormEvent, forwardRef, useEffect, useImperativeHandle, useMemo, useRef } from "react";

import { composerSurfaceClassName } from "../../composer-control-styles";
import { mentionPluginKey } from "../extensions/mention";
import { slashPluginKey } from "../extensions/slash";
import type { PromptInputApi, PromptInputProps, PromptInputRef } from "../interface";
import { PromptInputActions } from "./PromptInputActions";
import { usePromptExtensions } from "./usePromptExtensions";
import { usePromptFiles } from "./usePromptFiles";
import { usePromptSuggestions } from "./usePromptSuggestions";
import { usePromptValue } from "./usePromptValue";

const PromptInputEditor = forwardRef<PromptInputRef, PromptInputProps>((props, ref) => {
  const {
    defaultValue,
    placeholder = "输入消息…",
    label = "消息",
    disabled = false,
    loading = false,
    submitWhileLoading = false,
    className,
    style,
    submitLabel,
    autoFocus,
    accept,
    onError,
    onChange,
    onSubmit,
    onStop,
    toolbarRender,
    footerStartRender,
    footerEndRender,
    mentionSource,
    slashCommands,
    onSkillsLoad,
    onSlashCommand,
  } = props;
  const suggestions = usePromptSuggestions();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const editorRef = useRef<Editor | null>(null);
  const compositionChangePendingRef = useRef(false);
  const compositionEndTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const value = usePromptValue(editorRef, onChange, Boolean(defaultValue?.trim()));
  const { attachmentsUploading, hasContent, getValue, setValue, emitChange, insertToken, updateToken, filesRef } =
    value;
  const { insertFilesRef, retryRef } = usePromptFiles(props, editorRef, value);
  const apiRef = useRef<PromptInputApi | null>(null);
  const extensions = usePromptExtensions(props, suggestions.controller, apiRef, filesRef, retryRef);

  const editor = useEditor(
    {
      extensions,
      content: defaultValue,
      editable: !disabled,
      // Tiptap's built-in autofocus always dispatches scrollIntoView. The
      // composer lives below a separately owned message viewport, so that can
      // move the surrounding page when a new conversation mounts.
      autofocus: false,
      editorProps: {
        attributes: {
          class: "prompt-input-prosemirror",
          "data-placeholder": placeholder,
          "aria-label": label,
          "aria-multiline": "true",
          ...(mentionSource || slashCommands || onSkillsLoad || onSlashCommand
            ? { role: "combobox", "aria-autocomplete": "list", "aria-expanded": "false", "aria-haspopup": "listbox" }
            : {}),
        },
        handlePaste: (_view, event) => {
          const files = Array.from(event.clipboardData?.files ?? []);
          if (files.length === 0) {
            return false;
          }
          event.preventDefault();
          insertFilesRef.current(files);
          return true;
        },
        handleDrop: (_view, event) => {
          const files = Array.from(event.dataTransfer?.files ?? []);
          if (files.length === 0) {
            return false;
          }
          event.preventDefault();
          insertFilesRef.current(files);
          return true;
        },
        // 中文 IME 回归（Tiptap #8626）：nihao 退格到 niha 时，输入法仍持有整段拼音。
        // ProseMirror 负责同步这次原生删除；在此重写内容、选区或模拟 Backspace 会打断组词。
        // 这里只延迟发布 React 草稿。升级编辑器时请运行同目录的 native pinyin 回归用例。
        handleDOMEvents: {
          compositionstart: (view) => {
            if (compositionEndTimerRef.current !== null) {
              clearTimeout(compositionEndTimerRef.current);
              compositionEndTimerRef.current = null;
            }
            view.dom.setAttribute("data-composing", "");
            return false;
          },
          compositionend: (view) => {
            if (compositionEndTimerRef.current !== null) {
              clearTimeout(compositionEndTimerRef.current);
            }
            // ProseMirror flushes the final IME DOM mutation in a microtask.
            // Keep React-side draft state out of the composition until that
            // flush has produced the canonical editor document.
            compositionEndTimerRef.current = setTimeout(() => {
              compositionEndTimerRef.current = null;
              view.dom.removeAttribute("data-composing");
              if (!compositionChangePendingRef.current) {
                return;
              }
              compositionChangePendingRef.current = false;
              const currentEditor = editorRef.current;
              if (currentEditor && !currentEditor.isDestroyed) {
                emitChange(currentEditor);
              }
            }, 0);
            return false;
          },
        },
        handleKeyDown: (view, event) => {
          if (event.isComposing || view.composing || event.keyCode === 229) return false;
          const suggestionOpen =
            Boolean(mentionPluginKey.getState(view.state)?.active) ||
            Boolean(slashPluginKey.getState(view.state)?.active);
          if (suggestionOpen) {
            return false;
          }
          if (event.key === "Enter" && !event.shiftKey && !event.isComposing && !(event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            view.dom.closest("form")?.requestSubmit();
            return true;
          }
          if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
            event.preventDefault();
            view.dom.closest("form")?.requestSubmit();
            return true;
          }
          return false;
        },
      },
      onUpdate: ({ editor: updatedEditor }) => {
        if (updatedEditor.view.composing || updatedEditor.view.dom.hasAttribute("data-composing")) {
          compositionChangePendingRef.current = true;
          return;
        }
        compositionChangePendingRef.current = false;
        emitChange(updatedEditor);
      },
    },
    [extensions],
  );
  editorRef.current = editor;

  useEffect(
    () => () => {
      if (compositionEndTimerRef.current !== null) {
        clearTimeout(compositionEndTimerRef.current);
      }
    },
    [],
  );

  useEffect(() => {
    if (!autoFocus || !editor || editor.isDestroyed) {
      return;
    }
    editor.commands.focus(true, { scrollIntoView: false });
  }, [autoFocus, editor]);

  useEffect(() => {
    if (!editor || editor.isDestroyed) {
      return;
    }
    editor.setEditable(!disabled);
  }, [editor, disabled]);

  useEffect(() => {
    if (!editor || editor.isDestroyed) {
      return;
    }
    editor.view.dom.dataset.empty = String(editor.isEmpty);
    editor.view.dom.setAttribute("data-placeholder", placeholder);
    editor.view.dom.setAttribute("aria-label", label);
  }, [editor, placeholder, label]);

  const api = useMemo<PromptInputApi>(
    () => ({
      editor,
      focus: () => editor?.chain().focus().run(),
      clear: () => {
        if (!editor || editor.isDestroyed) {
          return;
        }
        editor.chain().clearContent().focus().run();
        filesRef.current = {};
        emitChange(editor);
      },
      getValue,
      setValue,
      insertToken,
      insertFiles: (files) => insertFilesRef.current(files),
      updateToken,
    }),
    [editor, emitChange, getValue, insertToken, setValue, updateToken],
  );

  apiRef.current = api;

  useImperativeHandle(ref, () => api, [api]);

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (disabled || (loading && !submitWhileLoading)) {
      return;
    }
    const value = api.getValue();
    if (!value.text.trim() && value.tokens.length === 0) {
      return;
    }
    if (loading && submitWhileLoading === "pending") {
      onError?.("任务正在启动，已保留输入，请稍后再次发送。");
      return;
    }
    const sendStates = value.tokens.map((token) => token.status ?? "ready");
    // Surface why a mixed text+attachment message won't send instead of
    // silently swallowing the submit: a failed upload needs a retry/remove,
    // and an in-flight upload just needs a moment (the send button also
    // reflects this as a disabled spinner).
    if (sendStates.includes("failed")) {
      onError?.("有附件上传失败，请重试或移除后再发送。");
      return;
    }
    if (sendStates.includes("uploading")) {
      onError?.("附件仍在上传中，请稍候…");
      return;
    }
    onSubmit?.(value, event);
  };

  return (
    <form className={cn("prompt-input", className)} style={style} onSubmit={handleSubmit}>
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept={accept}
        className="hidden"
        onChange={(event) => {
          insertFilesRef.current(Array.from(event.currentTarget.files ?? []));
          event.currentTarget.value = "";
        }}
      />
      <InputGroup
        className={`h-auto min-h-24 flex-col overflow-hidden rounded-3xl border-border/70 bg-card shadow-lg shadow-foreground/[0.04] dark:bg-muted/45 ${composerSurfaceClassName}`}
      >
        {props.headerRender ? (
          <div data-slot="prompt-input-header" className="w-full border-b px-4 py-0.5">
            {props.headerRender(api)}
          </div>
        ) : null}
        {toolbarRender?.(api)}
        <EditorContent editor={editor} data-slot="input-group-control" className="prompt-input-content w-full" />
        <PromptInputActions
          api={api}
          disabled={disabled}
          loading={loading}
          submitWhileLoading={submitWhileLoading}
          attachmentsUploading={attachmentsUploading}
          hasContent={hasContent}
          attachmentsEnabled={props.maxFiles !== 0}
          submitLabel={submitLabel}
          onStop={onStop}
          footerStartRender={footerStartRender}
          footerEndRender={footerEndRender}
          onAttach={() => fileInputRef.current?.click()}
        />
      </InputGroup>
      {suggestions.popup}
    </form>
  );
});

PromptInputEditor.displayName = "PromptInput";

export default PromptInputEditor;
