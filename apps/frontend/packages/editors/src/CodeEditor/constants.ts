import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  HighlightStyle,
  indentOnInput,
  syntaxHighlighting,
} from "@codemirror/language";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import type { Range } from "@codemirror/state";
import {
  WidgetType,
  Decoration,
  EditorView,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import { tags } from "@lezer/highlight";

import { selectionBackground } from "./selection-outline";

// Codex Desktop 26.1201.41126, Pierre file view (331458). Map the Codex
// Light/Dark TextMate scopes (61942/366084) onto the installed Lezer grammars.
const fileHighlightStyle = HighlightStyle.define([
  { tag: [tags.comment, tags.punctuation, tags.operator, tags.quote], color: "var(--code-muted)" },
  { tag: [tags.keyword, tags.modifier, tags.tagName, tags.heading], color: "var(--code-keyword)" },
  { tag: [tags.variableName, tags.self, tags.definition(tags.propertyName)], color: "var(--code-variable)" },
  { tag: tags.propertyName, color: "var(--code-muted)" },
  {
    tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.typeName, tags.className],
    color: "var(--code-function)",
  },
  { tag: [tags.string, tags.monospace], color: "var(--code-string)" },
  { tag: tags.regexp, color: "var(--code-regexp)" },
  {
    tag: [
      tags.number,
      tags.bool,
      tags.null,
      tags.atom,
      tags.attributeName,
      tags.escape,
      tags.arithmeticOperator,
      tags.compareOperator,
      tags.logicOperator,
      tags.bitwiseOperator,
    ],
    color: "var(--code-literal)",
  },
  { tag: [tags.link, tags.url], color: "var(--code-function)", textDecoration: "underline" },
  { tag: tags.strong, fontWeight: "bold" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.strikethrough, textDecoration: "line-through" },
]);

const selectedText = Decoration.mark({ class: "cm-fileSelection" });
class SelectedLineBreak extends WidgetType {
  toDOM() {
    const marker = document.createElement("span");
    marker.className = "cm-fileSelectedBreak";
    marker.setAttribute("aria-hidden", "true");
    return marker;
  }
}

const selectedBreak = Decoration.widget({ widget: new SelectedLineBreak(), side: 1 });

// Keep syntax spans inside one selection mark so their boundaries do not
// introduce corners. CodeMirror splits the mark at each hard line break.
const fileSelection = EditorView.outerDecorations.of((view) => {
  const marks: Range<Decoration>[] = [];
  const { doc, selection } = view.state;
  for (const { from, to } of selection.ranges) {
    if (from === to) continue;
    marks.push(selectedText.range(from, to));
    for (const visible of view.visibleRanges) {
      const end = Math.min(to, visible.to);
      for (let pos = Math.max(from, visible.from); pos < end;) {
        const line = doc.lineAt(pos);
        if (pos === line.to && line.to < to) marks.push(selectedBreak.range(line.to));
        pos = line.to + 1;
      }
    }
  }
  return Decoration.set(marks, true);
});

export const fileEditorTheme = [
  syntaxHighlighting(fileHighlightStyle),
  fileSelection,
  selectionBackground,
  EditorView.theme({
    "&": { height: "100%", minWidth: "0", fontSize: "var(--code-size)", color: "var(--code-text)" },
    "&.cm-focused": { outline: "none" },
    ".cm-scroller": {
      fontFamily: 'ui-monospace, "SFMono-Regular", "SF Mono", Menlo, Consolas, "Liberation Mono", monospace',
      lineHeight: "round(nearest, calc(var(--code-size) * 1.8), 1px)",
      overflow: "auto",
    },
    ".cm-content": {
      minInlineSize: "0",
      paddingBlock: "0 calc(var(--spacing) * 16)",
      caretColor: "var(--code-cursor)",
    },
    ".cm-line": { paddingInline: "1ch" },
    ".cm-gutters": { backgroundColor: "transparent", border: "none", color: "var(--code-gutter)" },
    ".cm-lineNumbers .cm-gutterElement": { paddingInline: "1ch 0" },
    ".cm-foldGutter .cm-gutterElement span": { opacity: "0" },
    ".cm-gutters:hover .cm-foldGutter span": {
      opacity: "1",
    },
    ".cm-activeLine": { backgroundColor: "transparent" },
    "&.cm-focused:not(:has(.cm-fileSelection, .cm-fileSelectedBreak)) .cm-activeLine": {
      backgroundColor: "var(--code-line-highlight)",
    },
    ".cm-activeLineGutter": { backgroundColor: "transparent" },
    "&.cm-focused .cm-activeLineGutter": { color: "var(--code-cursor)" },
    ".cm-cursor, .cm-dropCursor": { borderLeft: "2px solid var(--code-cursor)" },
    // drawSelection still owns caret geometry, blink, bidi and touch handles.
    ".cm-selectionBackground": { display: "none" },
    ".cm-fileSelection, .cm-fileSelection *": { color: "var(--code-selection-text)" },
    ".cm-fileSelectedBreak": { display: "inline-block", verticalAlign: "top", width: "0", height: "1lh" },
    ".cm-fileSelectionLayer svg": {
      display: "block",
      width: "1px",
      height: "1px",
      overflow: "visible",
      fill: "var(--code-selection)",
    },
  }),
];

export const editorAppearance = {
  light: EditorView.darkTheme.of(false),
  dark: EditorView.darkTheme.of(true),
};

export const basicSetup = [
  lineNumbers(),
  highlightActiveLineGutter(),
  highlightSpecialChars(),
  history(),
  foldGutter(),
  drawSelection({ drawRangeCursor: false, cursorBlinkRate: 1200 }),
  dropCursor(),
  indentOnInput(),
  bracketMatching(),
  closeBrackets(),
  highlightActiveLine(),
  highlightSelectionMatches(),
  keymap.of([
    ...closeBracketsKeymap,
    ...defaultKeymap,
    ...searchKeymap,
    ...historyKeymap,
    ...foldKeymap,
    indentWithTab,
  ]),
];
