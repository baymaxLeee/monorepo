import { writeFile, chmod } from "node:fs/promises";
import { resolve } from "node:path";

import { buildLocalApp } from "@repo/local-agent-runtime/build";
const root = resolve(import.meta.dirname, "..");
const output = process.argv[2] ? resolve(process.argv[2]) : resolve(root, "dist");
await buildLocalApp(output, {
  cli: resolve(root, "src/main.ts"),
});
const entry = resolve(output, "baymax");
await writeFile(
  entry,
  `#!/bin/sh
entry=$(/usr/bin/readlink -f "$0") || exit 1
dir=\${entry%/*}
exec "$dir/node" "$dir/cli.cjs" "$@"
`,
);
await chmod(entry, 0o755);
