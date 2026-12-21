import { canonicalDigest, type SkillSourceEntry, ToolBlockedError } from "@repo/runtime-core";

import type { MountedExtension } from "./extension.js";

/** Closures are bound to a single release. Paths never reach a filesystem at execution time. */
export function pluginSkills(extension: MountedExtension): SkillSourceEntry[] {
  return extension.inventory.skills.map((skill) => {
    const name = extension.manifest.id + ":" + skill.name;
    return {
      name,
      description: skill.description,
      revision: canonicalDigest(skill),
      async loadBody() {
        const body = extension.loadBody(skill.id);
        if (!body) throw new Error("Missing extension skill: " + name);
        return body;
      },
      ...(skill.resources.length && {
        async loadFile(path: string) {
          const content = extension.loadFile(skill.id, path);
          if (content === undefined)
            throw new ToolBlockedError({
              code: "SKILL_FILE_NOT_AVAILABLE",
              message: "Unknown Skill reference",
              retryable: false,
              source: "skill",
            });
          return { storageKind: "inline" as const, mimeType: "text/plain", content };
        },
      }),
    };
  });
}
