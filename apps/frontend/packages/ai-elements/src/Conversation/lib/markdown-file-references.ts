import { cjk } from "@streamdown/cjk";
import { math } from "@streamdown/math";
import type { Root, RootContent } from "hast";
import { BlockPolicy, harden } from "rehype-harden";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import remend from "remend";
import { defaultRemarkPlugins, parseMarkdownIntoBlocks, type StreamdownProps } from "streamdown";
import { unified } from "unified";

import { markdownSanitizePlugins, markdownUrlPolicy } from "../../AiChat/markdown-policy";

export type MarkdownFileReference = { kind: "link" | "image" | "code"; value: string; label?: string };

declare module "hast" {
  interface ElementData {
    fileReference?: MarkdownFileReference;
  }
}

function textContent(node: RootContent): string {
  if (node.type === "text") return node.value;
  if (node.type === "element" && node.tagName === "img") return String(node.properties.alt ?? "");
  return "children" in node ? node.children.map(textContent).join("") : "";
}

// A basename followed by a line number looks like a URL scheme to the
// sanitizer. Escape only this narrow Markdown destination before sanitizing.
// The decoded name still has to match a published file in this message.
export const filenameLocation = /^[a-z][a-z\d+.-]*\.[a-z\d+-]+:\d+(?::\d+)?$/iu;
function escapeFilenameLocations() {
  return (tree: Root, file: { toString(): string }) => {
    const source = file.toString();
    if (!source.includes(":")) return;
    function visit(node: Root | RootContent) {
      if (node.type === "element" && node.tagName === "a") {
        const start = node.position?.start.offset;
        const { href } = node.properties;
        if (start !== undefined && source[start] === "[" && typeof href === "string" && filenameLocation.test(href)) {
          node.properties.href = href.replaceAll(":", "%3A");
        }
      } else if ("children" in node) node.children.forEach(visit);
    }
    visit(tree);
  };
}

const fileSanitizePlugins = [escapeFilenameLocations, ...markdownSanitizePlugins];

// Remend protects an unfinished destination, but a delta can end exactly
// after the label's closing bracket. Code in that label isn't standalone.
function trailingLabelStart(source: string) {
  const text = source.trimEnd();
  if (!text.endsWith("]") || !text.includes("`")) return source.length;
  let depth = 0;
  for (let i = text.length - 1; i >= 0; i--) {
    if (text[i - 1] === "\\") continue;
    if (text[i] === "]") depth++;
    if (text[i] === "[" && --depth === 0) return i;
  }
  return source.length;
}

// The sanitized tree still has the original destination. Harden would turn
// "./path" into "/path" or drop a bare path. Keep it out of DOM attributes.
function markFileReferences(tree: Root, source: string) {
  const references: MarkdownFileReference[] = [];
  const pendingLabel = trailingLabelStart(source);
  function visit(node: Root | RootContent) {
    if (node.type === "element") {
      if (node.tagName === "pre") return;
      const start = node.position?.start.offset;
      const marker = start !== undefined ? source[start] : undefined;
      let ref: MarkdownFileReference | undefined;
      if (node.tagName === "code") {
        if (marker === "`" && start !== undefined && start < pendingLabel)
          ref = { kind: "code", value: textContent(node) };
      } else if (node.tagName === "a" || node.tagName === "img") {
        const image = node.tagName === "img";
        const url = image ? node.properties.src : node.properties.href;
        if (typeof url === "string" && url && !/^(?:[a-z][a-z\d+.-]*:|#)/iu.test(url)) {
          // A file action has one label. Keep the original container offsets so
          // citations inside formatted labels land beside the action.
          const label = textContent(node);
          node.tagName = "span";
          node.properties = {};
          node.children = [{ type: "text", value: label }];
          if (marker === (image ? "!" : "[")) {
            ref = { kind: image ? "image" : "link", value: url, label };
          }
        }
      } else {
        node.children.forEach(visit);
      }
      // CommonMark replaces a NUL with U+FFFD. Do not open a different
      // file whose name contains the replacement character.
      if (ref && !source.slice(start, node.position?.end.offset).includes("\0")) {
        node.data = { ...node.data, fileReference: ref };
        references.push(ref);
      }
    } else if (node.type === "root") node.children.forEach(visit);
  }
  visit(tree);
  return references;
}

export const fileRemendOptions = { inlineCode: false };
export const conversationRehypePlugins = [
  ...fileSanitizePlugins,
  () => (tree: Root, file: { toString(): string }) => {
    markFileReferences(tree, file.toString());
  },
  [harden, { ...markdownUrlPolicy, linkBlockPolicy: BlockPolicy.textOnly, imageBlockPolicy: BlockPolicy.textOnly }],
] satisfies NonNullable<StreamdownProps["rehypePlugins"]>;

// Offscreen transcript rows can be unmounted. Inspect the message with the
// same Streamdown blocks, remark extensions and sanitized nodes as the renderer.
const parser = unified()
  .use(remarkParse)
  .use([
    ...cjk.remarkPluginsBefore,
    ...Object.values(defaultRemarkPlugins),
    ...cjk.remarkPluginsAfter,
    math.remarkPlugin,
  ])
  .use(remarkRehype, { allowDangerousHtml: true })
  .use(fileSanitizePlugins)
  .freeze();

export function createMarkdownFileIndex() {
  // Keep only blocks in the current snapshot. A delta cannot invalidate a
  // finished block, and a late data part needs only a fresh file lookup.
  let previous = new Map<string, MarkdownFileReference[]>();
  return (texts: string[]) => {
    const blocks = new Map<string, MarkdownFileReference[]>();
    for (const text of texts) {
      if (!text.includes("]") && !text.includes("`")) continue;
      for (const block of parseMarkdownIntoBlocks(remend(text, fileRemendOptions))) {
        if ((!block.includes("]") && !block.includes("`")) || blocks.has(block)) continue;
        const refs = previous.get(block) ?? markFileReferences(parser.runSync(parser.parse(block), block), block);
        blocks.set(block, refs);
      }
    }
    previous = blocks;
    return blocks.values();
  };
}
