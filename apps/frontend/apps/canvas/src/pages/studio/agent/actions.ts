import type { AgentAction } from "@ui-sdk/react/agent";
import { z } from "zod";

import { canvasnode } from "@/domain";

export const creatable = {
  text: canvasnode.CanvasNodeType.TEXT,
  textGeneration: canvasnode.CanvasNodeType.TEXT_GENERATION,
  imageGeneration: canvasnode.CanvasNodeType.IMAGE_GENERATION,
  videoGeneration: canvasnode.CanvasNodeType.VIDEO_GENERATION,
};
const createType = z.enum(Object.keys(creatable) as (keyof typeof creatable)[]);
const id = z.string().min(1);
const revision = z.number().int().nonnegative();
const ids = z.array(id).min(1);
export const signatures = {
  selectNodes: "[nodeIds[]]",
  createNode: "[type: text|textGeneration|imageGeneration|videoGeneration, x, y, text? (text only)]",
  renameNode: "[nodeId, revision, name]",
  editContent: "[nodeId, revision, textOrPrompt]",
  moveNode: "[nodeId, revision, x, y]",
  deleteNode: "[nodeId, revision]",
  connectNodes: "[sourceId, targetId]",
  arrangeNodes: "[nodeIds[]]",
};

const targets = z.tuple([ids]);
const edit = z.tuple([id, revision, z.string()]);
export const boardArgs = {
  selectNodes: targets,
  createNode: z
    .tuple([createType, z.number(), z.number(), z.string().optional()])
    .refine(([type, , , text]) => type === "text" || text === undefined, "只有文本节点可在创建时填写正文"),
  renameNode: edit,
  editContent: edit,
  moveNode: z.tuple([id, revision, z.number(), z.number()]),
  deleteNode: z.tuple([id, revision]),
  connectNodes: z.tuple([id, id]),
  arrangeNodes: targets,
} satisfies Record<keyof typeof signatures, z.ZodType>;

export function isStudioAction({ component, action, args, confirm }: AgentAction) {
  if (component === "canvas-board") {
    return Object.hasOwn(boardArgs, action) && boardArgs[action as keyof typeof boardArgs].safeParse(args).success;
  }
  if (!confirm || args.length !== 1) return false;
  if (component === "studio-view") return action === "setView" && (args[0] === "canvas" || args[0] === "storyboard");
  return component === "storyboard-shot" && action === "rename" && typeof args[0] === "string";
}
