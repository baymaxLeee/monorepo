import { styleText } from "node:util";

import * as Diff from "diff";

import { assistant, failure, muted, accent } from "./theme";

/**
 * Compute word-level diff and render with inverse on changed parts.
 * Separates common indentation before diffing so a leading insertion cannot consume it.
 */
function renderIntraLineDiff(oldContent: string, newContent: string): { removedLine: string; addedLine: string } {
  let commonIndentLength = 0;
  while (
    commonIndentLength < oldContent.length &&
    oldContent[commonIndentLength] === newContent[commonIndentLength] &&
    /\s/.test(oldContent[commonIndentLength])
  ) {
    commonIndentLength++;
  }

  const commonIndent = oldContent.slice(0, commonIndentLength);
  const wordDiff = Diff.diffWordsWithSpace(oldContent.slice(commonIndentLength), newContent.slice(commonIndentLength));
  let removedLine = commonIndent;
  let addedLine = commonIndent;
  let isFirstRemoved = true;
  let isFirstAdded = true;

  for (const part of wordDiff) {
    if (part.removed) {
      let value = part.value;
      // Strip leading whitespace from the first removed part
      if (isFirstRemoved) {
        const leadingWs = value.match(/^(\s*)/)?.[1] || "";
        value = value.slice(leadingWs.length);
        removedLine += leadingWs;
        isFirstRemoved = false;
      }
      if (value) {
        removedLine += styleText("inverse", value);
      }
    } else if (part.added) {
      let value = part.value;
      // Strip leading whitespace from the first added part
      if (isFirstAdded) {
        const leadingWs = value.match(/^(\s*)/)?.[1] || "";
        value = value.slice(leadingWs.length);
        addedLine += leadingWs;
        isFirstAdded = false;
      }
      if (value) {
        addedLine += styleText("inverse", value);
      }
    } else {
      removedLine += part.value;
      addedLine += part.value;
    }
  }

  return { removedLine, addedLine };
}

// The patch protocol has prefixes but no line-number column. Keep the original spacing.
export function renderDiff(text: string) {
  const lines = text.split("\n");
  const output: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const next = lines[i + 1];
    if (
      line.startsWith("-") &&
      next?.startsWith("+") &&
      !lines[i - 1]?.startsWith("-") &&
      !lines[i + 2]?.startsWith("+")
    ) {
      const { removedLine, addedLine } = renderIntraLineDiff(line.slice(1), next.slice(1));
      output.push(failure("-" + removedLine), assistant("+" + addedLine));
      i++;
    } else {
      const paint = line.startsWith("+")
        ? assistant
        : line.startsWith("-")
          ? failure
          : line.startsWith("***")
            ? accent
            : muted;
      output.push(paint(line));
    }
  }
  return output.join("\n");
}
