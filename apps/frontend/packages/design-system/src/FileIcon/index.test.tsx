import {
  BookOpenText,
  Braces,
  CodeXml,
  Container,
  FileCog,
  FileQuestion,
  FileSpreadsheet,
  FileType2,
  Hash,
  Package,
} from "lucide-react";
import { expect, test } from "vitest";

import { getFileIcon } from "./index";

test.each([
  ["README.md", BookOpenText],
  ["src/example.ts", FileType2],
  ["styles/example.css", Hash],
  ["data/example.json", Braces],
  ["cmd/server.go", CodeXml],
  ["config/example.yaml", FileCog],
  ["reports/example.xlsx", FileSpreadsheet],
  ["Dockerfile", Container],
  ["package.json", Package],
  ["unknown.custom-extension", FileQuestion],
])("selects a meaningful shared icon for %s", (filename, icon) => {
  expect(getFileIcon(filename)).toBe(icon);
});
