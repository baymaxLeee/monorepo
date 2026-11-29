import { undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { render, waitFor } from "@testing-library/react";
import { expect, test } from "vitest";

import { CodeEditor } from "./component";

test("updates an open editor and a restored file without losing its selection", async () => {
  const { container, rerender } = render(<CodeEditor fileId="a" value="alpha" />);
  const view = EditorView.findFromDOM(container.querySelector(".cm-content")!)!;
  view.dispatch({ changes: { from: 5, insert: "!" } });
  view.dispatch({ selection: { anchor: 1, head: 4 } });
  rerender(<CodeEditor fileId="b" value="beta" />);
  try {
    document.documentElement.classList.add("dark");
    await waitFor(() => expect(view.state.facet(EditorView.darkTheme)).toBe(true));
    rerender(<CodeEditor fileId="a" value="alpha!" />);
    expect(view.state.facet(EditorView.darkTheme)).toBe(true);
    expect(view.state.doc.toString()).toBe("alpha!");
    expect(view.state.selection.main.from).toBe(1);
    expect(view.state.selection.main.to).toBe(4);
    expect(undo(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("alpha");
  } finally {
    document.documentElement.classList.remove("dark");
  }
});
