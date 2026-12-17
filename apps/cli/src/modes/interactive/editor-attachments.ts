import { randomInt } from "node:crypto";

import { type ImageDraft, imageLabel, validateFiles } from "../../cli/file-processor.ts";
import { theme } from "./theme/theme.ts";

// A fixed-width object reference occupies the same cells as its display label.
// Only handles issued by this editor resolve. Undo, kill/yank and local history
// can retain references without retaining or exposing the temporary path.
const cell = /[\uE000-\uF8FF]/gu;
const run = new RegExp(cell.source + "+", "gu");
const cells = imageLabel(1).length;
// Match only complete registered references, even beside private-use characters
// from pasted text or a custom font.
const element = new RegExp("(?=(" + cell.source + "{" + cells + "}))", "gu");

export class EditorAttachments {
  private readonly images = new Map<string, string>();

  get active() {
    return this.images.size > 0;
  }
  readonly width = cells;
  attach(path: string, draft: string) {
    validateFiles(this.entries(draft).length + 1);
    // Keep the positions disjoint so a partially undone element has a
    // recognizable beginning and end. Never consume an existing draft glyph.
    const used = new Set(draft.match(cell));
    const range = Math.floor((0xf900 - 0xe000) / cells);
    let id = "";
    for (let index = 0; index < cells; index++) {
      const base = 0xe000 + index * range;
      const seed = randomInt(range);
      let offset = 0;
      while (used.has(String.fromCharCode(base + ((seed + offset) % range)))) {
        if (++offset === range) throw new Error("Could not insert another image. Start a new message.");
      }
      id += String.fromCharCode(base + ((seed + offset) % range));
    }
    this.images.set(id, path);
    return id;
  }

  entries(text: string) {
    if (!this.images.size) return [];
    return Array.from(text.matchAll(element))
      .filter(([, id]) => this.images.has(id!))
      .map((match, i) => ({ start: match.index, end: match.index + cells, id: match[1]!, label: imageLabel(i + 1) }));
  }

  // A wrap or the cursor may split a label. Style each visible fragment after
  // layout, never searching the rendered text for lookalike labels.
  decorate(rows: string[], text: string) {
    const entries = this.entries(text);
    if (!entries.length) return;
    const labels = new Map<string, string>();
    for (const { id, label } of entries) {
      for (let i = 0; i < id.length; i++) labels.set(id[i]!, label[i]!);
    }
    for (let i = 1; i < rows.length; i++) {
      rows[i] = rows[i]!.replace(run, (fragment) => {
        const label = fragment.replace(cell, (c) => labels.get(c) ?? c);
        return label === fragment ? fragment : theme.fg("editorAttachment", label);
      });
    }
  }

  partial(text: string, col: number) {
    // Each native undo step restores one cell of a deleted element.
    for (const id of this.images.keys()) {
      const before = text[col - 1] ? id.indexOf(text[col - 1]!) : -1;
      if (before >= 0 && before < cells - 1 && text.endsWith(id.slice(0, before + 1), col)) return true;
      const after = text[col] ? id.indexOf(text[col]!) : -1;
      if (after > 0 && text.startsWith(id.slice(after), col)) return true;
    }
    return false;
  }

  submit(raw: string): { line: string; draft: ImageDraft } | undefined {
    const entries = this.entries(raw);
    if (!entries.length) return;
    const images = entries.map(({ start, end, id }) => ({ start, end, path: this.images.get(id)! }));
    return { line: this.labels(raw, entries), draft: { raw, images } };
  }

  private labels(text: string, entries: { id: string; label: string }[]) {
    for (const { id, label } of entries) text = text.replace(id, label);
    return text;
  }

  externalEdit(draft: string) {
    // A plain-text editor cannot distinguish identical labels. Reserve any
    // numbers already present as literal text before exporting the attachments.
    const used = new Set(draft.match(/\[Image #\d+\]/gu));
    let number = 1;
    const entries = this.entries(draft).map(({ id }) => {
      while (used.has(imageLabel(number))) number++;
      return { id, label: imageLabel(number++) };
    });
    const content = this.labels(draft, entries);
    return {
      content,
      restore: (edited: string) => {
        for (const { label, id } of entries) {
          if (edited.indexOf(label) === edited.lastIndexOf(label)) edited = edited.replace(label, id);
        }
        return edited;
      },
    };
  }
}
