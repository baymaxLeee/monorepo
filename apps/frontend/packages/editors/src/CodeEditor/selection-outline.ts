import { layer, type LayerMarker } from "@codemirror/view";

interface SelectionRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

type Point = [number, number];

function roundedOutline(rows: SelectionRect[], radius: number) {
  const right: Point[] = [];
  const left: Point[] = [];
  for (const [i, row] of rows.entries()) {
    const previous = rows[i - 1];
    if (!previous || previous.right !== row.right) {
      if (previous) right.push([previous.right, row.top]);
      right.push([row.right, row.top]);
    }
    if (!previous || previous.left !== row.left) {
      if (previous) left.push([previous.left, row.top]);
      left.push([row.left, row.top]);
    }
  }
  const last = rows[rows.length - 1];
  const corners = [...right, [last.right, last.bottom], [last.left, last.bottom], ...left.reverse()];
  return (
    corners
      .map(([x, y], i) => {
        const [px, py] = corners[(i + corners.length - 1) % corners.length];
        const [nx, ny] = corners[(i + 1) % corners.length];
        const r = Math.min(
          radius,
          (Math.abs(px - x) + Math.abs(py - y)) / 2,
          (Math.abs(nx - x) + Math.abs(ny - y)) / 2,
        );
        return `${i === 0 ? "M" : "L"}${x + Math.sign(px - x) * r},${y + Math.sign(py - y) * r} Q${x},${y} ${x + Math.sign(nx - x) * r},${y + Math.sign(ny - y) * r}`;
      })
      .join(" ") + " Z"
  );
}

// Build the contour from visual rows, so wrapping, tabs and proportional
// fallback glyphs have the same geometry as the text painted by the browser.
export function selectionOutlines(rects: SelectionRect[], radius = 3) {
  const sorted = [...rects].sort((a, b) => a.top - b.top || a.left - b.left);
  const rows: SelectionRect[] = [];
  for (const rect of sorted) {
    const last = rows[rows.length - 1];
    if (last && last.top === rect.top && rect.left <= last.right) {
      last.right = Math.max(last.right, rect.right);
    } else {
      rows.push({ ...rect });
    }
  }
  const paths: string[] = [];
  let run: SelectionRect[] = [];
  for (const row of rows) {
    const last = run[run.length - 1];
    if (last && (last.bottom !== row.top || row.right <= last.left || row.left >= last.right)) {
      paths.push(roundedOutline(run, radius));
      run = [];
    }
    run.push(row);
  }
  if (run.length) paths.push(roundedOutline(run, radius));
  return paths;
}

class SelectionOutline implements LayerMarker {
  constructor(readonly path: string) {}

  eq(other: SelectionOutline) {
    return other.path === this.path;
  }

  draw() {
    const wrapper = document.createElement("div");
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const path = document.createElementNS(svg.namespaceURI, "path");
    path.setAttribute("d", this.path);
    svg.append(path);
    wrapper.append(svg);
    return wrapper;
  }
}

export const selectionBackground = layer({
  above: false,
  class: "cm-fileSelectionLayer",
  update: (update) => update.selectionSet || update.docChanged || update.viewportChanged,
  markers(view) {
    if (view.state.selection.ranges.every((range) => range.empty)) return [];
    const origin = view.scrollDOM.querySelector(".cm-fileSelectionLayer")!.getBoundingClientRect();
    const rects: SelectionRect[] = [];
    const lineHeight = parseFloat(getComputedStyle(view.contentDOM).lineHeight) * view.scaleY;
    for (const mark of view.contentDOM.querySelectorAll(".cm-fileSelection, .cm-fileSelectedBreak")) {
      const isBreak = mark.classList.contains("cm-fileSelectedBreak");
      for (const rect of mark.getClientRects()) {
        if (!isBreak && !rect.width) continue;
        const top = (rect.top + rect.bottom - lineHeight) / 2 - origin.top;
        rects.push({
          top: Math.round(top),
          bottom: Math.round(top + lineHeight),
          left: rect.left - origin.left,
          right: rect.right - origin.left + (isBreak ? view.defaultCharacterWidth / 2 : 0),
        });
      }
    }
    const path = selectionOutlines(rects, 3 * view.scaleX).join(" ");
    return path ? [new SelectionOutline(path)] : [];
  },
});
