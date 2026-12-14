import { expect, test } from "vitest";

import { createPartialJsonTextExtractor, extractTextFromPartialJson } from "./utils";

test("partial polish JSON scans appended chunks once across keys, escapes and unicode splits", () => {
  const extractor = createPartialJsonTextExtractor();
  for (const chunk of ['[{"con', 'tent":"first\\nline","type":"p"},{"content":"中\\u', '6587","type":"p"}]']) {
    extractor.append(chunk);
  }
  expect(extractor.text()).toBe("first\nline\n中文");
  expect(extractTextFromPartialJson('[{"content":"first\\nline"},{"content":"中\\u6587"}]')).toBe("first\nline\n中文");
});

test("partial polish JSON exposes only the currently appended content value", () => {
  const extractor = createPartialJsonTextExtractor();
  extractor.append('[{"type":"paragraph","content":"hello');
  expect(extractor.text()).toBe("hello");
  extractor.append(' world"},{"content":"next');
  expect(extractor.text()).toBe("hello world\nnext");
});
