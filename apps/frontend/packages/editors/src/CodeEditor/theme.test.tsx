import { undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { render, waitFor } from "@testing-library/react";
import { expect, test } from "vitest";

import { CodeEditor } from "./component";

test.each([
  ["example.ts", "const value = 'hello'", "const", "'hello'"],
  ["example.json", '{"enabled": true}', '"enabled"', "true"],
  ["example.py", 'return "hello"', "return", '"hello"'],
  ["example.css", "body { color: red; }", "color", "red"],
  ["example.less", "@primary: red; .box { color: @primary; }", "color", "red"],
  ["example.sql", "SELECT 'active' FROM users;", "SELECT", "'active'"],
  ["example.cpp", "bool ready = true;", "bool", "true"],
  ["example.swift", 'let greeting = "hello"', "let", '"hello"'],
  ["example.go", "func main() { return }", "func", "main"],
  ["example.rs", "fn main() { let ready = true; }", "fn", "true"],
  ["example.rb", 'def greet; puts "hello"; end', "def", '"hello"'],
  ["example.zig", 'const std = @import("std"); pub fn main() void {}', "const", '"std"'],
  ["example.ex", 'def greet, do: "hello"', "def", '"hello"'],
])("renders distinct syntax tokens in %s", async (fileName, value, first, second) => {
  const { container } = render(<CodeEditor fileName={fileName} value={value} />);
  await waitFor(() => {
    const spans = Array.from(container.querySelectorAll(".cm-line span"));
    const firstClass = spans.find((span) => span.textContent === first)?.className;
    const secondClass = spans.find((span) => span.textContent === second)?.className;
    expect(firstClass).toBeTruthy();
    expect(secondClass).toBeTruthy();
    expect(firstClass).not.toBe(secondClass);
  });
});

test("paints only the selected text across lines and clears it when the caret collapses", () => {
  const { container } = render(<CodeEditor fileName="range.ts" value={"let alpha = 1;\n\nlet beta = 2;"} />);
  const view = EditorView.findFromDOM(container.querySelector(".cm-content")!)!;
  const start = 4;
  const end = view.state.doc.line(3).from + 3;
  view.dispatch({ selection: { anchor: end, head: start } });
  expect(Array.from(container.querySelectorAll(".cm-fileSelection"), (el) => el.textContent).join("")).toBe(
    "alpha = 1;let",
  );
  expect(container.querySelectorAll(".cm-fileSelectedBreak")).toHaveLength(1);
  view.dispatch({ selection: { anchor: end } });
  expect(container.querySelector(".cm-fileSelection, .cm-fileSelectedBreak")).toBeNull();
});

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
