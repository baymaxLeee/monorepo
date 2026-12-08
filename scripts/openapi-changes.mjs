import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
const baseline = git("rev-parse", "--verify", "--end-of-options", (process.argv[2] ?? "HEAD") + "^{commit}").trim();
const pattern = "schemas/openapi/*.json";
const tracked = git("diff", "--name-only", "--no-renames", "-z", baseline, "--", pattern);
const added = git("ls-files", "--others", "--exclude-standard", "-z", "--", pattern);
const oldFiles = new Set(git("ls-tree", "-rz", "--name-only", baseline, "--", "schemas/openapi").split("\0"));
for (const file of new Set((tracked + added).split("\0").filter(Boolean))) {
  if (!existsSync(file)) console.log(`Removed ${file}`);
  else if (!oldFiles.has(file)) console.log(`Added ${file}`);
  else {
    console.log(file);
    execFileSync(
      join(import.meta.dirname, "run-cached-go-tool.sh"),
      [
        "github.com/oasdiff/oasdiff",
        "github.com/oasdiff/oasdiff",
        "v1.42.0",
        "changelog",
        "--allow-external-refs=false",
        baseline + ":" + file,
        file,
      ],
      { stdio: "inherit" },
    );
  }
}
