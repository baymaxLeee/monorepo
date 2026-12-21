import assert from "node:assert/strict";
import test from "node:test";

import { toolOutcomeData } from "../core/outcome.js";
import { createSkillCatalog } from "./load-skill.js";

test("standalone skill discovery admits only the supplied subset and never reads inactive content", async () => {
  const reads: string[] = [];
  const skill = (name: string) => ({
    name,
    revision: "v1",
    description: "Guide",
    loadBody: async () => {
      reads.push(name);
      return "Help";
    },
  });
  const resolve = createSkillCatalog({ skills: [skill("first"), skill("second")] }, new AbortController().signal);
  assert.throws(() => resolve(["unknown"]), /Undeclared/);
  assert.deepEqual(resolve([]).manifests, []);
  const first = resolve(["first"]);
  const run = (scope: typeof first, name: string) =>
    scope.manifests[0]!.tool!.execute!({ name } as never, { toolCallId: name, messages: [], context: undefined });
  assert.match(JSON.stringify(await run(first, "second")), /SKILL_NOT_AVAILABLE/);
  assert.deepEqual(reads, []);
  assert.partialDeepStrictEqual(toolOutcomeData(await run(first, "first")), { name: "first", instructions: "Help" });
  const combined = resolve(["first", "second"]);
  assert.match(JSON.stringify(await run(combined, "first")), /SKILL_ALREADY_LOADED/);
  assert.partialDeepStrictEqual(toolOutcomeData(await run(combined, "second")), { name: "second", revision: "v1" });
  assert.deepEqual(reads, ["first", "second"]);
});
