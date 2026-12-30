import { tool } from "ai";
import { z } from "zod";

import { callTurn } from "../../protocol/session-projection/selectors.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";
import { defineAgentTool } from "../core/manifest.js";
import { toolOutcomeData, ToolBlockedError } from "../core/outcome.js";
import type { AgentToolManifest } from "../core/types.js";

export type SkillFileResource =
  | { storageKind: "inline"; mimeType: string | null; content: string }
  | {
      storageKind: "asset";
      mimeType: string | null;
      assetId: string;
      revisionId: string;
      sizeBytes: number;
      sha256: string;
      url: string;
    };

export interface SkillReference extends SkillListing {
  revision: string;
}

export interface SkillSourceEntry extends SkillReference {
  loadBody: (signal?: AbortSignal) => Promise<string>;
  loadFile?: (path: string, signal?: AbortSignal) => Promise<SkillFileResource>;
}

/** Per-run skill source: L1 listings plus host-owned, on-demand immutable loaders. */
export interface SkillSource {
  skills: readonly SkillSourceEntry[];
  activeSkillName?: string | null;
  history?: { view: SessionView; turnId: string };
}

function committedSkills(history: SkillSource["history"], skills: ReadonlyMap<string, SkillSourceEntry>) {
  const loaded = new Set<string>();
  if (!history) return loaded;
  const { view, turnId } = history;
  for (const call of Object.values(view.calls)) {
    if (call.capability.name !== "load_skill" || call.outcome !== "completed" || callTurn(view, call) !== turnId)
      continue;
    const { name, revision } = loadSkillOutputSchema
      .pick({ name: true, revision: true })
      .parse(toolOutcomeData(call.output));
    if (skills.get(name)?.revision !== revision) throw new Error("Changed committed Skill: " + name);
    loaded.add(name);
  }
  return loaded;
}

/** A skill advertised to the model in `<available_skills>`. The renderer owns
 * the markup; a contributor only supplies the structured name/description, so it
 * can never inject raw system instructions through this channel. */
export interface SkillListing {
  name: string;
  description: string;
}

const loadSkillOutputSchema = z.object({
  revision: z.string().min(1),
  name: z.string(),
  instructions: z.string(),
});

/**
 * Resolves the skills a run advertises and the single `load_skill` tool that
 * pulls their bodies. `load_skill` refuses any name not in the advertised set,
 * so only skills selected by the host can be loaded.
 */
export function createSkillCatalog(source: SkillSource, lifetime: AbortSignal) {
  const inventory = new Map<string, SkillSourceEntry>();
  for (const skill of source.skills) {
    if (inventory.has(skill.name)) throw new Error("duplicate advertised skill name: " + skill.name);
    inventory.set(skill.name, skill);
  }
  const loaded = committedSkills(source.history, inventory);
  if (source.activeSkillName && inventory.has(source.activeSkillName)) loaded.add(source.activeSkillName);
  const pending = new Set<string>();
  return function resolveSkills(
    names: readonly string[],
    discovered: readonly SkillSourceEntry[] = [],
  ): {
    manifests: AgentToolManifest[];
    skills: SkillListing[];
  } {
    const skills = new Map<string, SkillSourceEntry>();
    for (const name of names) {
      const entry = inventory.get(name);
      if (!entry) throw new Error("Undeclared skill: " + name);
      skills.set(name, entry);
    }
    for (const entry of discovered) {
      if (skills.has(entry.name)) throw new Error("duplicate advertised skill name: " + entry.name);
      skills.set(entry.name, entry);
    }
    if (!skills.size) return { manifests: [], skills: [] };
    const manifests: AgentToolManifest[] = [];
    const loadSkill = defineAgentTool(
      "load_skill",
      tool({
        description:
          "Load guidance for a skill listed by load_plugin or in <available_skills>. Each skill loads once per turn. Call this as the only tool in the current step. After observing the result, apply only the guidance consistent with the user's current request.",
        inputSchema: z.object({ name: z.string().min(1) }),
        outputSchema: loadSkillOutputSchema,
        execute: async ({ name }, { abortSignal }) => {
          lifetime.throwIfAborted();
          abortSignal?.throwIfAborted();
          if (loaded.has(name) || pending.has(name)) {
            throw new ToolBlockedError({
              code: "SKILL_ALREADY_LOADED",
              message: "skill already loaded or being loaded in this turn: " + name,
              retryable: false,
              source: "skill",
            });
          }
          const loader = skills.get(name);
          if (!loader) {
            throw new ToolBlockedError({
              code: "SKILL_NOT_AVAILABLE",
              message: `unknown skill: ${name}`,
              retryable: false,
              source: "skill",
            });
          }
          pending.add(name);
          try {
            const instructions = await loader.loadBody(abortSignal);
            lifetime.throwIfAborted();
            abortSignal?.throwIfAborted();
            if (!instructions.trim()) throw new Error("Empty Skill: " + name);
            loaded.add(name);
            return { name, revision: loader.revision, instructions };
          } finally {
            pending.delete(name);
          }
        },
        toModelOutput: ({ output }) => ({
          type: "text",
          value: `<loaded_skill name="${output.name}">\n${output.instructions}\n</loaded_skill>`,
        }),
      }),
      {
        capability: "external",
        effect: "read",
        trust: "closed",
        execution: "inline",
        source: "skill",
      },
      {
        summary: "Load detailed instructions for a matching skill on demand.",
        constraints: [
          "Use the exact name listed by load_plugin or in <available_skills>.",
          "Load each relevant skill once per logical turn.",
          "Call alone, then observe the instructions before choosing downstream actions.",
        ],
        parallelizable: false,
      },
    );
    manifests.push(loadSkill);

    const readSkillFile = defineAgentTool(
      "read_skill_file",
      tool({
        description:
          "Read one relative file from a previously loaded skill, using its exact name. Use only when SKILL.md requires that resource.",
        inputSchema: z.object({
          name: z.string().min(1),
          path: z.string().min(1).max(1024),
        }),
        outputSchema: z.discriminatedUnion("storageKind", [
          z.object({
            name: z.string(),
            path: z.string(),
            storageKind: z.literal("inline"),
            mimeType: z.string().nullable(),
            content: z.string(),
          }),
          z.object({
            name: z.string(),
            path: z.string(),
            storageKind: z.literal("asset"),
            mimeType: z.string().nullable(),
            assetId: z.string(),
            revisionId: z.string(),
            sizeBytes: z.number().int().nonnegative(),
            sha256: z.string(),
            url: z.string(),
          }),
        ]),
        execute: async ({ name, path }, { abortSignal }) => {
          lifetime.throwIfAborted();
          abortSignal?.throwIfAborted();
          if (!loaded.has(name)) {
            throw new ToolBlockedError({
              code: "SKILL_NOT_ACTIVE",
              message: `skill is not active in this logical turn: ${name}`,
              retryable: false,
              source: "skill",
            });
          }
          const loader = skills.get(name)?.loadFile;
          if (!loader) {
            throw new ToolBlockedError({
              code: "SKILL_FILE_NOT_AVAILABLE",
              message: `skill has no readable files: ${name}`,
              retryable: false,
              source: "skill",
            });
          }
          const file = await loader(path, abortSignal);
          lifetime.throwIfAborted();
          abortSignal?.throwIfAborted();
          return { name, path, ...file };
        },
        toModelOutput: ({ output }) =>
          output.storageKind === "inline"
            ? {
                type: "text",
                value: `<skill_file>\nName: ${output.name}\nPath: ${JSON.stringify(output.path)}\n${output.content}\n</skill_file>`,
              }
            : {
                type: "text",
                value: `<skill_file_asset>\n${JSON.stringify(output)}\n</skill_file_asset>`,
              },
      }),
      {
        capability: "external",
        effect: "read",
        trust: "closed",
        execution: "inline",
        source: "skill",
      },
      {
        summary: "Read one resource from a loaded Skill package.",
        constraints: ["Read only paths advertised by the loaded Skill."],
        parallelizable: true,
      },
    );
    if ([...skills.values()].some((skill) => skill.loadFile)) {
      manifests.push(readSkillFile);
    }

    return {
      manifests,
      skills: [...skills.values()]
        .filter((skill) => skill.name !== source?.activeSkillName)
        .map(({ name, description }) => ({ name, description })),
    };
  };
}
