import { cn } from "@repo/shared";
import { mergeAttributes, Node } from "@tiptap/core";
import { type NodeViewProps, NodeViewWrapper, ReactNodeViewRenderer } from "@tiptap/react";
import type { ReactNode } from "react";

import { FileTag } from "../../FileTag";
import type { PromptInputRenderContext, PromptInputToken } from "../interface";

export interface PromptTokenOptions {
  renderToken?: (token: PromptInputToken, context: PromptInputRenderContext) => ReactNode;
  retryToken?: (token: PromptInputToken) => void;
}

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    promptToken: {
      insertPromptToken: (token: PromptInputToken) => ReturnType;
    };
  }
}

const PromptTokenView = (props: NodeViewProps) => {
  const { editor, extension, node, selected, getPos } = props;
  const token = node.attrs as PromptInputToken;
  const options = extension.options as PromptTokenOptions;

  const deleteToken = () => {
    const pos = typeof getPos === "function" ? getPos() : null;
    if (typeof pos !== "number" || editor.isDestroyed) {
      return;
    }
    editor
      .chain()
      .focus()
      .deleteRange({ from: pos, to: pos + node.nodeSize })
      .run();
  };

  const rendered = options.renderToken?.(token, {
    selected,
    deleteToken,
  });

  const failed = token.status === "failed";

  return (
    <NodeViewWrapper as="span" className="prompt-input-token-wrap">
      {rendered ?? (
        <span className={cn(selected && "prompt-input-token-selected")} data-kind={token.kind}>
          <FileTag
            filename={token.label}
            path={token.label}
            status={failed ? "failed" : token.status === "uploading" ? "uploading" : "ready"}
            error={token.error ?? undefined}
            onRetry={failed ? () => options.retryToken?.(token) : undefined}
            onRemove={deleteToken}
          />
        </span>
      )}
    </NodeViewWrapper>
  );
};

export const createPromptTokenExtension = (options: PromptTokenOptions = {}) =>
  Node.create<PromptTokenOptions>({
    name: "promptToken",
    group: "inline",
    inline: true,
    atom: true,
    selectable: true,

    addOptions() {
      return options;
    },

    addAttributes() {
      return {
        id: { default: "" },
        kind: { default: "file" },
        label: { default: "" },
        mime: { default: null },
        size: { default: null },
        url: { default: null },
        status: { default: "ready" },
        error: { default: null },
        meta: {
          default: {},
          parseHTML: (element) => {
            const raw = element.getAttribute("data-meta");
            if (!raw) {
              return {};
            }
            try {
              return JSON.parse(raw) as Record<string, unknown>;
            } catch {
              return {};
            }
          },
          renderHTML: (attributes) => ({
            "data-meta": JSON.stringify(attributes.meta ?? {}),
          }),
        },
      };
    },

    parseHTML() {
      return [{ tag: "span[data-prompt-token]" }];
    },

    renderHTML({ HTMLAttributes }) {
      return [
        "span",
        mergeAttributes(HTMLAttributes, {
          "data-prompt-token": HTMLAttributes.id,
        }),
      ];
    },

    addCommands() {
      return {
        insertPromptToken:
          (token) =>
          ({ commands }) =>
            commands.insertContent([
              { type: this.name, attrs: token },
              { type: "text", text: " " },
            ]),
      };
    },

    addNodeView() {
      return ReactNodeViewRenderer(PromptTokenView);
    },
  });
