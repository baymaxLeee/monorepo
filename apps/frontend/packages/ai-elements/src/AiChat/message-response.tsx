import { cn } from "@repo/shared";
import { cjk } from "@streamdown/cjk";
import { code } from "@streamdown/code";
import { math } from "@streamdown/math";
import { mermaid } from "@streamdown/mermaid";
import type { Citation } from "ai";
import type { ComponentProps } from "react";
import { memo, useMemo } from "react";
import { Streamdown } from "streamdown";

import { CitedMarkdownBlock, CitationBlocks } from "./citation-markers";

import "streamdown/styles.css";
import { markdownRehypePlugins, markdownTranslations } from "./markdown-policy";
import { MessageTable, TableOptions } from "./message-table";

import styles from "./message.module.css";

export type MessageResponseProps = ComponentProps<typeof Streamdown> & {
  citations?: Citation[];
};

const streamdownPlugins = { cjk, code, math, mermaid };

export const MessageResponse = memo(
  ({
    className,
    translations,
    citations,
    rehypePlugins,
    components,
    parseMarkdownIntoBlocksFn,
    ...props
  }: MessageResponseProps) => {
    const renderers = useMemo(() => ({ table: MessageTable, ...components }), [components]);
    const controls = props.controls;
    const tableOptions = useMemo(() => ({ controls, translations }), [controls, translations]);
    return (
      <CitationBlocks
        text={typeof props.children === "string" ? props.children : ""}
        citations={citations}
        parseBlocks={parseMarkdownIntoBlocksFn}
      >
        {(projectBlocks) => (
          <TableOptions.Provider value={tableOptions}>
            <Streamdown
              className={cn(
                styles.response,
                "type-copy size-full break-words [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 [&_[data-streamdown=table-wrapper]]:border-0 [&_[data-streamdown=table-wrapper]]:bg-transparent [&_[data-streamdown=table-wrapper]]:p-0",
                className,
              )}
              plugins={streamdownPlugins}
              codeBlockMaxHeight={0}
              tableMaxHeight={0}
              {...props}
              components={renderers}
              translations={{ ...markdownTranslations, ...translations }}
              BlockComponent={CitedMarkdownBlock}
              rehypePlugins={rehypePlugins ?? markdownRehypePlugins}
              parseMarkdownIntoBlocksFn={projectBlocks}
            />
          </TableOptions.Provider>
        )}
      </CitationBlocks>
    );
  },
);

MessageResponse.displayName = "MessageResponse";
